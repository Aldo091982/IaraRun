'use strict';
/**
 * Central de IA: interface única para os provedores de inteligência artificial.
 *
 *   generateJSON({ feature, system, prompt, schema, files?, orgId?, maxTokens?, timeoutMs?, onAttempt? })
 *     -> { data, provider, model, usage, ms, attempts }
 *   generateText({ feature, system, prompt, files?, orgId?, maxTokens?, ... }) -> { text, provider, model, ... }
 *
 * - O provedor sai da configuração da função (Administração › Integrações › Central de IA):
 *   principal e reserva. A reserva só entra quando o principal falha por motivo que outra IA pode
 *   resolver (rede, tempo limite, HTTP 5xx, limite de uso/cota, recusa, resposta ilegível, arquivo
 *   que o principal não aceita, resposta cortada pelo limite de tamanho ou provedor não configurado).
 *   Chave inválida, modelo inexistente ou pedido malformado não acionam a reserva: precisam de correção
 *   na configuração.
 * - Cada chamada a um provedor gera uma linha em ai_usage (função, provedor, modelo, organização,
 *   resultado, tokens quando o provedor informa, tempo). Nunca guarda o conteúdo enviado ou recebido.
 * - Limites mensais por função (mês no horário de Brasília): por organização (padrão finito, ajustável) e
 *   total da plataforma (opcional, somando todas as organizações).
 * - Mensagens de erro para quem não é da administração: userMessage(err) (sem detalhes técnicos; os detalhes
 *   ficam em ai_usage e na Central de IA).
 * - Chaves ficam só no servidor (criptografadas em settings); nunca vão para o navegador nem para logs.
 * - Adaptadores com fetch/cliente injetáveis (setDeps) para os testes rodarem sem internet.
 * - Textos gerados por IA devem ser marcados como tal e revisados por uma pessoa antes de publicar
 *   ou enviar (AI_NOTICE); a decisão final nunca é da IA.
 */
const crypto = require('node:crypto');
const net = require('node:net');
const db = require('../db');
const config = require('../config');
const { zonedToUtc, ipv6Groups } = require('./util');

const AI_NOTICE = 'Texto gerado por inteligência artificial: revise e ajuste antes de publicar ou enviar.';
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const ANTHROPIC_FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

const PROVIDERS = {
  anthropic: { label: 'Claude (Anthropic)', section: 'ai_anthropic' },
  openai: { label: 'OpenAI', section: 'ai_openai' },
  gemini: { label: 'Google Gemini', section: 'ai_gemini' },
  compat: { label: 'Compatível com OpenAI', section: 'ai_compat' },
};
const PROVIDER_IDS = Object.keys(PROVIDERS);
const FEATURES = {
  doc_analysis: { label: 'Análise de documentos', help: 'Lê documentos do cadastro de organizadores (identidade, cartão CNPJ, contrato social) e compara com os dados digitados. Envia o arquivo (PDF ou imagem) ao provedor. O resultado é só uma sugestão para quem analisa.' },
  content: { label: 'Assistente de conteúdo', help: 'Sugere descrição, perguntas frequentes, retirada de kits e percurso para a página do evento a partir somente do regulamento salvo pelo organizador; o que não estiver no regulamento fica para ele completar. O texto gerado é marcado como IA e só entra no evento depois de revisado e aprovado.' },
  promo: { label: 'Agente de divulgação', help: 'Sugere textos para Instagram, WhatsApp, e-mail e X com os dados públicos do evento e o link curto padrão, no tom escolhido pelo organizador. Os textos ficam como rascunho: nada é publicado ou enviado sem revisão e autorização de uma pessoa.' },
  support: { label: 'Atendente virtual', help: 'Responde dúvidas na página pública do evento (quando o organizador o liga no evento) só com as informações publicadas, sempre com a opção de falar com o organizador. Não decide reembolsos, trocas nem exceções. Limites: 10 perguntas a cada 5 minutos e 50 por dia por visitante (por rede), 120 por hora e 600 por dia por evento, além dos limites mensais abaixo; perguntas e respostas ficam 90 dias, sem identificar quem perguntou.' },
};
const FEATURE_IDS = Object.keys(FEATURES);
const providerLabel = (p) => (p === 'compat' && config.ai.compat.name ? `${config.ai.compat.name} (compatível com OpenAI)` : PROVIDERS[p]?.label || p);

// Motivos de falha que outro provedor pode resolver
const FALLBACK_KINDS = new Set(['not_configured', 'unsupported', 'network', 'timeout', 'server', 'rate_limit', 'quota', 'refusal', 'invalid_output', 'max_tokens']);

class AIError extends Error {
  constructor(kind, message, extra = {}) { super(message); this.name = 'AIError'; this.kind = kind; Object.assign(this, extra); }
}

// ---------- dependências injetáveis (testes) ----------
const deps = { fetch: null, lookup: null, anthropicFactory: null };
/** Para testes: { fetch, lookup, anthropicFactory } (null volta ao padrão). */
function setDeps(d = {}) { for (const k of Object.keys(deps)) if (k in d) deps[k] = d[k]; }
const doFetch = (...a) => (deps.fetch || globalThis.fetch)(...a);

// ---------- uso consumidor (para a tela dizer quais funções já têm tela que as usa) ----------
const consumers = {};
/** Módulos que usam uma função chamam isto ao carregar: a Central de IA mostra "Em uso por: …". */
function registerConsumer(feature, description) { (consumers[feature] ||= new Set()).add(description); }
const consumersOf = (feature) => [...(consumers[feature] || [])];

// ---------- situação dos provedores e funções ----------
const cfgOf = (p) => config.ai[p] || {};
/** O que falta para o provedor funcionar (lista vazia = configurado). */
function missingFor(p) {
  const c = cfgOf(p); const miss = [];
  if (p === 'compat') { if (!c.baseUrl) miss.push('URL base'); else { try { checkBaseUrl(c.baseUrl); } catch { miss.push('URL base válida (https:// público)'); } } }
  else if (!c.apiKey) miss.push('chave da API');
  if (!String(c.model || '').trim()) miss.push('modelo');
  return miss;
}
const isConfigured = (p) => !!PROVIDERS[p] && missingFor(p).length === 0;
const isActive = (p) => isConfigured(p) && cfgOf(p).enabled === 'on';
const featureCfg = (f) => config.ai.fn?.[f] || {};
/** Provedores da função, na ordem (principal, reserva), sem repetição. */
function chainFor(feature) {
  const f = featureCfg(feature);
  return [...new Set([f.primary, f.fallback].filter((p) => PROVIDERS[p]))];
}
const featureEnabled = (feature) => featureCfg(feature).enabled === 'on';
/** Função ligada e com pelo menos um provedor pronto. */
const featureReady = (feature) => featureEnabled(feature) && chainFor(feature).some(isActive);

// ---------- registro de uso e limite mensal ----------
/** Início do mês corrente no horário de Brasília, em ISO UTC. */
function monthStartIso(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).formatToParts(now).map((x) => [x.type, x.value]));
  return zonedToUtc(`${p.year}-${p.month}-01T00:00`);
}
// Registro de uso fora de qualquer transação de quem chamou: o uso fica gravado mesmo se ela for desfeita
async function monthCount(feature, orgId) {
  const r = await db.detached(() => db.one("SELECT COUNT(*) n FROM ai_usage WHERE feature=? AND org_id=? AND attempt=1 AND outcome<>'limit' AND created_at>=?", feature, orgId, monthStartIso()));
  return Number(r?.n || 0);
}
/** Chamadas da função no mês somando todas as organizações (base do limite total da plataforma). */
async function monthCountAll(feature) {
  const r = await db.detached(() => db.one("SELECT COUNT(*) n FROM ai_usage WHERE feature=? AND attempt=1 AND outcome<>'limit' AND created_at>=?", feature, monthStartIso()));
  return Number(r?.n || 0);
}
async function recordStart(row) {
  try {
    const r = await db.detached(() => db.run('INSERT INTO ai_usage(feature,provider,model,org_id,attempt,ok,outcome,ms,used_fallback) VALUES(?,?,?,?,?,?,?,?,?)',
      row.feature, row.provider, row.model || null, row.orgId ?? null, row.attempt || 1, row.ok ?? null, row.outcome || 'pending', row.ms ?? null, row.usedFallback ? 1 : 0));
    return r.lastInsertRowid;
  } catch (e) { console.error('[ia] registro de uso:', e.message); return null; }
}
async function recordEnd(id, { ok, outcome, model, usage, ms }) {
  if (!id) return;
  try {
    await db.detached(() => db.run('UPDATE ai_usage SET ok=?, outcome=?, model=COALESCE(?,model), input_tokens=?, output_tokens=?, ms=? WHERE id=?',
      ok ? 1 : 0, outcome, model || null, usage?.input ?? null, usage?.output ?? null, ms ?? null, id));
  } catch (e) { console.error('[ia] registro de uso:', e.message); }
}

// ---------- utilitários ----------
const dataUri = (f) => `data:${f.mime};base64,${f.base64}`;
const fileKind = (f) => (f.mime === 'application/pdf' ? 'pdf' : IMAGE_MIMES.includes(f.mime) ? 'image' : 'other');
const secs = (ms) => Math.round(ms / 1000);

/** Lê a resposta com teto de tamanho (um servidor hostil não esgota a memória). */
async function readBody(res) {
  if (!res.body?.getReader) return String(await res.text()).slice(0, MAX_RESPONSE_BYTES);
  const reader = res.body.getReader(); const chunks = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_RESPONSE_BYTES) { try { await reader.cancel(); } catch { /* ignora */ } throw new AIError('invalid_output', 'Resposta do provedor grande demais.'); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}
const safeJson = (t) => { try { return JSON.parse(t); } catch { return null; } };

/** Faz a chamada HTTP com tempo limite, sem seguir redirecionamentos; erros de rede viram AIError. */
async function httpJson(url, { method = 'GET', headers = {}, body, timeoutMs, who }) {
  let res;
  try {
    res = await doFetch(url, { method, headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new AIError('timeout', `A chamada a ${who} excedeu o tempo limite (${secs(timeoutMs)} s).`);
    throw new AIError('network', `Sem conexão com ${who}.`);
  }
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) throw new AIError('network', `${who} respondeu com redirecionamento; informe o endereço final (redirecionamentos não são seguidos).`);
  let text;
  try { text = await readBody(res); } catch (e) { if (e instanceof AIError) throw e; throw new AIError('network', `Conexão com ${who} interrompida.`); }
  return { status: res.status, ok: res.ok, json: safeJson(text) };
}
/** Erro HTTP de um provedor REST em mensagem pt-BR (sem repetir o conteúdo enviado). */
function httpError(status, j, who) {
  const e = j?.error || (Array.isArray(j) ? j[0]?.error : null) || {};
  const code = String(e.code || e.status || e.type || '').slice(0, 60);
  const reason = JSON.stringify(e.details || '').match(/API_KEY_INVALID|API_KEY_EXPIRED/)?.[0];
  if (status === 401 || reason || (status === 400 && /api.?key/i.test(String(e.message || '')))) return new AIError('auth', `Chave da API de ${who} inválida, expirada ou revogada.`, { status });
  if (status === 403) return new AIError('auth', `A chave de ${who} não tem permissão para este modelo ou recurso.`, { status });
  if (status === 404) return new AIError('bad_request', `Modelo ou endereço não encontrado em ${who}: confira o nome do modelo (use "Listar modelos").`, { status });
  if (status === 429) return /quota|insufficient|billing/i.test(`${code} ${e.message || ''}`)
    ? new AIError('quota', `Cota ou crédito da conta de ${who} esgotado.`, { status })
    : new AIError('rate_limit', `Limite de uso de ${who} atingido. Tente novamente em alguns minutos.`, { status });
  if (status >= 500) return new AIError('server', `${who} está indisponível no momento (HTTP ${status}).`, { status });
  return new AIError('bad_request', `${who} recusou a chamada (HTTP ${status}${code ? `, ${code}` : ''}): confira o modelo e a configuração.`, { status });
}

/** Extrai o JSON do texto (tolera cercas ``` e texto em volta) e confere o mínimo do schema. */
function parseJsonOutput(text, schema) {
  let s = String(text || '').trim();
  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) s = fence[1];
  let data = safeJson(s);
  if (data === null) { const a = s.indexOf('{'); const b = s.lastIndexOf('}'); if (a >= 0 && b > a) data = safeJson(s.slice(a, b + 1)); }
  const bad = () => new AIError('invalid_output', 'Resposta da IA em formato inesperado.');
  if (data === null || typeof data !== 'object') throw bad();
  if (schema?.type === 'object') {
    if (Array.isArray(data)) throw bad();
    for (const k of schema.required || []) if (!(k in data)) throw bad();
  }
  if (schema?.type === 'array' && !Array.isArray(data)) throw bad();
  return data;
}

// ---------- conversões de JSON Schema ----------
/** OpenAI (strict): todo objeto fecha additionalProperties e lista todas as chaves em required; opcional vira anulável. */
function toOpenAIStrict(schema) {
  const conv = (s) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return s;
    const o = { ...s };
    if (o.properties) {
      const req = new Set(o.required || []);
      o.properties = Object.fromEntries(Object.entries(o.properties).map(([k, v]) => {
        let c = conv(v);
        if (!req.has(k)) {
          if (typeof c.type === 'string') c = { ...c, type: [c.type, 'null'] };
          else if (Array.isArray(c.type)) c = c.type.includes('null') ? c : { ...c, type: [...c.type, 'null'] };
          else c = { anyOf: [c, { type: 'null' }] };
        }
        return [k, c];
      }));
      o.required = Object.keys(o.properties);
      o.additionalProperties = false;
    }
    if (o.items) o.items = conv(o.items);
    if (Array.isArray(o.anyOf)) o.anyOf = o.anyOf.map(conv);
    return o;
  };
  return conv(schema);
}
/** Gemini (responseSchema): subconjunto OpenAPI — tipos em maiúsculas, nullable, sem additionalProperties/$ref etc. */
function toGeminiSchema(schema) {
  const conv = (s) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return {};
    const out = {};
    let type = s.type;
    if (Array.isArray(type)) { const t = type.filter((x) => x !== 'null'); if (t.length < type.length) out.nullable = true; type = t[0]; }
    if (s.const !== undefined && !s.enum) s = { ...s, enum: [s.const] };
    if (Array.isArray(s.enum)) {
      if (s.enum.includes(null)) out.nullable = true;
      out.enum = s.enum.filter((v) => v !== null).map(String);
      type = 'string'; out.format = 'enum';
    }
    if (type) out.type = String(type).toUpperCase();
    if (s.description) out.description = String(s.description);
    if (type === 'string' && s.format === 'date-time') out.format = 'date-time';
    if (['number', 'integer'].includes(type)) { if (s.minimum !== undefined) out.minimum = s.minimum; if (s.maximum !== undefined) out.maximum = s.maximum; }
    if (type === 'object' && s.properties) {
      out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, conv(v)]));
      const req = (s.required || []).filter((k) => k in s.properties);
      if (req.length) out.required = req;
      out.propertyOrdering = Object.keys(s.properties);
    }
    if (type === 'array') { out.items = conv(s.items || { type: 'string' }); if (s.minItems !== undefined) out.minItems = s.minItems; if (s.maxItems !== undefined) out.maxItems = s.maxItems; }
    if (!type && Array.isArray(s.anyOf)) out.anyOf = s.anyOf.filter((x) => x?.type !== 'null').map(conv);
    if (!type && Array.isArray(s.anyOf) && s.anyOf.some((x) => x?.type === 'null')) out.nullable = true;
    return out;
  };
  return conv(schema);
}

/** Anthropic (saída estruturada): objetos sem additionalProperties declarado ficam fechados. */
function closeObjects(schema) {
  const conv = (s) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return s;
    const o = { ...s };
    if (o.properties) { o.properties = Object.fromEntries(Object.entries(o.properties).map(([k, v]) => [k, conv(v)])); if (o.additionalProperties === undefined) o.additionalProperties = false; }
    if (o.items) o.items = conv(o.items);
    if (Array.isArray(o.anyOf)) o.anyOf = o.anyOf.map(conv);
    return o;
  };
  return conv(schema);
}

// ---------- URL base do provedor compatível (proteção contra SSRF) ----------
/** IP que não é endereço público da internet (privado, local, reservado, documentação, multicast ou tradução). */
function isPrivateIp(ip) {
  let a = String(ip).toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/); if (mapped) a = mapped[1];
  if (net.isIPv4(a)) {
    const [x, y, z] = a.split('.').map(Number);
    return x === 0 || x === 10 || x === 127 || (x === 100 && y >= 64 && y <= 127) || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31)
      || (x === 192 && y === 168) || (x === 192 && y === 0) || (x === 192 && y === 88 && z === 99) || (x === 198 && (y === 18 || y === 19))
      || (x === 198 && y === 51 && z === 100) || (x === 203 && y === 0 && z === 113) || x >= 224;
  }
  const g = ipv6Groups(a);
  if (!g) return false;
  const [g0, g1] = g;
  if (g.slice(0, 6).every((v) => v === 0)) return true; // ::, ::1 e IPv4 compatível (::a.b.c.d)
  if (g.slice(0, 5).every((v) => v === 0) && g[5] === 0xffff) return true; // IPv4 mapeado (::ffff:a.b.c.d, em qualquer grafia)
  return (g0 & 0xfe00) === 0xfc00 // fc00::/7 rede local única
    || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0 // link-local e site-local
    || (g0 & 0xff00) === 0xff00 // multicast
    || (g0 === 0x64 && g1 === 0xff9b) // NAT64 (pode apontar para IPv4 interno)
    || (g0 === 0x2001 && (g1 === 0 || g1 === 0xdb8)) // Teredo e documentação
    || g0 === 0x2002 // 6to4 (embute IPv4, inclusive privado)
    || (g0 === 0x100 && g1 === 0 && g[2] === 0 && g[3] === 0); // descarte
}
const LOCAL_HOST_RE = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|home\.arpa|localdomain)$/i;
/** Valida a URL base (https://, host público, sem usuário/senha); devolve a URL normalizada sem barra final. */
function checkBaseUrl(input) {
  const s = String(input || '').trim();
  let u;
  try { u = new URL(s); } catch { throw new AIError('bad_config', 'URL base inválida. Exemplo: https://api.deepseek.com/v1'); }
  if (u.protocol !== 'https:') throw new AIError('bad_config', 'A URL base precisa começar com https:// (http não é aceito).');
  if (u.username || u.password) throw new AIError('bad_config', 'Não coloque usuário ou senha na URL base; use o campo da chave.');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host || LOCAL_HOST_RE.test(host) || (!host.includes('.') && !net.isIP(host))) throw new AIError('bad_config', 'A URL base precisa ser um endereço público na internet (endereços locais ou da rede interna não são aceitos).');
  if (net.isIP(host) && isPrivateIp(host)) throw new AIError('bad_config', 'A URL base aponta para um IP privado ou local: use um endereço público.');
  u.search = ''; u.hash = '';
  return u.toString().replace(/\/+$/, '');
}
/**
 * Resolução de nomes da conexão ao provedor compatível: só devolve endereços públicos. É a mesma resolução
 * usada para abrir a conexão (o endereço conferido é o endereço conectado), o que impede o "DNS rebinding"
 * (responder um IP público na conferência e um interno na conexão).
 */
function pinnedLookup(hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  Promise.resolve().then(() => (deps.lookup || require('node:dns').promises.lookup)(hostname, { all: true })).then((addrs) => {
    const list = [].concat(addrs || []).map((x) => (typeof x === 'string' ? { address: x, family: net.isIPv6(x) ? 6 : 4 } : { address: x.address, family: x.family || (net.isIPv6(x.address) ? 6 : 4) }));
    if (!list.length || list.some((x) => isPrivateIp(x.address))) return cb(Object.assign(new Error('endereço interno bloqueado'), { code: 'EBLOCKEDHOST' }));
    if (options?.all) return cb(null, list);
    return cb(null, list[0].address, list[0].family);
  }, (e) => cb(Object.assign(new Error('DNS'), { code: e?.code || 'ENOTFOUND' })));
}
/** Chamada HTTPS do provedor compatível com a resolução fixada (pinnedLookup), tempo limite e teto de tamanho. */
function httpsPinned(url, { method = 'GET', headers = {}, body, timeoutMs, who }) {
  const payload = body ? Buffer.from(JSON.stringify(body)) : null;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    const req = require('node:https').request(url, {
      method, lookup: pinnedLookup, signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json', ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}), ...headers },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400) { res.resume(); return done(reject, new AIError('network', `${who} respondeu com redirecionamento; informe o endereço final (redirecionamentos não são seguidos).`)); }
      const chunks = []; let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_RESPONSE_BYTES) { res.destroy(); return done(reject, new AIError('invalid_output', 'Resposta do provedor grande demais.')); }
        chunks.push(c);
      });
      res.on('end', () => done(resolve, { status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, json: safeJson(Buffer.concat(chunks).toString('utf8')) }));
      res.on('error', () => done(reject, new AIError('network', `Conexão com ${who} interrompida.`)));
    });
    req.on('error', (e) => {
      if (e?.code === 'EBLOCKEDHOST') return done(reject, new AIError('bad_config', 'O endereço do provedor compatível aponta para a rede interna: chamada bloqueada.'));
      if (e?.name === 'AbortError' || e?.name === 'TimeoutError' || e?.code === 'ABORT_ERR') return done(reject, new AIError('timeout', `A chamada a ${who} excedeu o tempo limite (${secs(timeoutMs)} s).`));
      return done(reject, new AIError('network', `Sem conexão com ${who}.`));
    });
    if (payload) req.write(payload);
    req.end();
  });
}
/** Transporte do provedor compatível: com a resolução fixada; nos testes, o fetch falso injetado. */
const compatHttp = (url, opts) => (deps.fetch ? httpJson(url, opts) : httpsPinned(url, opts));
/** Confere, antes da chamada, se o nome resolve só para IPs públicos (aviso rápido; a conexão confere de novo). */
async function assertPublicHost(base) {
  const host = new URL(base).hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return;
  let addrs;
  try { addrs = await (deps.lookup || require('node:dns').promises.lookup)(host, { all: true }); } catch { throw new AIError('network', 'Não foi possível encontrar o endereço do provedor compatível (DNS).'); }
  const list = [].concat(addrs || []).map((a) => (typeof a === 'string' ? a : a.address));
  if (!list.length || list.some(isPrivateIp)) throw new AIError('bad_config', 'O endereço do provedor compatível aponta para a rede interna: chamada bloqueada.');
}

// ---------- adaptadores ----------
const ADAPTERS = {};

// a) Anthropic (Claude) — SDK oficial
function anthropicClient(cfg, timeoutMs) {
  if (deps.anthropicFactory) return deps.anthropicFactory(cfg.apiKey);
  const Anthropic = require('@anthropic-ai/sdk');
  return new Anthropic({ apiKey: cfg.apiKey, timeout: timeoutMs, maxRetries: 1 });
}
function anthropicError(e, timeoutMs) {
  if (e instanceof AIError) return e;
  let A = null; try { A = require('@anthropic-ai/sdk'); } catch { /* sem SDK */ }
  if (A) {
    if (e instanceof A.AuthenticationError) return new AIError('auth', 'Chave da API da Anthropic inválida ou revogada.', { status: 401 });
    if (e instanceof A.PermissionDeniedError) return new AIError('auth', 'A chave da Anthropic não tem permissão para este modelo ou recurso.', { status: 403 });
    if (e instanceof A.NotFoundError) return new AIError('bad_request', 'Modelo não encontrado na Anthropic: confira o nome do modelo (use "Listar modelos").', { status: 404 });
    if (e instanceof A.RateLimitError) return new AIError('rate_limit', 'Limite de uso da API atingido. Tente novamente em alguns minutos.', { status: 429 });
    if (e instanceof A.APIConnectionTimeoutError) return new AIError('timeout', `A chamada excedeu o tempo limite (${secs(timeoutMs)} s).`);
    if (e instanceof A.APIConnectionError) return new AIError('network', 'Sem conexão com a API da Anthropic.');
    if (e instanceof A.APIError) {
      const st = e.status;
      if (st >= 500) return new AIError('server', `A API da Anthropic está indisponível no momento (HTTP ${st}).`, { status: st });
      if (st === 402) return new AIError('quota', 'Crédito da conta da Anthropic esgotado.', { status: st });
      return new AIError('bad_request', `A API da Anthropic recusou a chamada (HTTP ${st ?? '?'}).`, { status: st });
    }
  }
  return new AIError('unknown', 'Falha inesperada na chamada à IA.');
}
/**
 * Modelos Claude que aceitam output_config.effort (Opus 4.5 e toda a geração 4.6 em diante). Nos modelos com
 * raciocínio sempre ligado, o raciocínio conta no max_tokens: "low" economiza nas respostas curtas.
 */
function claudeSupportsEffort(model) {
  const m = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:$|[^\d])/.exec(String(model || ''));
  if (!m) return false;
  const major = Number(m[2]); const minor = Number(m[3] || 0);
  return major >= 5 || (major === 4 && (minor >= 6 || (minor === 5 && m[1] === 'opus')));
}
ADAPTERS.anthropic = {
  supports: (kind) => kind === 'pdf' || kind === 'image',
  async call({ cfg, system, prompt, schema, files, maxTokens, timeoutMs, effort }) {
    const client = anthropicClient(cfg, timeoutMs);
    const content = files.map((f) => ({ type: fileKind(f) === 'pdf' ? 'document' : 'image', source: { type: 'base64', media_type: f.mime, data: f.base64 } }));
    content.push({ type: 'text', text: prompt });
    const body = { model: cfg.model, max_tokens: maxTokens, messages: [{ role: 'user', content }] };
    if (system) body.system = system;
    if (schema) body.output_config = { format: { type: 'json_schema', schema: closeObjects(schema) } };
    if (effort && claudeSupportsEffort(cfg.model)) body.output_config = { ...(body.output_config || {}), effort };
    // Reserva do lado da Anthropic (beta): se o modelo recusar por política, o servidor tenta o substituto padrão.
    // Sem tool_choice forçado e sem thinking (omitido): este modelo rejeita tool_choice forçado.
    const useBeta = cfg.serverFallback === 'on' && typeof client.beta?.messages?.create === 'function';
    let resp;
    try {
      resp = useBeta
        ? await client.beta.messages.create({ ...body, betas: [ANTHROPIC_FALLBACK_BETA], fallbacks: 'default' }, { timeout: timeoutMs })
        : await client.messages.create(body, { timeout: timeoutMs });
    } catch (e) { throw anthropicError(e, timeoutMs); }
    const served = (resp.usage?.iterations || []).find((x) => x?.type === 'fallback_message')?.model || resp.model || cfg.model;
    const usage = { input: resp.usage?.input_tokens ?? null, output: resp.usage?.output_tokens ?? null };
    if (resp.stop_reason === 'refusal') throw new AIError('refusal', 'O modelo se recusou a responder.', { model: served, usage });
    if (resp.stop_reason === 'max_tokens') throw new AIError('max_tokens', 'Resposta incompleta (limite de tamanho atingido).', { model: served, usage });
    // Depois de uma troca de modelo, vale só o conteúdo após o último bloco "fallback"
    const blocks = resp.content || [];
    let start = 0; blocks.forEach((b, i) => { if (b?.type === 'fallback') start = i + 1; });
    const text = blocks.slice(start).filter((b) => b?.type === 'text').map((b) => b.text).join('');
    return { text, model: served, usage };
  },
  async listModels({ cfg, timeoutMs }) {
    const client = anthropicClient(cfg, timeoutMs);
    try {
      const page = await client.models.list({ limit: 100 }, { timeout: timeoutMs });
      return (page.data || []).map((m) => m.id).filter(Boolean);
    } catch (e) { throw anthropicError(e, timeoutMs); }
  },
};

// b) OpenAI — Responses API
const OPENAI_BASE = 'https://api.openai.com/v1';
ADAPTERS.openai = {
  supports: (kind) => kind === 'pdf' || kind === 'image',
  async call({ cfg, feature, system, prompt, schema, files, maxTokens, timeoutMs }) {
    const content = files.map((f) => (fileKind(f) === 'pdf'
      ? { type: 'input_file', filename: String(f.name || 'documento.pdf').replace(/[^\w.-]+/g, '_').slice(0, 80), file_data: dataUri(f) }
      : { type: 'input_image', image_url: dataUri(f) }));
    content.push({ type: 'input_text', text: prompt });
    const body = { model: cfg.model, input: [{ role: 'user', content }], max_output_tokens: Math.max(16, maxTokens), store: false };
    if (system) body.instructions = system;
    if (schema) body.text = { format: { type: 'json_schema', name: String(feature || 'resposta').replace(/[^\w-]/g, '_').slice(0, 64), schema: toOpenAIStrict(schema), strict: true } };
    const r = await httpJson(`${OPENAI_BASE}/responses`, { method: 'POST', headers: { Authorization: `Bearer ${cfg.apiKey}` }, body, timeoutMs, who: 'OpenAI' });
    if (!r.ok) throw httpError(r.status, r.json, 'OpenAI');
    const j = r.json || {};
    const usage = { input: j.usage?.input_tokens ?? null, output: j.usage?.output_tokens ?? null };
    const model = j.model || cfg.model;
    const parts = (j.output || []).flatMap((o) => (o?.type === 'message' ? o.content || [] : []));
    if (parts.some((c) => c?.type === 'refusal')) throw new AIError('refusal', 'O modelo se recusou a responder.', { model, usage });
    if (j.status === 'incomplete') {
      const why = j.incomplete_details?.reason;
      if (why === 'content_filter') throw new AIError('refusal', 'O provedor bloqueou a resposta pelo filtro de conteúdo.', { model, usage });
      throw new AIError('max_tokens', 'Resposta incompleta (limite de tamanho atingido).', { model, usage });
    }
    if (j.status === 'failed' || j.error) throw new AIError('server', 'A OpenAI não concluiu a resposta.', { model, usage });
    const text = typeof j.output_text === 'string' ? j.output_text : parts.filter((c) => c?.type === 'output_text' && typeof c.text === 'string').map((c) => c.text).join('');
    return { text, model, usage };
  },
  async listModels({ cfg, timeoutMs }) {
    const r = await httpJson(`${OPENAI_BASE}/models`, { headers: { Authorization: `Bearer ${cfg.apiKey}` }, timeoutMs, who: 'OpenAI' });
    if (!r.ok) throw httpError(r.status, r.json, 'OpenAI');
    return (r.json?.data || []).map((m) => m.id).filter(Boolean);
  },
};

// c) Google Gemini — generateContent
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_REFUSAL = new Set(['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY', 'LANGUAGE']);
function geminiModel(m) {
  const id = String(m || '').trim().replace(/^models\//, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(id)) throw new AIError('bad_config', 'Nome de modelo do Gemini inválido (ex.: gemini-2.5-flash).');
  return id;
}
ADAPTERS.gemini = {
  supports: (kind) => kind === 'pdf' || kind === 'image',
  async call({ cfg, system, prompt, schema, files, maxTokens, timeoutMs }) {
    const parts = files.map((f) => ({ inline_data: { mime_type: f.mime, data: f.base64 } }));
    parts.push({ text: prompt });
    const body = { contents: [{ role: 'user', parts }], generationConfig: { maxOutputTokens: maxTokens } };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (schema) Object.assign(body.generationConfig, { responseMimeType: 'application/json', responseSchema: toGeminiSchema(schema) });
    const model = geminiModel(cfg.model);
    const r = await httpJson(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': cfg.apiKey }, body, timeoutMs, who: 'Google Gemini' });
    if (!r.ok) throw httpError(r.status, r.json, 'Google Gemini');
    const j = r.json || {};
    const um = j.usageMetadata || {};
    const usage = { input: um.promptTokenCount ?? null, output: um.candidatesTokenCount != null || um.thoughtsTokenCount != null ? (um.candidatesTokenCount || 0) + (um.thoughtsTokenCount || 0) : null };
    const served = j.modelVersion || model;
    if (j.promptFeedback?.blockReason) throw new AIError('refusal', 'O Gemini bloqueou o pedido pelo filtro de segurança.', { model: served, usage });
    const cand = (j.candidates || [])[0];
    if (!cand) throw new AIError('invalid_output', 'O Gemini não devolveu resposta.', { model: served, usage });
    if (GEMINI_REFUSAL.has(cand.finishReason)) throw new AIError('refusal', 'O Gemini se recusou a responder (filtro de segurança).', { model: served, usage });
    if (cand.finishReason === 'MAX_TOKENS') throw new AIError('max_tokens', 'Resposta incompleta (limite de tamanho atingido).', { model: served, usage });
    const text = (cand.content?.parts || []).filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('');
    return { text, model: served, usage };
  },
  async listModels({ cfg, timeoutMs }) {
    const r = await httpJson(`${GEMINI_BASE}/models?pageSize=1000`, { headers: { 'x-goog-api-key': cfg.apiKey }, timeoutMs, who: 'Google Gemini' });
    if (!r.ok) throw httpError(r.status, r.json, 'Google Gemini');
    return (r.json?.models || []).filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent')).map((m) => String(m.name || '').replace(/^models\//, '')).filter(Boolean);
  },
};

// d) Compatível com OpenAI (DeepSeek, Groq, OpenRouter, Ollama exposto em https...) — Chat Completions
ADAPTERS.compat = {
  supports: (kind, cfg) => kind === 'image' && cfg.vision === 'on',
  unsupportedMessage: (kind) => (kind === 'pdf'
    ? 'O provedor compatível com OpenAI não aceita PDF nesta integração. Use Claude, OpenAI ou Gemini (como principal ou reserva) para arquivos PDF.'
    : 'O modelo do provedor compatível não foi marcado como capaz de ler imagens (Central de IA › provedor compatível).'),
  async call({ cfg, system, prompt, schema, files, maxTokens, timeoutMs }) {
    const base = checkBaseUrl(cfg.baseUrl);
    await assertPublicHost(base);
    const who = cfg.name || 'o provedor compatível';
    let sys = system || '';
    if (schema) sys = `${sys ? `${sys}\n\n` : ''}Responda somente com um único objeto JSON válido, sem texto antes ou depois e sem blocos de código, seguindo exatamente este JSON Schema:\n${JSON.stringify(schema)}`;
    const user = files.length ? [{ type: 'text', text: prompt }, ...files.map((f) => ({ type: 'image_url', image_url: { url: dataUri(f) } }))] : prompt;
    const body = { model: cfg.model, messages: [...(sys ? [{ role: 'system', content: sys }] : []), { role: 'user', content: user }], max_tokens: maxTokens, stream: false };
    if (schema && cfg.jsonMode === 'on') body.response_format = { type: 'json_object' };
    const r = await compatHttp(`${base}/chat/completions`, { method: 'POST', headers: cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}, body, timeoutMs, who });
    if (!r.ok) throw httpError(r.status, r.json, who);
    const j = r.json || {};
    const usage = { input: j.usage?.prompt_tokens ?? null, output: j.usage?.completion_tokens ?? null };
    const model = j.model || cfg.model;
    const ch = (j.choices || [])[0];
    if (!ch) throw new AIError('invalid_output', `${who} não devolveu resposta.`, { model, usage });
    if (ch.message?.refusal) throw new AIError('refusal', 'O modelo se recusou a responder.', { model, usage });
    if (ch.finish_reason === 'content_filter') throw new AIError('refusal', 'O provedor bloqueou a resposta pelo filtro de conteúdo.', { model, usage });
    if (ch.finish_reason === 'length') throw new AIError('max_tokens', 'Resposta incompleta (limite de tamanho atingido).', { model, usage });
    const c = ch.message?.content;
    const text = Array.isArray(c) ? c.filter((p) => typeof p?.text === 'string').map((p) => p.text).join('') : String(c ?? '');
    return { text, model, usage };
  },
  async listModels({ cfg, timeoutMs }) {
    const base = checkBaseUrl(cfg.baseUrl);
    await assertPublicHost(base);
    const who = cfg.name || 'o provedor compatível';
    const r = await compatHttp(`${base}/models`, { headers: cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}, timeoutMs, who });
    if (!r.ok) throw httpError(r.status, r.json, who);
    return (r.json?.data || r.json?.models || []).map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean);
  },
};

// ---------- núcleo ----------
function normFiles(files) {
  return [].concat(files || []).filter(Boolean).map((f) => ({ mime: String(f.mime || '').toLowerCase(), base64: f.base64 ?? Buffer.from(f.buffer || '').toString('base64'), name: f.name }));
}
async function run(mode, opts) {
  const { feature, orgId = null, onAttempt } = opts;
  const maxTokens = Math.max(1, Math.min(Number(opts.maxTokens) || 2000, 64000));
  const timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const meta = FEATURES[feature];
  if (!meta) throw new AIError('disabled', 'Função de IA desconhecida.');
  if (!featureEnabled(feature)) throw new AIError('disabled', `A função "${meta.label}" está desativada na Central de IA.`);
  const files = normFiles(opts.files);
  for (const f of files) if (fileKind(f) === 'other') throw new AIError('unsupported', 'Formato de arquivo não suportado pela IA (use PDF, JPG, PNG ou WEBP).');
  const chain = chainFor(feature);
  if (!chain.length) throw new AIError('not_configured', `Escolha o provedor da função "${meta.label}" na Central de IA.`);

  const limit = Math.max(0, Math.floor(Number(featureCfg(feature).limit) || 0));
  if (orgId && limit > 0 && await monthCount(feature, orgId) >= limit) {
    await recordStart({ feature, provider: chain.find(isActive) || chain[0], orgId, attempt: 1, ok: 0, outcome: 'limit', ms: 0 });
    throw new AIError('limit', `Limite mensal de ${limit} chamada(s) de IA de "${meta.label}" atingido para esta organização. A administração pode ajustar o limite na Central de IA.`, { scope: 'org' });
  }
  const total = Math.max(0, Math.floor(Number(featureCfg(feature).globalLimit) || 0));
  if (total > 0 && await monthCountAll(feature) >= total) {
    await recordStart({ feature, provider: chain.find(isActive) || chain[0], orgId, attempt: 1, ok: 0, outcome: 'limit', ms: 0 });
    throw new AIError('limit', `Limite mensal total da plataforma (${total} chamada(s) de "${meta.label}", somando todas as organizações) atingido. A administração pode ajustar o limite na Central de IA.`, { scope: 'platform' });
  }

  const attempts = []; let lastErr = null; let n = 0;
  for (const p of chain) {
    const cfg = cfgOf(p);
    if (!isActive(p)) {
      const miss = missingFor(p);
      lastErr = new AIError('not_configured', miss.length ? `${providerLabel(p)}: falta ${miss.join(' e ')} na Central de IA.` : `${providerLabel(p)} está inativo na Central de IA.`, { provider: p });
      attempts.push({ provider: p, kind: lastErr.kind, message: lastErr.message }); continue;
    }
    const bad = files.map(fileKind).find((k) => !ADAPTERS[p].supports(k, cfg));
    if (bad) {
      lastErr = new AIError('unsupported', ADAPTERS[p].unsupportedMessage?.(bad) || `${providerLabel(p)} não aceita este tipo de arquivo.`, { provider: p });
      attempts.push({ provider: p, kind: lastErr.kind, message: lastErr.message }); continue;
    }
    n++;
    const rowId = await recordStart({ feature, provider: p, model: cfg.model, orgId, attempt: n, usedFallback: p !== chain[0] });
    if (onAttempt) { // ex.: registro de acesso ao documento antes do envio; se falhar, nada é enviado
      try { await onAttempt({ provider: p, model: cfg.model, attempt: n }); } catch (e) { await recordEnd(rowId, { ok: false, outcome: 'aborted' }); throw e; }
    }
    const t0 = Date.now();
    try {
      const out = await ADAPTERS[p].call({ cfg, feature, system: opts.system, prompt: String(opts.prompt || ''), schema: mode === 'json' ? opts.schema : null, files, maxTokens, timeoutMs, effort: opts.effort });
      let value;
      try { value = mode === 'json' ? { data: parseJsonOutput(out.text, opts.schema) } : { text: String(out.text || '').trim() }; } catch (e) { throw Object.assign(e, { model: out.model, usage: out.usage }); }
      const ms = Date.now() - t0;
      await recordEnd(rowId, { ok: true, outcome: 'ok', model: out.model, usage: out.usage, ms });
      attempts.push({ provider: p, ok: true });
      return { ...value, provider: p, providerLabel: providerLabel(p), model: out.model || cfg.model, usage: out.usage || {}, ms, attempts, usedFallback: p !== chain[0] };
    } catch (e) {
      const err = e instanceof AIError ? e : new AIError('unknown', 'Falha inesperada na chamada à IA.');
      err.provider = p; err.model ||= cfg.model;
      await recordEnd(rowId, { ok: false, outcome: err.kind, model: err.model, usage: err.usage, ms: Date.now() - t0 });
      if (!(e instanceof AIError)) console.error(`[ia] ${p}: falha inesperada (${e?.name || 'erro'})`);
      attempts.push({ provider: p, kind: err.kind, message: err.message });
      lastErr = err;
      if (!FALLBACK_KINDS.has(err.kind)) break;
    }
  }
  lastErr.attempts = attempts;
  if (attempts.length > 1) lastErr.summary = attempts.filter((a) => !a.ok).map((a) => `${providerLabel(a.provider)}: ${a.message}`).join(' · ');
  throw lastErr;
}
const generateJSON = (opts) => run('json', opts);
const generateText = (opts) => run('text', opts);

/**
 * Mensagem para quem não é da administração (organizador, atleta): diz o que fazer, sem detalhes técnicos
 * (chave, cota, provedor) nem referência à Central de IA, que só a administração vê.
 */
function userMessage(err) {
  if (err?.kind === 'limit') return err.scope === 'platform'
    ? 'A plataforma atingiu o limite de uso desta função de IA neste mês. Tente no próximo mês ou fale com o suporte da plataforma.'
    : 'Sua organização usou todas as gerações com IA deste mês para esta função. Tente no próximo mês ou fale com o suporte da plataforma.';
  if (err?.kind === 'disabled' || err?.kind === 'not_configured') return 'A IA está desativada na plataforma no momento.';
  return 'A IA está indisponível no momento. Tente de novo em alguns minutos; se continuar, avise o suporte da plataforma.';
}

// ---------- testes e lista de modelos (botões da Central de IA) ----------
const checkFp = (p) => { const c = cfgOf(p); return crypto.createHash('sha256').update(JSON.stringify(['ai', p, c.apiKey, c.model, c.baseUrl])).digest('hex').slice(0, 16); };
let checks = {};
async function loadChecks() { try { checks = await db.setting('ai:checks', {}) || {}; } catch { /* mantém o da memória */ } }
/** Resultado do último teste da configuração atual do provedor (null se nunca testada ou se mudou). */
const lastCheck = (p) => (checks[p] && checks[p].fp === checkFp(p) ? checks[p] : null);
async function saveCheck(p, ok, message) {
  checks = { ...checks, [p]: { fp: checkFp(p), ok, message: ok ? null : String(message || '').slice(0, 200), at: new Date().toISOString() } };
  try { await db.setSetting('ai:checks', checks); } catch (e) { console.error('[ia] situação do teste:', e.message); }
}

/** Chamada mínima ao provedor (botão "Testar"). Lança AIError com mensagem legível. */
async function testProvider(p) {
  if (!PROVIDERS[p]) throw new AIError('bad_config', 'Provedor desconhecido.');
  const miss = missingFor(p);
  if (miss.length) throw new AIError('not_configured', `Preencha ${miss.join(' e ')} e salve antes de testar.`);
  const cfg = cfgOf(p);
  const rowId = await recordStart({ feature: 'teste', provider: p, model: cfg.model, attempt: 1 });
  const t0 = Date.now();
  try {
    const out = await ADAPTERS[p].call({ cfg, feature: 'teste', prompt: 'Responda apenas: ok', files: [], maxTokens: 256, timeoutMs: 30_000, effort: 'low' });
    const ms = Date.now() - t0;
    await recordEnd(rowId, { ok: true, outcome: 'ok', model: out.model, usage: out.usage, ms });
    await saveCheck(p, true);
    return { model: out.model || cfg.model, ms };
  } catch (e) {
    const err = e instanceof AIError ? e : new AIError('unknown', 'Falha inesperada no teste.');
    await recordEnd(rowId, { ok: err.kind === 'max_tokens', outcome: err.kind, model: err.model, usage: err.usage, ms: Date.now() - t0 });
    if (err.kind === 'max_tokens') { await saveCheck(p, true); return { model: err.model || cfg.model, ms: Date.now() - t0 }; } // aceitou chave e modelo
    await saveCheck(p, false, err.message);
    throw err;
  }
}
const modelsCache = {};
async function listModels(p) {
  if (!PROVIDERS[p]) throw new AIError('bad_config', 'Provedor desconhecido.');
  const cfg = cfgOf(p);
  if (p === 'compat' ? !cfg.baseUrl : !cfg.apiKey) throw new AIError('not_configured', p === 'compat' ? 'Informe e salve a URL base antes de listar os modelos.' : 'Informe e salve a chave da API antes de listar os modelos.');
  let ids;
  try { ids = await ADAPTERS[p].listModels({ cfg, timeoutMs: 20_000 }); } catch (e) { throw e instanceof AIError ? e : new AIError('unknown', 'Falha inesperada ao listar os modelos.'); }
  const models = [...new Set(ids.map(String))].sort().slice(0, 500);
  modelsCache[p] = { at: new Date().toISOString(), models };
  return models;
}
const cachedModels = (p) => modelsCache[p] || null;

module.exports = {
  AI_NOTICE, PROVIDERS, PROVIDER_IDS, FEATURES, FEATURE_IDS, FALLBACK_KINDS, AIError, ANTHROPIC_FALLBACK_BETA,
  generateJSON, generateText, setDeps, registerConsumer, consumersOf, userMessage,
  providerLabel, missingFor, isConfigured, isActive, chainFor, featureEnabled, featureReady, monthStartIso, monthCount, monthCountAll,
  testProvider, listModels, cachedModels, lastCheck, loadChecks,
  checkBaseUrl, isPrivateIp, pinnedLookup, claudeSupportsEffort, toOpenAIStrict, toGeminiSchema, parseJsonOutput,
};
