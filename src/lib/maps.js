'use strict';
/**
 * Mapas do local e do percurso.
 * - Geocodificação no servidor pelo Nominatim (OpenStreetMap), conforme a política de uso
 *   (https://operations.osmfoundation.org/policies/nominatim/): User-Agent que identifica o site, no máximo
 *   1 requisição por segundo para o servidor todo (fila única neste processo), cache dos resultados e só o
 *   endereço do evento é enviado (nunca dados de pessoas). Nos testes, o fetch é injetado (setFetch).
 * - Coordenadas coladas: links do Google Maps (@lat,lng · q= · ll= · query= · destination= · !3d…!4d…) ou "lat, lng".
 * - Arquivo GPX: leitura própria e segura (sem DOCTYPE/ENTITY: nada de entidades externas nem expansão),
 *   até 5 MB, só trkpt/rtept com lat/lon e a altitude. Horário, frequência cardíaca, cadência, nome do aparelho,
 *   nome do arquivo e qualquer outra informação do relógio são descartados. O traçado é simplificado para no máximo
 *   1500 pontos (Douglas-Peucker) e a distância e a subida acumulada são calculadas com todos os pontos.
 */
const config = require('../config');
const { UserError } = require('./util');

const APP_NAME = process.env.APP_NAME || 'Largada';
const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
const userAgent = () => `${APP_NAME}/1.0 (+${config.baseUrl})`;
const MIN_INTERVAL_MS = 1000;
const MAX_WAITING = 8; // pedidos esperando a vez; acima disso responde "tente de novo em instantes"
const CACHE_OK_MS = 30 * 864e5;
const CACHE_MISS_MS = 3600e3;
const CACHE_MAX = 500;

const MAX_GPX_BYTES = 5 * 1024 * 1024;
const MAX_POINTS = 1500;
const MAX_RAW_POINTS = 400000;
const SIMPLIFY_INPUT_MAX = 5000; // pontos que entram no Douglas-Peucker (tempo de cálculo limitado)
const MIN_STEP_M = 1; // pontos a menos de 1 m do anterior não mudam o desenho

const round = (n, d) => { const f = 10 ** d; return Math.round(n * f) / f; };
const isNum = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
const validLat = (n) => Number.isFinite(n) && n >= -90 && n <= 90;
const validLng = (n) => Number.isFinite(n) && n >= -180 && n <= 180;

/* ===================== Coordenadas ===================== */

/** Número digitado: aceita vírgula decimal ("-1,4558"). */
function num(v) {
  const s = String(v ?? '').trim().replace(/\s+/g, '');
  if (!/^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/.test(s)) return NaN;
  return Number(s.replace(',', '.'));
}
/** Par válido (faixas de latitude e longitude; 0,0 é tratado como engano). */
function checkPair(lat, lng) {
  if (!validLat(lat) || !validLng(lng)) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat: round(lat, 6), lng: round(lng, 6) };
}

const PAIR = '([+-]?\\d{1,3}(?:\\.\\d+)?)\\s*,\\s*([+-]?\\d{1,3}(?:\\.\\d+)?)';
/**
 * Coordenadas de um link do Google Maps (ou de outro mapa) ou de um par "lat, lng" digitado.
 * Ordem: o ponto marcado (!3d…!4d…) vem antes do centro da tela (@lat,lng).
 * Devolve { lat, lng } ou null. Links curtos (maps.app.goo.gl) não trazem as coordenadas.
 */
function coordsFromText(input) {
  let s = String(input || '').trim();
  if (!s || s.length > 3000) return null;
  try { s = decodeURIComponent(s.replace(/\+/g, ' ')); } catch { /* usa como veio */ }
  const tries = [
    new RegExp('!3d([+-]?\\d{1,3}(?:\\.\\d+)?)!4d([+-]?\\d{1,3}(?:\\.\\d+)?)'),
    new RegExp(`[?&](?:q|ll|query|destination|daddr|center|sll)=(?:loc:)?${PAIR}`),
    new RegExp(`@${PAIR}`),
    new RegExp(`[?&#](?:mlat)=([+-]?\\d{1,3}(?:\\.\\d+)?)&(?:amp;)?mlon=([+-]?\\d{1,3}(?:\\.\\d+)?)`),
    new RegExp(`#map=\\d{1,2}/([+-]?\\d{1,3}(?:\\.\\d+)?)/([+-]?\\d{1,3}(?:\\.\\d+)?)`),
    new RegExp(`^${PAIR}$`),
  ];
  for (const re of tries) {
    const m = re.exec(s);
    if (m) { const p = checkPair(Number(m[1]), Number(m[2])); if (p) return p; }
  }
  // par com vírgula decimal: "-1,4558; -48,4902"
  const br = /^([+-]?\d{1,3},\d+)\s*[;\s]\s*([+-]?\d{1,3},\d+)$/.exec(s);
  if (br) return checkPair(num(br[1]), num(br[2]));
  return null;
}
const isShortMapLink = (s) => /^https?:\/\/(maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/kgs)\//i.test(String(s || '').trim());

/**
 * Campos do formulário da etapa 2: link colado (map_link) ou latitude e longitude.
 * undefined = campos ausentes (não muda) · null = limpar · { lat, lng }.
 */
function coordsFromForm(b) {
  const link = String(b.map_link ?? '').trim();
  if (link) {
    const p = coordsFromText(link);
    if (p) return p;
    if (isShortMapLink(link)) throw new UserError('Links curtos do Google Maps (maps.app.goo.gl) não trazem as coordenadas. Abra o link no navegador e copie o endereço completo da barra, ou toque e segure no local para copiar as coordenadas.');
    throw new UserError('Não encontramos coordenadas nesse link. Cole o link completo do Google Maps (com @latitude,longitude) ou as coordenadas, como -1.4558, -48.4902.');
  }
  if (b.venue_lat === undefined && b.venue_lng === undefined) return undefined;
  const la = String(b.venue_lat ?? '').trim(); const lo = String(b.venue_lng ?? '').trim();
  if (!la && !lo) return null;
  if (!la || !lo) throw new UserError('Informe a latitude e a longitude, ou deixe as duas em branco.');
  const p = checkPair(num(la), num(lo));
  if (!p) throw new UserError('Coordenadas inválidas: a latitude vai de -90 a 90 e a longitude de -180 a 180 (no Brasil, as duas costumam ser negativas, como -1.4558 e -48.4902).');
  return p;
}

const hasCoords = (ev) => isNum(ev?.venue_lat) && isNum(ev?.venue_lng);
const fmtCoord = (n) => String(round(Number(n), 6));
/** Endereço em texto para "Como chegar" sem coordenadas (sem o nome do local, que confunde os aplicativos). */
function addressText(ev) {
  const cityUf = [ev.city, ev.state].filter(Boolean).join(' - ');
  return [ev.address, cityUf, (ev.address || cityUf) ? 'Brasil' : ''].filter(Boolean).join(', ');
}
/** Botões "Como chegar": Google Maps, Waze e Apple Mapas (coordenadas quando houver; senão o endereço codificado). */
function directions(ev) {
  if (hasCoords(ev)) {
    const ll = `${fmtCoord(ev.venue_lat)},${fmtCoord(ev.venue_lng)}`;
    return [
      { key: 'google', label: 'Google Maps', href: `https://www.google.com/maps/dir/?api=1&destination=${ll}` },
      { key: 'waze', label: 'Waze', href: `https://waze.com/ul?ll=${ll}&navigate=yes` },
      { key: 'apple', label: 'Apple Mapas', href: `https://maps.apple.com/?daddr=${ll}` },
    ];
  }
  const a = addressText(ev);
  if (!a) return [];
  const q = encodeURIComponent(a);
  return [
    { key: 'google', label: 'Google Maps', href: `https://www.google.com/maps/dir/?api=1&destination=${q}` },
    { key: 'waze', label: 'Waze', href: `https://waze.com/ul?q=${q}&navigate=yes` },
    { key: 'apple', label: 'Apple Mapas', href: `https://maps.apple.com/?daddr=${q}` },
  ];
}
/** Link para conferir o ponto no site do OpenStreetMap (sem carregar nada nesta página). */
const osmLink = (lat, lng) => `https://www.openstreetmap.org/?mlat=${fmtCoord(lat)}&mlon=${fmtCoord(lng)}#map=17/${fmtCoord(lat)}/${fmtCoord(lng)}`;

/* ===================== Links de percurso ===================== */

const ROUTE_SERVICES = [
  [/(^|\.)google\.(com|com\.br)$/, 'Google Maps'], [/^(maps\.app\.goo\.gl|goo\.gl)$/, 'Google Maps'],
  [/(^|\.)strava\.(com|app\.link)$/, 'Strava'], [/(^|\.)komoot\.(com|de)$/, 'Komoot'],
  [/(^|\.)wikiloc\.com$/, 'Wikiloc'], [/(^|\.)garmin\.com$/, 'Garmin Connect'],
];
function routeService(host) {
  const h = String(host || '').toLowerCase();
  for (const [re, label] of ROUTE_SERVICES) if (re.test(h)) return label;
  return null;
}
/** Link do percurso de uma modalidade: https obrigatório, sem usuário/senha no endereço. '' → null. */
function parseRouteUrl(input) {
  const s = String(input ?? '').trim();
  if (!s) return null;
  if (s.length > 600) throw new UserError('Link do percurso muito longo (até 600 caracteres).');
  let u;
  try { u = new URL(s); } catch { throw new UserError('Link do percurso inválido. Cole o endereço completo, começando com https://'); }
  if (u.protocol !== 'https:') throw new UserError('O link do percurso precisa começar com https:// (endereço seguro).');
  if (u.username || u.password || !u.hostname.includes('.')) throw new UserError('Link do percurso inválido.');
  return u.toString();
}
/** Link geral do mapa do percurso (campo antigo do evento): aceita http e https, nada de javascript: ou data:. */
function parseWebUrl(input) {
  const s = String(input ?? '').trim();
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch { throw new UserError('Link do mapa do percurso inválido. Cole o endereço completo, começando com https://'); }
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) throw new UserError('O link do mapa do percurso precisa começar com https://');
  return u.toString();
}
const safeHref = (s) => (/^https?:\/\//i.test(String(s || '')) ? String(s) : null);
const hostOf = (url) => { try { return new URL(url).hostname; } catch { return ''; } };
const routeServiceOf = (url) => routeService(hostOf(url));
function routeLinkLabel(url) {
  const h = hostOf(url); const svc = routeService(h);
  return svc ? `Abrir no ${svc}` : h ? `Abrir percurso em ${h.replace(/^www\./, '')}` : 'Abrir percurso';
}

/* ===================== Geocodificação (Nominatim) ===================== */

let defaultFetch = null;
const cache = new Map();
let nextSlot = 0; let waiting = 0;
const setFetch = (fn) => { defaultFetch = fn; cache.clear(); nextSlot = 0; waiting = 0; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fila única: os pedidos ao Nominatim saem com pelo menos 1 segundo entre um e outro. */
async function takeSlot() {
  if (waiting >= MAX_WAITING) return false;
  waiting++;
  try {
    const now = Date.now();
    const at = Math.max(now, nextSlot);
    nextSlot = at + MIN_INTERVAL_MS;
    if (at > now) await sleep(at - now);
    return true;
  } finally { waiting--; }
}
const queryOf = (ev) => {
  const cityUf = [ev.city, ev.state].filter(Boolean).join(', ');
  return [String(ev.address || '').trim(), cityUf].filter(Boolean).join(', ').replace(/\s+/g, ' ').slice(0, 250);
};

/**
 * Localiza o endereço do evento. Envia só endereço, cidade e UF.
 * Devolve { ok: true, lat, lng, label, cached } ou { ok: false, error, message }.
 */
async function geocode(ev, { fetchImpl, timeoutMs = 8000 } = {}) {
  const q = queryOf(ev || {});
  if (!String(ev?.address || '').trim() || !String(ev?.city || '').trim()) return { ok: false, error: 'invalid', message: 'Preencha o endereço e a cidade antes de localizar no mapa.' };
  const key = q.toLowerCase();
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return { ...hit.value, cached: true };
  const doFetch = fetchImpl || defaultFetch || (config.isTest ? null : globalThis.fetch);
  const unavailable = { ok: false, error: 'unavailable', message: 'A localização automática está indisponível agora. Marque o ponto no mapa, cole o link do Google Maps ou digite as coordenadas.' };
  if (!doFetch) return unavailable;
  if (!await takeSlot()) return { ok: false, error: 'busy', message: 'Muitas consultas de endereço neste momento. Tente de novo em alguns segundos.' };
  const url = `${NOMINATIM}?format=jsonv2&limit=1&countrycodes=br&q=${encodeURIComponent(q)}`;
  let res;
  try {
    res = await doFetch(url, { headers: { 'User-Agent': userAgent(), Accept: 'application/json', 'Accept-Language': 'pt-BR' }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  } catch { return unavailable; }
  if (!res || res.status !== 200) return unavailable;
  let list;
  try { list = await res.json(); } catch { return unavailable; }
  const first = Array.isArray(list) ? list[0] : null;
  const p = first ? checkPair(Number(first.lat), Number(first.lon)) : null;
  const value = p ? { ok: true, lat: p.lat, lng: p.lng, label: String(first.display_name || '').slice(0, 300) }
    : { ok: false, error: 'not_found', message: 'Não encontramos esse endereço no mapa. Confira o endereço, marque o ponto no mapa, cole o link do Google Maps ou digite as coordenadas.' };
  cache.set(key, { exp: Date.now() + (p ? CACHE_OK_MS : CACHE_MISS_MS), value });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return value;
}

/* ===================== GPX ===================== */

const gpxError = (msg) => new UserError(`Arquivo GPX: ${msg}`);
// Classes de caracteres por c\u00F3digo (mais r\u00E1pido que express\u00E3o regular a cada caractere num arquivo de 5 MB)
const isWs = (c) => c === 32 || c === 9 || c === 10 || c === 13;
const isNameStart = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 58 || c >= 0xc0;
const isNameChar = (c) => isNameStart(c) || (c >= 48 && c <= 57) || c === 45 || c === 46 || c === 0xb7;
const localName = (n) => { const i = n.lastIndexOf(':'); return (i >= 0 ? n.slice(i + 1) : n).toLowerCase(); };
const ENT = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
/** Só as 5 entidades do XML e referências numéricas; qualquer outra é recusada (não há DTD). */
function decodeEntities(s) {
  return s.replace(/&([^;&\s]{0,12});|&/g, (m, name) => {
    if (name === undefined) throw gpxError('o conteúdo não é um XML válido.');
    if (ENT[name]) return ENT[name];
    const n = /^#x([0-9a-f]{1,6})$/i.exec(name) ? parseInt(name.slice(2), 16) : /^#(\d{1,7})$/.exec(name) ? Number(name.slice(1)) : NaN;
    if (!Number.isFinite(n) || n > 0x10ffff) throw gpxError('o conteúdo não é um XML válido.');
    return String.fromCodePoint(n);
  });
}
function decodeBuffer(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  return new TextDecoder('utf-8').decode(buf).replace(/^\uFEFF/, '');
}

/**
 * Percorre o XML conferindo a estrutura (tags que abrem e fecham, um único elemento raiz) e chama
 * onOpen(nome, atributos), onClose(nome) e onText(texto). Recusa <!DOCTYPE>, <!ENTITY> e qualquer declaração "<!".
 */
function scanXml(s, { onOpen, onClose, onText }) {
  const bad = (why) => gpxError(why || 'o conteúdo não é um XML válido.');
  const stack = []; let root = null; let i = 0; const n = s.length;
  while (i < n) {
    const lt = s.indexOf('<', i);
    if (lt < 0) { if (stack.length) onText(s.slice(i)); break; }
    if (lt > i && stack.length) onText(s.slice(i, lt));
    if (s.startsWith('<!--', lt)) { const e = s.indexOf('-->', lt + 4); if (e < 0) throw bad(); i = e + 3; continue; }
    if (s.startsWith('<![CDATA[', lt)) { const e = s.indexOf(']]>', lt + 9); if (e < 0 || !stack.length) throw bad(); onText(s.slice(lt + 9, e), true); i = e + 3; continue; }
    if (s.startsWith('<?', lt)) { const e = s.indexOf('?>', lt + 2); if (e < 0) throw bad(); i = e + 2; continue; }
    if (s.startsWith('<!', lt)) throw gpxError('declarações <!DOCTYPE> e <!ENTITY> não são aceitas por segurança. Exporte o arquivo de novo pelo aplicativo ou relógio.');
    if (s[lt + 1] === '/') {
      const gt = s.indexOf('>', lt + 2); if (gt < 0) throw bad();
      const name = s.slice(lt + 2, gt).trim();
      if (!stack.length || stack.pop() !== name) throw bad('o arquivo está incompleto ou com tags que não fecham.');
      onClose(localName(name)); i = gt + 1; continue;
    }
    let j = lt + 1;
    if (!isNameStart(s.charCodeAt(j))) throw bad();
    while (j < n && isNameChar(s.charCodeAt(j))) j++;
    const name = s.slice(lt + 1, j);
    const attrs = {}; let selfClose = false;
    for (;;) {
      const ws = j; while (j < n && isWs(s.charCodeAt(j))) j++;
      if (j >= n) throw bad();
      if (s[j] === '>') { j++; break; }
      if (s[j] === '/' && s[j + 1] === '>') { selfClose = true; j += 2; break; }
      if (ws === j) throw bad();
      const a0 = j; while (j < n && isNameChar(s.charCodeAt(j))) j++;
      if (a0 === j) throw bad();
      const an = s.slice(a0, j);
      while (j < n && isWs(s.charCodeAt(j))) j++;
      if (s[j] !== '=') throw bad();
      j++; while (j < n && isWs(s.charCodeAt(j))) j++;
      const qch = s[j]; if (qch !== '"' && qch !== "'") throw bad();
      const ve = s.indexOf(qch, j + 1); if (ve < 0) throw bad();
      const val = s.slice(j + 1, ve); if (val.includes('<')) throw bad();
      attrs[localName(an)] = val; j = ve + 1;
    }
    const ln = localName(name);
    if (!stack.length) { if (root !== null) throw bad(); root = ln; }
    onOpen(ln, attrs);
    if (selfClose) onClose(ln); else stack.push(name);
    i = j;
  }
  if (stack.length) throw bad('o arquivo está incompleto ou com tags que não fecham.');
  if (root === null) throw bad();
  return root;
}

const NUM_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const toNum = (v) => { let t = String(v ?? ''); if (t.includes('&')) t = decodeEntities(t); t = t.trim(); return NUM_RE.test(t) ? Number(t) : NaN; };

/** Distância entre dois pontos em metros (fórmula de haversine). */
function haversine(a, b) {
  const R = 6371008.8; const rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad; const dLng = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
const pathLength = (pts) => { let d = 0; for (let k = 1; k < pts.length; k++) d += haversine(pts[k - 1], pts[k]); return d; };
/** Subida e descida acumuladas com limiar de 3 m (evita somar o ruído da altitude do GPS). */
function climb(pts) {
  const T = 3; let ref = null; let up = 0; let down = 0;
  for (const p of pts) {
    const e = p[2]; if (e == null) continue;
    if (ref === null) { ref = e; continue; }
    if (e - ref >= T) { up += e - ref; ref = e; } else if (ref - e >= T) { down += ref - e; ref = e; }
  }
  return { up, down };
}

/**
 * Simplificação de Douglas-Peucker com fila de prioridade e trabalho limitado (sem travar o servidor):
 * 1. descarta pontos a menos de 1 m do último guardado (GPS parado ou pontos repetidos);
 * 2. acima de SIMPLIFY_INPUT_MAX pontos, reduz antes por espaçamento (no máximo SIMPLIFY_INPUT_MAX ficam);
 * 3. escolhe, um de cada vez, o ponto mais distante do trecho já desenhado (fila de prioridade dos trechos) e para
 *    em max pontos. No pior caso são SIMPLIFY_INPUT_MAX × max contas de distância (cerca de 0,1 s).
 * Largada e chegada ficam sempre.
 */
function simplify(points, max = MAX_POINTS) {
  let pts = points;
  if (pts.length <= max) return pts.slice();
  const near = [pts[0]];
  for (let k = 1; k < pts.length - 1; k++) if (haversine(near[near.length - 1], pts[k]) >= MIN_STEP_M) near.push(pts[k]);
  near.push(pts[pts.length - 1]); pts = near;
  if (pts.length <= max) return pts;
  if (pts.length > SIMPLIFY_INPUT_MAX) { // a cada "step" metros fica um ponto: no máximo SIMPLIFY_INPUT_MAX + 2
    const step = pathLength(pts) / SIMPLIFY_INPUT_MAX; const out = [pts[0]]; let acc = 0;
    for (let k = 1; k < pts.length - 1; k++) { acc += haversine(pts[k - 1], pts[k]); if (acc >= step) { out.push(pts[k]); acc = 0; } }
    out.push(pts[pts.length - 1]); pts = out;
    if (pts.length <= max) return pts;
  }
  const n = pts.length; const rad = Math.PI / 180; const R = 6371008.8;
  const lat0 = pts.reduce((s, p) => s + p[0], 0) / n * rad;
  const X = new Float64Array(n); const Y = new Float64Array(n);
  for (let k = 0; k < n; k++) { X[k] = pts[k][1] * rad * R * Math.cos(lat0); Y[k] = pts[k][0] * rad * R; }
  // fila de prioridade (heap) dos trechos [a, b], pela maior distância d do ponto k ao segmento a–b
  const heap = [];
  const up = (i) => { while (i > 0) { const p = (i - 1) >> 1; if (heap[p].d >= heap[i].d) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const down = (i) => { for (;;) { const l = 2 * i + 1; const r = l + 1; let m = i; if (l < heap.length && heap[l].d > heap[m].d) m = l; if (r < heap.length && heap[r].d > heap[m].d) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } };
  const push = (a, b) => { // distância ao quadrado (mesma ordem, sem raiz)
    if (b - a < 2) return;
    const xa = X[a]; const ya = Y[a]; const dx = X[b] - xa; const dy = Y[b] - ya; const L = dx * dx + dy * dy;
    let d = -1; let k = a + 1;
    for (let j = a + 1; j < b; j++) {
      let t = L ? ((X[j] - xa) * dx + (Y[j] - ya) * dy) / L : 0;
      if (t < 0) t = 0; else if (t > 1) t = 1;
      const ex = X[j] - xa - t * dx; const ey = Y[j] - ya - t * dy; const v = ex * ex + ey * ey;
      if (v > d) { d = v; k = j; }
    }
    heap.push({ a, b, k, d }); up(heap.length - 1);
  };
  const keep = new Uint8Array(n); keep[0] = 1; keep[n - 1] = 1; let kept = 2;
  push(0, n - 1);
  while (kept < max && heap.length) {
    const top = heap[0]; const last = heap.pop();
    if (heap.length) { heap[0] = last; down(0); }
    keep[top.k] = 1; kept++;
    push(top.a, top.k); push(top.k, top.b);
  }
  const out = [];
  for (let k = 0; k < n; k++) if (keep[k]) out.push(pts[k]);
  return out;
}

/**
 * Lê um arquivo GPX e devolve só o traçado limpo:
 * { points: [[lat, lng, ele|null]…] (≤ 1500), distance_m, ascent_m, descent_m, raw_points, kind: 'track'|'route' }.
 */
function parseGpx(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8');
  if (!buf.length) throw gpxError('o arquivo está vazio.');
  if (buf.length > MAX_GPX_BYTES) throw gpxError('acima de 5 MB. Exporte só o percurso ou reduza o número de pontos no aplicativo.');
  const s = decodeBuffer(buf);
  const trk = []; const rte = []; let cur = null; let eleBuf = null; let count = 0; let inGpx = false;
  const root = scanXml(s, {
    onOpen(name, a) {
      if (name === 'gpx') inGpx = true;
      if ((name === 'trkpt' || name === 'rtept') && inGpx) {
        if (++count > MAX_RAW_POINTS) throw gpxError('pontos demais no arquivo. Exporte só o percurso.');
        const lat = toNum(a.lat); const lon = toNum(a.lon);
        if (!validLat(lat) || !validLng(lon)) throw gpxError('há pontos com latitude ou longitude fora da faixa válida.');
        cur = { list: name === 'trkpt' ? trk : rte, lat, lon, ele: null };
      } else if (name === 'ele' && cur) eleBuf = '';
    },
    onText(t, cdata) { if (eleBuf !== null) eleBuf += cdata ? t.replace(/&/g, '&amp;') : t; }, // CDATA: o texto é literal
    onClose(name) {
      if (name === 'ele' && cur && eleBuf !== null) { const e = toNum(eleBuf); cur.ele = Number.isFinite(e) && e > -500 && e < 9000 ? round(e, 1) : null; eleBuf = null; } else if ((name === 'trkpt' || name === 'rtept') && cur) { cur.list.push([cur.lat, cur.lon, cur.ele]); cur = null; eleBuf = null; }
    },
  });
  if (root !== 'gpx') throw gpxError('o arquivo não é um GPX (falta o elemento <gpx>).');
  const kind = trk.length >= 2 ? 'track' : 'route';
  const raw = kind === 'track' ? trk : rte;
  const pts = [];
  for (const p of raw) { const last = pts[pts.length - 1]; if (!last || last[0] !== p[0] || last[1] !== p[1]) pts.push(p); }
  if (pts.length < 2) throw gpxError('não encontramos o traçado (pontos de trilha <trkpt> ou de rota <rtept>).');
  const distance = pathLength(pts);
  const withEle = pts.filter((p) => p[2] != null).length;
  const c = withEle >= pts.length / 2 ? climb(pts) : null;
  const simple = simplify(pts, MAX_POINTS).map((p) => (p[2] != null ? [round(p[0], 6), round(p[1], 6), p[2]] : [round(p[0], 6), round(p[1], 6)]));
  return { points: simple, distance_m: Math.round(distance), ascent_m: c ? Math.round(c.up) : null, descent_m: c ? Math.round(c.down) : null, raw_points: pts.length, kind };
}

const xmlEsc = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[ch]));
/** GPX 1.1 gerado a partir dos pontos limpos (só coordenadas e altitude). */
function buildGpx({ name, points }) {
  const pts = (points || []).map((p) => `<trkpt lat="${p[0]}" lon="${p[1]}">${p[2] != null ? `<ele>${p[2]}</ele>` : ''}</trkpt>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="${xmlEsc(APP_NAME)}" xmlns="http://www.topografix.com/GPX/1/1">\n<metadata><name>${xmlEsc(name)}</name></metadata>\n<trk><name>${xmlEsc(name)}</name><trkseg>\n${pts}\n</trkseg></trk>\n</gpx>\n`;
}

const fmtKm = (m) => (Number(m) / 1000).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

module.exports = {
  coordsFromText, coordsFromForm, isShortMapLink, checkPair, hasCoords, directions, addressText, osmLink, fmtCoord,
  parseRouteUrl, parseWebUrl, safeHref, routeService, routeServiceOf, routeLinkLabel,
  geocode, setFetch, userAgent, NOMINATIM, MIN_INTERVAL_MS,
  parseGpx, buildGpx, simplify, haversine, scanXml, fmtKm, MAX_GPX_BYTES, MAX_POINTS,
};
