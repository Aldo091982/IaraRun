'use strict';
/**
 * Retirada do kit: modo de confirmação do evento, consulta do leitor de QR Code, entrega (com assinatura na hora
 * ou "atleta não pode assinar"), aceite do atleta no app, doação recebida, comprovante, histórico e limpeza.
 *
 * Modos (events.kit_confirm_mode), escolhidos pelo organizador na etapa "Retirada de kits" do assistente:
 *   staff      só o registro da equipe (padrão, como antes)
 *   signature  assinatura de quem retira, com o dedo, na tela do aparelho da equipe
 *   app        aceite do atleta no app depois da entrega (e-mail + aviso no ingresso)
 *   both       assinatura na hora e aceite no app
 *
 * Evidência (assinatura eletrônica simples, Lei 14.063/2020):
 * - kit_pickups continua único por inscrição; a entrega e a assinatura entram na MESMA transação.
 * - kit_signatures guarda método, nome de quem assinou, terceiro e documento, texto do termo, cópia dos itens,
 *   operador, ponto, data/hora, IP e navegador, o SHA-256 do PNG e um código de verificação do registro
 *   (SHA-256 dos campos). É imutável: um gatilho no banco recusa UPDATE e DELETE.
 * - O PNG fica em config.privateDir/assinaturas-kit (fora das pastas servidas), com nome aleatório; a imagem só é
 *   servida por rotas autenticadas e cada visualização fica na auditoria ('kit_signature.viewed').
 * - Correções, doação recebida depois, pedidos de aceite e lembretes viram registros em kit_pickup_events
 *   (somente acréscimo, também protegido por gatilho). Não existe "desfazer entrega".
 * - Prazo de guarda: RETENTION_DAYS após a data do evento (purgeExpired, chamada em src/server.js).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const db = require('../db');
const config = require('../config');
const { nowIso, fmtDateTime, fmtDateShort, fmtTime, tzLabel, maskCpf, json, UserError, NotFound } = require('./util');
const { sendMail, sha256 } = require('./core');

const MODES = {
  staff: { label: 'Só registro da equipe', help: 'A equipe marca a entrega no sistema, como sempre. É o jeito mais rápido e não pede nada ao atleta.' },
  signature: { label: 'Assinatura do atleta na hora', help: 'Na entrega, o atleta (ou a pessoa que retira por ele) assina com o dedo na tela do celular da equipe. A assinatura fica guardada no comprovante.' },
  app: { label: 'Aceite do atleta no app', help: 'A equipe marca a entrega e o atleta recebe um e-mail e um aviso no ingresso para confirmar que recebeu o kit, ou avisar se faltou algo ou veio errado.' },
  both: { label: 'Assinatura na hora e aceite no app', help: 'As duas coisas: assinatura na entrega e, depois, a confirmação do atleta pelo app. É o mais completo.' },
};
const modeOf = (e) => (MODES[e?.kit_confirm_mode] ? e.kit_confirm_mode : 'staff');
const needsSignature = (mode) => mode === 'signature' || mode === 'both';
const needsAck = (mode) => mode === 'app' || mode === 'both';

const METHOD = { staff: 'Registro da equipe', signature: 'Assinatura na hora', unable: 'Sem assinatura (atleta não pôde assinar)' };
const ACK = { pending: ['Aguardando o atleta confirmar', 'warn'], confirmed: ['Confirmado pelo atleta', 'ok'], contested: ['Atleta informou problema', 'danger'] };
// Resposta dada por quem fez a inscrição (participante sem conta própria): o comprovante diz quem respondeu
const ACK_BY_BUYER = { confirmed: ['Confirmado por quem fez a inscrição', 'ok'], contested: ['Problema informado por quem fez a inscrição', 'danger'] };
/** [texto, tom] da situação do aceite, conforme quem respondeu (answered_role: participant | buyer). */
const ackLabel = (status, role) => (role === 'buyer' && ACK_BY_BUYER[status]) || ACK[status] || [status, 'muted'];
const ROLE_LABEL = { participant: 'atleta', buyer: 'quem fez a inscrição' };
const ACK_CSV = { pending: 'Pendente', confirmed: 'Confirmado', contested: 'Contestado' };
const EVENT_LABEL = {
  delivered: 'Entrega registrada', ack_requested: 'Pedido de confirmação enviado ao atleta', ack_reminder: 'Lembrete de confirmação enviado',
  ack_confirmed: 'Recebimento confirmado no app', ack_contested: 'Problema informado no app (chamado aberto)', correction: 'Correção registrada',
  donation: 'Doação marcada como recebida',
};
const RETENTION_DAYS = 730; // 2 anos após a data do evento (informado na Política de Privacidade)
const SIG_MAX_BYTES = 300 * 1024;
// O quadro de assinatura (public/js/assinatura.js) gera no máximo 1200 × 1000 px; acima disso a imagem é recusada
const SIG = { minW: 200, maxW: 1200, minH: 60, maxH: 1000, minInk: 150, minSpan: 0.08, maxInkRatio: 0.5 };
const DELIVER_LIMITS = [{ ms: 60e3, max: 30 }]; // entregas com imagem de assinatura por operador (inclusive as recusadas)
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

// ---------- textos ----------
const oneLine = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const multiLine = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
const truthy = (v) => v === true || v === 1 || ['1', 'on', 'true', 'sim'].includes(String(v ?? '').toLowerCase());
/** Documento mascarado: só os 3 últimos caracteres aparecem. */
function maskDoc(doc) {
  const s = String(doc || '').replace(/\s+/g, '');
  if (!s) return '—';
  return s.length <= 3 ? '***' : `${'*'.repeat(Math.min(8, s.length - 3))}${s.slice(-3)}`;
}
const dayTime = (iso, tz) => (iso ? `${new Intl.DateTimeFormat('pt-BR', { timeZone: tz, day: '2-digit', month: '2-digit' }).format(new Date(iso))} às ${fmtTime(iso, tz)}` : '—');
const fullDateTime = (iso, tz) => (iso ? `${fmtDateShort(iso, tz)} às ${fmtTime(iso, tz)} (horário de ${tzLabel(tz)})` : '—');

/** Linhas do que é entregue (comprovante, termo, e-mail). */
function itemLines(items) {
  if (!items) return [];
  return [
    items.kit ? `${items.kit}${items.size ? ` · camiseta ${items.size}` : ''}` : 'Número de peito (inscrição sem kit)',
    ...(items.extras || []).map((x) => `${x.qty}× ${x.name} (${x.label})`),
  ];
}

// ---------- dados da inscrição ----------
const REG_SELECT = `SELECT g.*, m.name modality, c.name category, k.name kit FROM registrations g JOIN modalities m ON m.id=g.modality_id
  LEFT JOIN categories c ON c.id=g.category_id LEFT JOIN kits k ON k.id=g.kit_id`;
const regForEvent = async (eventId, gid) => (Number.isSafeInteger(gid) && gid > 0 ? await db.one(`${REG_SELECT} WHERE g.id=? AND g.event_id=?`, gid, eventId) || null : null);

/** Produtos extras pagos que esta entrega marca como entregues (os do participante e os do pedido sem dono). */
const pendingExtras = (g) => db.all(`SELECT i.qty, v.label, p.name FROM order_items i JOIN product_variants v ON v.id=i.variant_id JOIN products p ON p.id=v.product_id
  WHERE i.order_id=? AND i.status='paid' AND i.picked_up_at IS NULL AND (i.registration_id=? OR i.registration_id IS NULL) ORDER BY i.id`, g.order_id, g.id);
async function itemsSnapshot(g) {
  return { kit: g.kit || null, size: g.kit_size || null, extras: (await pendingExtras(g)).map((x) => ({ qty: Number(x.qty), name: x.name, label: x.label })), donation: null };
}

const pickupOf = (gid) => db.one(`SELECT k.*, u.name operator_name, p.name point_name FROM kit_pickups k JOIN users u ON u.id=k.operator_id
  LEFT JOIN pickup_points p ON p.id=k.point_id WHERE k.registration_id=?`, gid).then((x) => x || null);
/** Aviso de entrega registrada (lista, leitor e volta do passo da assinatura). */
const deliveredText = (name, method) => `Kit de ${name} entregue${method === 'signature' ? ' com assinatura' : method === 'unable' ? ' sem assinatura (motivo registrado)' : ''}.`;
const alreadyText = (k, tz) => `Kit JÁ ENTREGUE em ${fmtDateTime(k.picked_at, tz)} por ${k.operator_name}${k.point_name ? ` (${k.point_name})` : ''}${k.third_party_name ? `, retirado por ${k.third_party_name}` : ''}.`;

// ---------- limites do leitor (por operador, janela deslizante na memória) ----------
function slidingLimiter(windows) {
  const hits = new Map();
  const longest = Math.max(...windows.map((w) => w.ms));
  const list = (k, now) => (hits.get(k) || []).filter((t) => now - t < longest);
  return {
    /** 0 se pode; senão minutos até liberar. */
    wait(k, now = Date.now()) {
      const l = list(k, now);
      for (const w of windows) { const inWin = l.filter((t) => now - t < w.ms); if (inWin.length >= w.max) return Math.max(1, Math.ceil((w.ms - (now - inWin[0])) / 60000)); }
      return 0;
    },
    hit(k, now = Date.now()) {
      const l = list(k, now); l.push(now); hits.delete(k); hits.set(k, l);
      if (hits.size > 5000) for (const [kk, ll] of hits) if (!ll.length || now - ll[ll.length - 1] >= longest) hits.delete(kk);
    },
    reset() { hits.clear(); },
  };
}
const LOOKUP_LIMITS = [{ ms: 60e3, max: 40 }, { ms: 3600e3, max: 900 }]; // leituras por operador
const MISS_LIMITS = [{ ms: 10 * 60e3, max: 20 }]; // códigos não reconhecidos ou de outro evento (varredura)
const lookupLimits = slidingLimiter(LOOKUP_LIMITS);
const missLimits = slidingLimiter(MISS_LIMITS);
const deliverLimits = slidingLimiter(DELIVER_LIMITS);
const limitWait = (key) => lookupLimits.wait(key) || missLimits.wait(key);
function resetLimits() { lookupLimits.reset(); missLimits.reset(); deliverLimits.reset(); }

// ---------- consulta do leitor ----------
/** Código do QR Code: aceita o endereço completo (…/k/<código>) ou só o código. null se não parecer um ingresso. */
function parseToken(q) {
  let t = String(q ?? '').trim().slice(0, 400);
  if (!t) return null;
  const m = /\/k\/([^/?#\s]+)/.exec(t);
  if (m) t = m[1];
  else if (/^[a-z][a-z0-9+.-]*:/i.test(t) || t.includes('/')) return null; // outro endereço ou texto qualquer
  try { t = decodeURIComponent(t); } catch { return null; }
  return TOKEN_RE.test(t) ? t : null;
}
const REG_LABEL = { reserved: 'Aguardando pagamento', expired: 'Reserva expirada', cancelled: 'Cancelada', refunded: 'Reembolsada', confirmed: 'Confirmada' };

/**
 * Consulta de um código lido pela câmera (só o necessário para a entrega). Nunca devolve dados de inscrições de
 * outro evento. key: chave do operador para os limites (as leituras inválidas contam como possível varredura).
 */
async function lookup(e, q, key) {
  const fail = (status, title, message) => ({ status, tone: 'danger', title, message, person: null, action: null });
  const miss = (status, title, message) => { if (key) missLimits.hit(key); return fail(status, title, message); };
  const tok = parseToken(q);
  // Texto que nem tem formato de ingresso (QR Code de patrocinador, Pix, rede social): não consulta o banco e não
  // conta para o limite contra varredura (senão dois QR Codes quaisquer na frente da câmera travariam o leitor)
  if (!tok) return fail('unknown', 'QR Code não reconhecido', 'O código lido não é um ingresso deste site ou está incompleto. Tente de novo ou use a busca por nome, número ou CPF.');
  if (key) lookupLimits.hit(key);
  const g = await db.one(`${REG_SELECT} WHERE g.qr_token=?`, tok);
  if (!g) return miss('unknown', 'QR Code não reconhecido', 'Este código não corresponde a nenhum ingresso. Confira se é o QR Code do ingresso (em Meus ingressos) ou use a busca.');
  if (Number(g.event_id) !== Number(e.id)) return miss('other_event', 'QR Code de outro evento', 'Este ingresso é de outro evento. Não entregue o kit: confira se a pessoa está no evento certo.');
  const extras = await db.all(`SELECT i.qty, i.picked_up_at, v.label, p.name FROM order_items i JOIN product_variants v ON v.id=i.variant_id JOIN products p ON p.id=v.product_id
    WHERE i.status='paid' AND i.order_id=? AND (i.registration_id=? OR i.registration_id IS NULL) ORDER BY i.id`, g.order_id, g.id);
  const k = await pickupOf(g.id);
  const ack = k ? await db.one('SELECT status, answered_role FROM kit_acks WHERE pickup_id=?', k.id) : null;
  const ci = await db.one('SELECT at FROM checkins WHERE registration_id=?', g.id);
  const mode = modeOf(e);
  const person = {
    id: g.id, name: g.name, cpf: maskCpf(g.cpf), bib: g.bib || null, modality: g.modality, category: g.category || null, kit: g.kit || null, size: g.kit_size || null,
    extras: extras.map((x) => `${x.qty}× ${x.name} (${x.label})${x.picked_up_at ? ' — já entregue' : ''}`), donation: g.donation_item || null,
    guardian: g.guardian_name || null, status: g.status, statusLabel: REG_LABEL[g.status] || g.status,
  };
  const base = `/organizador/eventos/${e.id}`;
  const out = { person, mode, modeLabel: MODES[mode].label, checkin: ci ? { at: dayTime(ci.at, e.timezone) } : null, pickup: null, action: null, presence: null };
  if (k) {
    return { ...out, status: 'already', tone: 'warn', title: `Kit já entregue em ${dayTime(k.picked_at, e.timezone)} por ${k.operator_name}${k.point_name ? ` (${k.point_name})` : ''}`,
      message: `${k.third_party_name ? `Retirado por ${k.third_party_name} (outra pessoa). ` : ''}Não entregue de novo.`,
      pickup: { at: dayTime(k.picked_at, e.timezone), operator: k.operator_name, point: k.point_name || null, third: k.third_party_name || null, method: METHOD[k.method] || METHOD.staff, ack: ack ? ackLabel(ack.status, ack.answered_role)[0] : null, receiptUrl: `${base}/retiradas/${g.id}` },
      presence: g.status === 'confirmed' && !ci ? { url: `${base}/checkin/${g.id}/presenca` } : null };
  }
  if (g.status !== 'confirmed') {
    const cancelled = ['cancelled', 'refunded'].includes(g.status);
    return { ...out, status: cancelled ? 'cancelled' : 'not_confirmed', tone: 'danger', title: cancelled ? `Inscrição ${g.status === 'refunded' ? 'reembolsada' : 'cancelada'}` : 'Inscrição não confirmada',
      message: cancelled ? 'Esta inscrição não vale mais. Não entregue o kit.' : g.status === 'expired' ? 'A reserva expirou sem pagamento. Não entregue o kit.' : 'O pagamento ainda não foi confirmado. Não entregue o kit.' };
  }
  const action = needsSignature(mode)
    ? { type: 'link', url: `${base}/checkin/${g.id}/entrega`, label: 'Entregar kit (com assinatura)' }
    : { type: 'post', url: `${base}/checkin/${g.id}/kit`, label: 'Entregar kit', allowThird: !!e.allow_third_party_pickup, donation: g.donation_item || null };
  return { ...out, status: 'ok', tone: 'ok', title: 'Pode entregar', message: needsAck(mode) ? 'Depois da entrega, o atleta recebe o pedido para confirmar o recebimento no app.' : '',
    action, presence: !ci ? { url: `${base}/checkin/${g.id}/presenca` } : null };
}

// ---------- assinatura (PNG) ----------
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SIG_INVALID = 'A assinatura não foi recebida corretamente. Toque em "Limpar" e peça para a pessoa assinar de novo.';
const SIG_TOO_BIG = 'A imagem da assinatura passou do limite de 300 KB. Toque em "Limpar" e peça para assinar de novo.';
const SIG_EMPTY = 'Assinatura vazia ou curta demais. Peça para a pessoa assinar o nome no quadro.';
function decodeDataUrl(s) {
  const str = String(s ?? '');
  if (str.length > Math.ceil((SIG_MAX_BYTES * 4) / 3) + 64) throw new UserError(SIG_TOO_BIG, 413);
  const m = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(str);
  if (!m) throw new UserError(SIG_INVALID);
  return Buffer.from(m[1], 'base64');
}
/**
 * Confere o PNG da assinatura sem bibliotecas: estrutura e CRC dos blocos, cabeçalho (8 bits, sem entrelaçamento,
 * tamanho dentro dos limites), descompressão limitada ao tamanho esperado (sem "bomba" de compressão) e conta os
 * pontos de tinta (escuros e não transparentes). Recusa imagem vazia, traço curto demais ou imagem quase toda escura.
 */
function inspectPng(buf) {
  const bad = (msg = SIG_INVALID, status = 400) => new UserError(msg, status);
  if (!Buffer.isBuffer(buf) || buf.length < 57) throw bad();
  if (buf.length > SIG_MAX_BYTES) throw bad(SIG_TOO_BIG, 413);
  if (!buf.subarray(0, 8).equals(PNG_SIG)) throw bad();
  let off = 8; let ihdr = null; let ended = false; const idat = [];
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    if (len > buf.length - off - 12) throw bad();
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (zlib.crc32(buf.subarray(off + 4, off + 8 + len)) !== buf.readUInt32BE(off + 8 + len)) throw bad();
    if (!ihdr && type !== 'IHDR') throw bad();
    if (type === 'IHDR') {
      if (ihdr || len !== 13) throw bad();
      ihdr = { w: data.readUInt32BE(0), h: data.readUInt32BE(4), depth: data[8], color: data[9], comp: data[10], filter: data[11], interlace: data[12] };
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') { ended = true; break; }
    off += 12 + len;
  }
  if (!ihdr || !idat.length || !ended) throw bad();
  const { w, h } = ihdr;
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[ihdr.color];
  if (ihdr.depth !== 8 || !ch || ihdr.comp !== 0 || ihdr.filter !== 0 || ihdr.interlace !== 0) throw bad();
  if (w < SIG.minW || w > SIG.maxW || h < SIG.minH || h > SIG.maxH) throw bad();
  const stride = w * ch; const expected = h * (stride + 1);
  let raw;
  try { raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected }); } catch { throw bad(); }
  if (raw.length !== expected) throw bad();
  let prev = Buffer.alloc(stride); let cur = Buffer.alloc(stride);
  let ink = 0; let minX = w; let maxX = -1; let minY = h; let maxY = -1;
  for (let y = 0; y < h; y++) {
    const start = y * (stride + 1); const ft = raw[start];
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0; const b = prev[i]; const c = i >= ch ? prev[i - ch] : 0;
      let v = raw[start + 1 + i];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      else if (ft !== 0) throw bad();
      cur[i] = v & 0xff;
    }
    for (let x = 0; x < w; x++) {
      const o = x * ch;
      const gray = ch >= 3 ? (cur[o] * 299 + cur[o + 1] * 587 + cur[o + 2] * 114) / 1000 : cur[o];
      const alpha = ch === 4 ? cur[o + 3] : ch === 2 ? cur[o + 1] : 255;
      if (alpha >= 128 && gray < 128) { ink++; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
    }
    [prev, cur] = [cur, prev];
  }
  if (ink / (w * h) > SIG.maxInkRatio) throw bad();
  if (ink < SIG.minInk || maxX - minX + 1 < Math.max(40, w * SIG.minSpan)) throw bad(SIG_EMPTY);
  return { width: w, height: h, ink, box: { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } };
}
const sigDir = () => path.join(config.privateDir, 'assinaturas-kit');
const sigPath = (key) => path.join(sigDir(), path.basename(String(key || '')));
function saveSignatureFile(buf) {
  fs.mkdirSync(sigDir(), { recursive: true, mode: 0o700 });
  const key = `${crypto.randomBytes(16).toString('hex')}.png`;
  const p = sigPath(key);
  fs.writeFileSync(p, buf, { mode: 0o600, flag: 'wx' });
  return { key, path: p, sha256: crypto.createHash('sha256').update(buf).digest('hex'), size: buf.length };
}
/** Conteúdo do PNG da assinatura (ou null se não houver arquivo). */
function readSignature(sig) {
  if (!sig?.file_key) return null;
  try { return fs.readFileSync(sigPath(sig.file_key)); } catch { return null; }
}
/** Arquivo da assinatura confere com o SHA-256 guardado? true, false ou null (arquivo não encontrado). */
function fileIntact(sig) {
  if (!sig?.file_key) return null;
  try { return crypto.createHash('sha256').update(fs.readFileSync(sigPath(sig.file_key))).digest('hex') === sig.file_sha256; } catch { return null; }
}
/** Código de verificação do registro: SHA-256 dos campos da evidência (alterar qualquer campo muda o código). */
const evidenceHash = (s) => sha256(JSON.stringify(['kit-signature-v1', Number(s.registration_id), Number(s.event_id), Number(s.pickup_id), s.kind, s.file_sha256 || '', Number(s.file_size || 0),
  s.signer_name, Number(s.signer_is_third) ? 1 : 0, s.signer_doc || '', s.unable_reason || '', s.term_text, s.items_json, Number(s.operator_id), s.point_id == null ? '' : Number(s.point_id), s.ip || '', s.user_agent || '', s.created_at]));

/** Texto do termo guardado com a assinatura. docMasked: documento já mascarado (só a prévia usa, com um marcador). */
function termText(e, g, items, { third, thirdDoc, docMasked, unableReason } = {}) {
  const list = itemLines(items).join('; ');
  const donation = items.donation ? ` Doação de alimento: ${items.donation.received ? `${items.donation.item} — recebida` : `${items.donation.item} — não recebida`}.` : '';
  const doc = docMasked ?? maskDoc(thirdDoc);
  if (unableReason) return `A equipe do evento ${e.name} registrou a entrega do kit da inscrição nº ${g.bib || g.id} de ${g.name}${third ? `, retirado por ${third} (documento ${doc})` : ''}, sem assinatura, pelo motivo: ${unableReason}. Itens: ${list}.${donation}`;
  const who = third ? `Eu, ${third} (documento ${doc}), retirando em nome de ${g.name},` : `Eu, ${g.name},`;
  return `${who} confirmo que recebi o kit da inscrição nº ${g.bib || g.id} no evento ${e.name}, com os itens: ${list}.${donation} Assinatura eletrônica simples (Lei 14.063/2020), feita na tela do aparelho da equipe do evento.`;
}
const TERM_NAME = '{{nome}}'; const TERM_DOC = '{{documento}}';
/**
 * Prévia do termo na tela da assinatura: as mesmas frases que ficam guardadas, para cada combinação que a equipe pode
 * marcar (doação recebida ou não; o próprio atleta ou outra pessoa, com {{nome}} e {{documento}} preenchidos na
 * tela por public/js/assinatura.js, com as mesmas regras do servidor: uma linha, até 120/40 caracteres, documento
 * mascarado). Sem doação, "yes" e "no" são iguais.
 */
function termPreview(e, g, items) {
  const v = (received, third) => termText(e, g, { ...items, donation: g.donation_item ? { item: g.donation_item, received } : null }, third ? { third: TERM_NAME, docMasked: TERM_DOC } : {});
  return { self: { yes: v(true, false), no: v(false, false) }, third: { yes: v(true, true), no: v(false, true) } };
}

// ---------- histórico ----------
async function addEvent(p, kind, data, authorId, at = nowIso()) {
  await db.run('INSERT INTO kit_pickup_events(pickup_id,registration_id,event_id,kind,data,author_id,created_at) VALUES(?,?,?,?,?,?,?)', p.id, p.registration_id, p.event_id, kind, JSON.stringify(data || {}), authorId ?? null, at);
}

// ---------- entrega ----------
/**
 * Registra a entrega do kit. Valida terceiro, assinatura (modo com assinatura) e doação; grava o arquivo da
 * assinatura e, numa única transação, a entrega, a evidência, o histórico e o pedido de aceite (modo com aceite).
 * Se a transação falhar (ex.: entrega simultânea em outro ponto), o arquivo é apagado.
 */
async function deliver(req, e, gid, b = {}) {
  if (b.signature) { // conferir a imagem da assinatura custa processamento: limite por operador (as recusadas também contam)
    const key = `u:${req.user.id}`;
    const wait = deliverLimits.wait(key);
    if (wait) throw new UserError(`Muitas assinaturas enviadas em pouco tempo. Aguarde ${wait} minuto(s) e tente de novo.`, 429);
    deliverLimits.hit(key);
  }
  const g = await regForEvent(e.id, gid);
  if (!g) throw new UserError('Inscrição não encontrada.', 404);
  if (g.status !== 'confirmed') throw new UserError('Inscrição não confirmada: kit não pode ser entregue.');
  const prevPickup = await pickupOf(g.id);
  if (prevPickup) throw new UserError(alreadyText(prevPickup, e.timezone), 409);
  const mode = modeOf(e);
  // Com a caixa "Retirado por outra pessoa" (passo da assinatura), nome e documento só valem com ela marcada;
  // nos formulários sem a caixa (lista e leitor), o nome preenchido indica a retirada por terceiro.
  const thirdOn = b.third_mode === 'checkbox' ? truthy(b.third) : true;
  const third = thirdOn ? oneLine(b.third_name, 120) : '';
  const thirdDoc = thirdOn ? oneLine(b.third_doc, 40) : '';
  if (truthy(b.third) && !third) throw new UserError('Retirada por outra pessoa: informe o nome de quem retira.');
  if (third && !e.allow_third_party_pickup) throw new UserError('Este evento não permite retirada por terceiros.');
  if (third && !thirdDoc) throw new UserError('Informe o documento de quem retira.');
  const point = (await db.one('SELECT id FROM pickup_points WHERE id=? AND event_id=?', Number(b.ponto) || 0, e.id))?.id ?? null;
  let sig = null;
  if (needsSignature(mode)) {
    if (truthy(b.unable)) {
      const reason = multiLine(b.unable_reason, 500);
      if (reason.length < 5) throw new UserError('Atleta não pode assinar: escreva o motivo (ex.: braço imobilizado, criança pequena, sem condições de assinar).');
      sig = { kind: 'unable', reason };
    } else {
      if (!b.signature) throw new UserError('Este evento pede a assinatura de quem retira o kit. Abra "Entregar kit (com assinatura)" e peça para a pessoa assinar no quadro, ou use "Atleta não pode assinar" com o motivo.');
      if (!truthy(b.confirm_received)) throw new UserError('Marque "Confirmo que recebi os itens acima" para concluir a entrega.');
      const png = decodeDataUrl(b.signature);
      inspectPng(png);
      sig = { kind: 'drawn', png };
    }
  }
  const file = sig?.kind === 'drawn' ? saveSignatureFile(sig.png) : null;
  const at = nowIso(); const ip = req.ip || null; const ua = oneLine(req.get?.('user-agent'), 300) || null;
  const method = sig ? (sig.kind === 'drawn' ? 'signature' : 'unable') : 'staff';
  try {
    const out = await db.tx(async () => {
      const items = await itemsSnapshot(g);
      const donation = g.donation_item ? (truthy(b.donation_received) ? 1 : 0) : null;
      if (g.donation_item) items.donation = { item: g.donation_item, received: donation === 1 };
      const itemsJson = JSON.stringify(items);
      const pid = Number((await db.run('INSERT INTO kit_pickups(registration_id,operator_id,point_id,third_party_name,third_party_doc,picked_at,method,items_json,donation_item,donation_received,ip,user_agent) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        g.id, req.user.id, point, third || null, third ? thirdDoc : null, at, method, itemsJson, g.donation_item || null, donation, ip, ua)).lastInsertRowid);
      await db.run("UPDATE order_items SET picked_up_at=?, picked_up_by=? WHERE order_id=? AND status='paid' AND picked_up_at IS NULL AND (registration_id=? OR registration_id IS NULL)", at, req.user.id, g.order_id, g.id);
      const ref = { id: pid, registration_id: g.id, event_id: e.id };
      if (sig) {
        const row = {
          pickup_id: pid, registration_id: g.id, event_id: e.id, kind: sig.kind, file_key: file?.key || null, file_sha256: file?.sha256 || null, file_size: file?.size ?? null,
          signer_name: third || g.name, signer_is_third: third ? 1 : 0, signer_doc: third ? thirdDoc : null, unable_reason: sig.reason || null,
          term_text: termText(e, g, items, { third, thirdDoc, unableReason: sig.reason }), items_json: itemsJson, operator_id: req.user.id, point_id: point, ip, user_agent: ua, created_at: at,
        };
        row.evidence_sha256 = evidenceHash(row);
        const cols = Object.keys(row);
        await db.run(`INSERT INTO kit_signatures(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`, ...cols.map((c) => row[c]));
      }
      await addEvent(ref, 'delivered', { method, point, third: !!third, donation }, req.user.id, at);
      if (needsAck(mode)) {
        await db.run("INSERT INTO kit_acks(pickup_id,registration_id,event_id,status,sends,last_sent_at,created_at) VALUES(?,?,?,'pending',1,?,?)", pid, g.id, e.id, at, at);
        await addEvent(ref, 'ack_requested', {}, req.user.id, at);
      }
      return { pickupId: pid, at, items, third: third || null, method, ack: needsAck(mode), point, donation };
    });
    return { g, ...out };
  } catch (err) {
    if (file) fs.rmSync(file.path, { force: true });
    if (err.code === '23505' || String(err.message).includes('UNIQUE')) {
      const k = await pickupOf(g.id);
      if (k) throw new UserError(alreadyText(k, e.timezone), 409);
    }
    throw err;
  }
}

// ---------- aceite do atleta ----------
const sameEmail = (a, b) => !!a && !!b && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
/** A conta é a do próprio participante (a da inscrição ou, sem ela, a do e-mail confirmado igual ao do participante)? */
const isParticipant = (user, g) => g.user_id === user.id || (g.user_id == null && !!user.email_verified_at && sameEmail(user.email, g.email));
/** O participante tem conta própria para responder (a da inscrição ou uma conta ativa com o e-mail dele confirmado)? */
async function participantHasAccount(g) {
  if (g.user_id) return true;
  if (!g.email) return false;
  return !!await db.one("SELECT 1 FROM users WHERE lower(email)=lower(?) AND email_verified_at IS NOT NULL AND status='active'", g.email);
}
/**
 * Quem pode responder o aceite: o próprio participante; quem fez a inscrição só quando o participante não tem conta
 * própria (ex.: assessoria que inscreveu atletas sem conta) e a inscrição não foi transferida. A resposta guarda o
 * papel (answered_role) e o comprovante mostra quem respondeu.
 * Devolve 'participant', 'buyer' ou null (não pode responder).
 */
async function ackRole(user, g) {
  if (isParticipant(user, g)) return 'participant';
  if (g.buyer_user_id === user.id && !g.transferred_at && !await participantHasAccount(g)) return 'buyer';
  return null;
}
/** E-mails que recebem o pedido de confirmação: o do participante e, se puder responder por ele, o de quem fez a inscrição. */
async function ackRecipients(g) {
  const out = new Set();
  const add = (x) => { if (x) out.add(String(x).toLowerCase()); };
  if (g.user_id) add((await db.one('SELECT email FROM users WHERE id=?', g.user_id))?.email); else add(g.email);
  if (!g.transferred_at && (g.buyer_user_id === g.user_id || !await participantHasAccount(g))) add((await db.one('SELECT email FROM users WHERE id=?', g.buyer_user_id))?.email);
  return [...out];
}
/** E-mail "Confirme o recebimento do seu kit" (transacional: pede uma ação sobre a própria inscrição). */
async function sendAckMail(e, g, k, { reminder = false } = {}) {
  const items = json(k.items_json, null) || { kit: g.kit, size: g.kit_size, extras: [] };
  const url = `${config.baseUrl}/minha-conta/ingressos/${g.id}/retirada`;
  const lines = [
    `Olá, ${g.name}!`, '',
    `${reminder ? 'Lembrete: ' : ''}o kit da sua inscrição em ${e.name} (nº ${g.bib || g.id}) foi entregue em ${fullDateTime(k.picked_at, e.timezone)}${k.third_party_name ? `, retirado por ${k.third_party_name}` : ''}.`, '',
    'O que foi entregue:', ...itemLines(items).map((l) => `- ${l}`),
    items.donation ? `- Doação de alimento: ${items.donation.item} (${items.donation.received ? 'recebida' : 'não registrada como recebida'})` : null, '',
    'Confirme o recebimento do seu kit (leva um toque):',
    `Confirmo que recebi meu kit: ${url}#confirmar`,
    `Não recebi / veio errado: ${url}#contestar`, '',
    'Entre no site com a sua conta para responder. Se algo faltou ou veio errado, conte o que aconteceu: a organização do evento recebe o seu aviso.',
  ].filter((l) => l !== null);
  let n = 0;
  for (const to of await ackRecipients(g)) if (await sendMail(to, `Confirme o recebimento do seu kit — ${e.name}`, lines.join('\n'))) n++;
  return n;
}
/** Avisos depois da entrega: com aceite, o pedido de confirmação; sem aceite, o aviso de "kit retirado" de sempre. */
async function notifyDelivered(e, out) {
  const { g } = out;
  const k = await pickupOf(g.id);
  // depois de uma transferência de titularidade, os avisos vão para o novo titular (e não para quem fez a inscrição)
  const owner = g.transferred_at ? g.user_id : g.buyer_user_id;
  if (owner) await require('./delivery').queueUserMessage(owner, `${e.name}: kit da inscrição nº ${g.bib} retirado${out.third ? ` por ${out.third}` : ''}.${out.ack ? ` Confirme o recebimento em ${config.baseUrl}/minha-conta/ingressos/${g.id}/retirada` : ''}`);
  if (out.ack) return sendAckMail(e, g, k);
  const to = g.transferred_at ? (g.user_id ? (await db.one('SELECT email FROM users WHERE id=?', g.user_id))?.email : g.email) : (await db.one('SELECT email FROM users WHERE id=?', g.buyer_user_id))?.email;
  if (to) await sendMail(to, `Kit retirado — ${e.name}`, `O kit da inscrição nº ${g.bib} foi retirado${out.third ? ` por ${out.third}` : ''} em ${fmtDateTime(out.at, e.timezone)}.\n\nComprovante da retirada: ${config.baseUrl}/minha-conta/ingressos/${g.id}/retirada`, 'kit');
  return 1;
}

const ackOf = (gid) => db.one('SELECT * FROM kit_acks WHERE registration_id=?', gid).then((x) => x || null);
/** "Confirmo que recebi meu kit": idempotente (a segunda vez não muda nada). */
const ONLY_PARTICIPANT = (g) => new UserError(`Quem confirma o recebimento deste kit é o próprio participante (${g.name}), pela conta dele. Se algo deu errado, fale com a organização do evento pelos contatos da página do evento.`, 403);
async function confirmAck(req, g) {
  const role = await ackRole(req.user, g);
  return await db.tx(async () => {
    const a = await ackOf(g.id);
    if (!a) throw new NotFound('Não há confirmação de recebimento para este kit.');
    if (a.status !== 'pending') return { changed: false, status: a.status };
    if (!role) throw ONLY_PARTICIPANT(g);
    const at = nowIso();
    await db.run("UPDATE kit_acks SET status='confirmed', answered_at=?, answered_by=?, answered_role=?, ip=?, user_agent=? WHERE id=? AND status='pending'", at, req.user.id, role, req.ip || null, oneLine(req.get('user-agent'), 300) || null, a.id);
    await addEvent({ id: a.pickup_id, registration_id: g.id, event_id: a.event_id }, 'ack_confirmed', { role }, req.user.id, at);
    return { changed: true, status: 'confirmed', role };
  });
}
/** "Não recebi / veio errado": grava a contestação e abre um chamado para o organizador do evento (uma vez só). */
async function contestAck(req, g, text) {
  const body = multiLine(text, 2000);
  if (body.length < 10) throw new UserError('Conte o que aconteceu (por exemplo: faltou a camiseta, veio o tamanho errado, não recebi o kit).');
  const role = await ackRole(req.user, g);
  const res = await db.tx(async () => {
    const a = await ackOf(g.id);
    if (!a) throw new NotFound('Não há confirmação de recebimento para este kit.');
    if (a.status !== 'pending') return { changed: false, status: a.status, ticketId: a.ticket_id };
    if (!role) throw ONLY_PARTICIPANT(g);
    const e = await db.one('SELECT * FROM events WHERE id=?', a.event_id);
    const k = await db.one('SELECT * FROM kit_pickups WHERE id=?', a.pickup_id);
    const at = nowIso();
    const who = role === 'buyer' ? `quem fez a inscrição (${req.user.name}), em nome do atleta,` : 'o atleta';
    const ticketBody = `${body}\n\n---\nAviso automático: ${who} informou um problema na retirada do kit.\nInscrição nº ${g.bib || g.id} — ${g.name}\nEntrega registrada em ${fullDateTime(k.picked_at, e.timezone)}.\nComprovante: ${config.baseUrl}/organizador/eventos/${e.id}/retiradas/${g.id}`;
    const tid = Number((await db.run("INSERT INTO support_tickets(user_id,org_id,event_id,kind,subject,body,created_at) VALUES(?,?,?,'event',?,?,?)",
      req.user.id, e.org_id, e.id, `Kit: problema na retirada — nº ${g.bib || g.id} (${g.name})`.slice(0, 200), ticketBody, at)).lastInsertRowid);
    await db.run("UPDATE kit_acks SET status='contested', answered_at=?, answered_by=?, answered_role=?, ip=?, user_agent=?, contest_text=?, ticket_id=? WHERE id=? AND status='pending'", at, req.user.id, role, req.ip || null, oneLine(req.get('user-agent'), 300) || null, body, tid, a.id);
    await addEvent({ id: a.pickup_id, registration_id: g.id, event_id: a.event_id }, 'ack_contested', { ticket: tid, role }, req.user.id, at);
    return { changed: true, status: 'contested', ticketId: tid, e, role };
  });
  if (res.changed) {
    const org = await db.one('SELECT support_email FROM organizations WHERE id=?', res.e.org_id);
    const to = res.e.support_email || org?.support_email;
    const who = res.role === 'buyer' ? `${req.user.name}, que fez a inscrição de ${g.name} (nº ${g.bib || g.id}),` : `${g.name} (inscrição nº ${g.bib || g.id})`;
    if (to) await sendMail(to, `Problema informado na retirada do kit — ${res.e.name}`, `${who} informou um problema na retirada do kit:\n\n${body}\n\nResponda pelo painel (a resposta vai para o e-mail da pessoa): ${config.baseUrl}/organizador/eventos/${res.e.id}/atendente#chamados\nComprovante da retirada: ${config.baseUrl}/organizador/eventos/${res.e.id}/retiradas/${g.id}`);
  }
  return res;
}
/** Reenvia o pedido de confirmação: no máximo 1 envio a cada 24 horas por inscrição (o primeiro, na entrega, conta). */
async function remindAck(req, e, g) {
  const now = nowIso(); const since = new Date(Date.now() - 864e5).toISOString();
  const r = await db.run("UPDATE kit_acks SET sends=sends+1, last_sent_at=? WHERE registration_id=? AND event_id=? AND status='pending' AND (last_sent_at IS NULL OR last_sent_at < ?)", now, g.id, e.id, since);
  if (!r.changes) {
    const a = await ackOf(g.id);
    if (!a) throw new UserError('Esta entrega não tem confirmação do atleta.');
    if (a.status !== 'pending') throw new UserError('O atleta já respondeu: não é preciso lembrar.');
    throw new UserError(`O pedido de confirmação já foi enviado nas últimas 24 horas (último envio: ${fmtDateTime(a.last_sent_at, e.timezone)}). Tente de novo amanhã.`, 429);
  }
  const a = await ackOf(g.id);
  await addEvent({ id: a.pickup_id, registration_id: g.id, event_id: e.id }, 'ack_reminder', { sends: a.sends }, req.user.id, now);
  await sendAckMail(e, g, await pickupOf(g.id), { reminder: true });
  return a;
}

// ---------- correções e doação (sempre como novos registros no histórico) ----------
async function addCorrection(req, e, g, text) {
  const t = multiLine(text, 1000);
  if (t.length < 5) throw new UserError('Descreva a correção (ex.: camiseta trocada de M para G na hora).');
  const k = await pickupOf(g.id); if (!k) throw new NotFound('Retirada não encontrada.');
  await addEvent({ id: k.id, registration_id: g.id, event_id: e.id }, 'correction', { text: t }, req.user.id);
}
async function markDonation(req, e, g) {
  return await db.tx(async () => {
    const k = await pickupOf(g.id); if (!k) throw new NotFound('Retirada não encontrada.');
    if (!k.donation_item) throw new UserError('Esta inscrição não tem doação a receber.');
    const r = await db.run('UPDATE kit_pickups SET donation_received=1 WHERE id=? AND COALESCE(donation_received,0)=0', k.id);
    if (!r.changes) return false;
    await addEvent({ id: k.id, registration_id: g.id, event_id: e.id }, 'donation', { received: true, item: k.donation_item }, req.user.id);
    return true;
  });
}

// ---------- painel, comprovante e exportação ----------
async function totals(eventId) {
  const t = await db.one(`SELECT (SELECT COUNT(*) FROM registrations WHERE event_id=? AND status='confirmed') total,
    (SELECT COUNT(*) FROM kit_pickups k JOIN registrations g ON g.id=k.registration_id WHERE g.event_id=?) given,
    (SELECT COUNT(*) FROM checkins c JOIN registrations g ON g.id=c.registration_id WHERE g.event_id=?) present,
    (SELECT COUNT(*) FROM registrations WHERE event_id=? AND status='confirmed' AND donation_item IS NOT NULL) donations,
    (SELECT COUNT(*) FROM kit_pickups k JOIN registrations g ON g.id=k.registration_id WHERE g.event_id=? AND g.status='confirmed' AND g.donation_item IS NOT NULL AND k.donation_received=1) donations_received,
    (SELECT COUNT(*) FROM kit_acks WHERE event_id=? AND status='pending') ack_pending,
    (SELECT COUNT(*) FROM kit_acks WHERE event_id=? AND status='contested') ack_contested,
    (SELECT COUNT(*) FROM kit_acks WHERE event_id=? AND status='confirmed') ack_confirmed`, ...Array(8).fill(eventId));
  return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, Number(v || 0)]));
}
/** Quantas retiradas a lista do painel mostra de uma vez (as mais recentes). O CSV sempre traz todas. */
const limits = { list: 5000 };
/** Retiradas do evento (lista do painel e CSV). ack: '' | pending | confirmed | contested · limit: null = todas */
async function pickupRows(eventId, { ack = '', limit = null } = {}) {
  const lim = Number.isSafeInteger(limit) && limit > 0 ? limit : null;
  return await db.all(`SELECT g.id gid, g.name, g.bib, g.kit_size, m.name modality, kt.name kit, k.id pickup_id, k.picked_at, k.method, k.third_party_name, k.third_party_doc, k.donation_item, k.donation_received,
    u.name operator_name, p.name point_name, s.kind sig_kind, a.status ack_status, a.last_sent_at ack_last_sent, a.answered_role ack_role, au.name ack_answered_name
    FROM kit_pickups k JOIN registrations g ON g.id=k.registration_id JOIN modalities m ON m.id=g.modality_id LEFT JOIN kits kt ON kt.id=g.kit_id
    JOIN users u ON u.id=k.operator_id LEFT JOIN pickup_points p ON p.id=k.point_id LEFT JOIN kit_signatures s ON s.pickup_id=k.id LEFT JOIN kit_acks a ON a.pickup_id=k.id
    LEFT JOIN users au ON au.id=a.answered_by
    WHERE g.event_id=? ${ack ? 'AND a.status=?' : ''} ORDER BY k.picked_at DESC, k.id DESC${lim ? ` LIMIT ${lim}` : ''}`, eventId, ...(ack ? [ack] : []));
}
/** Quem respondeu o aceite, para o comprovante, a lista e o CSV: "Nome (atleta)" ou "Nome (quem fez a inscrição)". */
const ackAnswerer = (name, role) => (name ? `${name}${ROLE_LABEL[role] ? ` (${ROLE_LABEL[role]})` : ''}` : '');
const CSV_COLUMNS = (tz) => [
  { label: 'Nome', key: 'name' }, { label: 'Número', key: 'bib' }, { label: 'Modalidade', key: 'modality' }, { label: 'Kit', key: 'kit' }, { label: 'Tamanho', key: 'kit_size' },
  { label: `Data/hora (${tzLabel(tz)})`, value: (x) => fmtDateTime(x.picked_at, tz) }, { label: 'Operador', key: 'operator_name' }, { label: 'Ponto', key: 'point_name' },
  { label: 'Método', value: (x) => METHOD[x.method] || METHOD.staff }, { label: 'Assinou', value: (x) => (x.sig_kind === 'drawn' ? 'Sim' : 'Não') },
  { label: 'Terceiro', value: (x) => x.third_party_name || '' }, { label: 'Documento do terceiro', value: (x) => (x.third_party_name ? maskDoc(x.third_party_doc) : '') },
  { label: 'Aceite', value: (x) => (x.ack_status ? ACK_CSV[x.ack_status] : 'Não se aplica') },
  { label: 'Aceite respondido por', value: (x) => (x.ack_status && x.ack_status !== 'pending' ? ackAnswerer(x.ack_answered_name, x.ack_role) : '') },
  { label: 'Doação', value: (x) => x.donation_item || '' }, { label: 'Doação recebida', value: (x) => (x.donation_item ? (x.donation_received === 1 ? 'Sim' : 'Não') : '') },
];
/** Tudo o que o comprovante mostra, com a conferência de integridade (arquivo e registro). */
async function receiptFor(gid) {
  const k = await pickupOf(gid);
  if (!k) return null;
  const sig = await db.one('SELECT * FROM kit_signatures WHERE pickup_id=?', k.id) || null;
  const ack = await db.one('SELECT a.*, u.name answered_name FROM kit_acks a LEFT JOIN users u ON u.id=a.answered_by WHERE a.pickup_id=?', k.id) || null;
  const events = await db.all('SELECT x.*, u.name author FROM kit_pickup_events x LEFT JOIN users u ON u.id=x.author_id WHERE x.pickup_id=? ORDER BY x.id', k.id);
  return {
    pickup: k, sig, ack, events, items: json(k.items_json, null),
    integrity: sig ? { record: evidenceHash(sig) === sig.evidence_sha256, file: sig.kind === 'drawn' ? fileIntact(sig) : null } : null,
  };
}

// ---------- prazo de guarda ----------
/**
 * Apaga, RETENTION_DAYS depois da data do evento: arquivos e registros de assinatura, histórico e aceites; e tira IP,
 * navegador, nome e documento do terceiro das entregas. A contagem de kits entregues continua.
 */
async function purgeExpired(now = Date.now()) {
  const limit = new Date(now - RETENTION_DAYS * 864e5).toISOString();
  const evs = await db.all(`SELECT e.id FROM events e WHERE e.start_utc IS NOT NULL AND e.start_utc < ? AND (
    EXISTS (SELECT 1 FROM kit_signatures s WHERE s.event_id=e.id) OR EXISTS (SELECT 1 FROM kit_pickup_events x WHERE x.event_id=e.id) OR EXISTS (SELECT 1 FROM kit_acks a WHERE a.event_id=e.id)
    OR EXISTS (SELECT 1 FROM kit_pickups k JOIN registrations g ON g.id=k.registration_id WHERE g.event_id=e.id AND (k.ip IS NOT NULL OR k.user_agent IS NOT NULL OR k.third_party_doc IS NOT NULL OR k.third_party_name IS NOT NULL)))
    ORDER BY e.id LIMIT 50`, limit);
  let files = 0;
  for (const { id } of evs) {
    const keys = await db.tx(async () => {
      const rows = await db.all('SELECT file_key FROM kit_signatures WHERE event_id=? AND file_key IS NOT NULL', id);
      await db.one("SELECT set_config('app.kit_purge', 'on', true) x"); // só nesta transação
      await db.run('DELETE FROM kit_signatures WHERE event_id=?', id);
      await db.run('DELETE FROM kit_pickup_events WHERE event_id=?', id);
      await db.run('DELETE FROM kit_acks WHERE event_id=?', id);
      await db.run('UPDATE kit_pickups SET ip=NULL, user_agent=NULL, third_party_doc=NULL, third_party_name=NULL WHERE registration_id IN (SELECT id FROM registrations WHERE event_id=?)', id);
      return rows.map((x) => x.file_key);
    });
    for (const key of keys) { try { fs.rmSync(sigPath(key), { force: true }); files++; } catch (err) { console.error('retirada do kit: arquivo de assinatura não apagado', key, err.message); } }
  }
  return { events: evs.length, files };
}

module.exports = {
  MODES, METHOD, ACK, ROLE_LABEL, EVENT_LABEL, RETENTION_DAYS, SIG_MAX_BYTES, SIG, LOOKUP_LIMITS, MISS_LIMITS, DELIVER_LIMITS, limits,
  modeOf, needsSignature, needsAck, maskDoc, dayTime, fullDateTime, itemLines, oneLine, truthy, ackLabel, ackAnswerer,
  regForEvent, itemsSnapshot, pickupOf, alreadyText, deliveredText, parseToken, lookup, limitWait, resetLimits,
  decodeDataUrl, inspectPng, sigPath, saveSignatureFile, readSignature, fileIntact, evidenceHash, termText, termPreview, TERM_NAME, TERM_DOC,
  deliver, notifyDelivered, sendAckMail, ackOf, ackRole, isParticipant, participantHasAccount, confirmAck, contestAck, remindAck, addCorrection, markDonation,
  totals, pickupRows, CSV_COLUMNS, receiptFor, purgeExpired,
};
