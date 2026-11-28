'use strict';
/**
 * Análise de documentos com IA (Claude, da Anthropic).
 *
 * - Desativada por padrão. Só roda com a integração "Análise de documentos com IA" ativada e chave configurada.
 * - A IA apenas LÊ o documento e devolve os campos extraídos em JSON estruturado.
 *   A COMPARAÇÃO com os dados digitados é feita aqui, no nosso código.
 * - O resultado é uma sugestão: nunca aprova nem recusa documento ou conta.
 * - Cada envio à IA é um acesso ao documento e fica registrado no log de auditoria (document.ai_sent).
 */
const fs = require('node:fs');
const db = require('../db');
const config = require('../config');
const { audit } = require('./core');
const { digits } = require('./docs');

const MODEL = 'claude-opus-5-5';
const TIMEOUT_MS = 60_000;
const DOC_TYPES = ['CNH', 'RG', 'CIN', 'passaporte', 'cartão CNPJ', 'contrato social', 'outro', 'ilegível'];
const FIELDS = ['nome', 'cpf', 'data_nascimento', 'numero_documento', 'validade', 'razao_social', 'cnpj'];
const FIELD_LABEL = { nome: 'Nome', cpf: 'CPF', data_nascimento: 'Data de nascimento', razao_social: 'Razão social', cnpj: 'CNPJ' };
const MEDIA = { 'application/pdf': 'document', 'image/jpeg': 'image', 'image/png': 'image', 'image/webp': 'image' };

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tipo_documento', 'campos', 'legibilidade', 'sinais_problema'],
  properties: {
    tipo_documento: { type: 'string', enum: DOC_TYPES },
    campos: {
      type: 'object', additionalProperties: false, required: FIELDS,
      properties: Object.fromEntries(FIELDS.map((f) => [f, { type: ['string', 'null'] }])),
    },
    legibilidade: { type: 'string', enum: ['boa', 'regular', 'ruim'] },
    sinais_problema: { type: 'array', items: { type: 'string' } },
  },
};
const PROMPT = `Você recebe a imagem ou PDF de um documento enviado no cadastro de um organizador de eventos esportivos no Brasil.
Apenas leia o documento. Não julgue se ele é autêntico nem compare com outros dados.
- tipo_documento: CNH, RG, CIN (carteira de identidade nacional), passaporte, cartão CNPJ, contrato social, outro, ou ilegível.
- campos: transcreva exatamente o que estiver escrito; use null quando o campo não existir ou não for legível. Datas no formato AAAA-MM-DD.
- legibilidade: boa, regular ou ruim.
- sinais_problema: lista curta (no máximo 5) em português, por exemplo "documento vencido", "recorte ou edição aparente", "foto de tela", "documento parcialmente coberto". Lista vazia se não houver.`;

// ---------- cliente (injetável nos testes) ----------
let clientFactory = null;
function setClientFactory(fn) { clientFactory = fn; }
function makeClient() {
  if (clientFactory) return clientFactory(config.docAi.apiKey);
  const Anthropic = require('@anthropic-ai/sdk');
  return new Anthropic({ apiKey: config.docAi.apiKey, timeout: TIMEOUT_MS, maxRetries: 1 });
}
const enabled = () => config.docAi.enabled === 'on' && !!config.docAi.apiKey;
const autoEnabled = () => enabled() && config.docAi.auto === 'on';

function friendlyError(e) {
  let Anthropic = null; try { Anthropic = require('@anthropic-ai/sdk'); } catch { /* sem SDK */ }
  if (Anthropic && e instanceof Anthropic.AuthenticationError) return 'Chave da API da Anthropic inválida ou revogada.';
  if (Anthropic && e instanceof Anthropic.RateLimitError) return 'Limite de uso da API atingido. Tente novamente em alguns minutos.';
  if (Anthropic && e instanceof Anthropic.APIConnectionTimeoutError) return 'A análise excedeu o tempo limite (60 s).';
  if (Anthropic && e instanceof Anthropic.APIConnectionError) return 'Sem conexão com a API da Anthropic.';
  if (Anthropic && e instanceof Anthropic.APIError) return `A API da Anthropic recusou a chamada (HTTP ${e.status ?? '?'}).`;
  return 'Falha inesperada na análise.';
}

// ---------- comparação (nosso código, não a IA) ----------
const normName = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
function isoDate(s) {
  const v = String(s || '').trim(); let m;
  if ((m = v.match(/^(\d{4})-(\d{2})-(\d{2})/))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = v.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/))) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return '';
}
const NORM = { nome: normName, razao_social: normName, cpf: digits, cnpj: digits, data_nascimento: isoDate };

/** expected: { nome, cpf, data_nascimento, razao_social, cnpj } (só os que se aplicam). */
function compare(expected, extracted) {
  const out = {};
  for (const [k, v] of Object.entries(expected || {})) {
    if (!v || !NORM[k]) continue;
    const a = NORM[k](v), b = NORM[k](extracted?.[k]);
    out[k] = !b ? 'nao_encontrado' : a === b ? 'confere' : 'diverge';
  }
  return out;
}
function summarize(r) {
  const ents = Object.entries(r.comparison);
  const by = (s) => ents.filter(([, v]) => v === s).map(([k]) => FIELD_LABEL[k] || k);
  const parts = [`Tipo detectado: ${r.tipo_documento}; legibilidade ${r.legibilidade}.`];
  if (by('confere').length) parts.push(`Conferem: ${by('confere').join(', ')}.`);
  if (by('diverge').length) parts.push(`Divergem do digitado: ${by('diverge').join(', ')}.`);
  if (by('nao_encontrado').length) parts.push(`Não encontrados no documento: ${by('nao_encontrado').join(', ')}.`);
  if (r.sinais_problema.length) parts.push(`Alertas: ${r.sinais_problema.join('; ')}.`);
  return parts.join(' ');
}

/** Envia o arquivo à IA e compara. Nunca lança: devolve { status: done | not_analyzed | error, ... }. */
async function analyze({ buffer, mime, expected }) {
  const kind = MEDIA[mime];
  if (!kind) return { status: 'not_analyzed', reason: 'Formato de arquivo não suportado pela análise.' };
  const block = { type: kind, source: { type: 'base64', media_type: mime, data: Buffer.from(buffer).toString('base64') } };
  let resp;
  try {
    resp = await makeClient().messages.create({
      model: MODEL, max_tokens: 4000,
      messages: [{ role: 'user', content: [block, { type: 'text', text: PROMPT }] }],
      output_config: { format: { type: 'json_schema', schema: SCHEMA } },
    }, { timeout: TIMEOUT_MS });
  } catch (e) { return { status: 'error', reason: friendlyError(e) }; }
  if (resp.stop_reason === 'refusal') return { status: 'not_analyzed', reason: 'O modelo se recusou a analisar este documento.' };
  if (resp.stop_reason === 'max_tokens') return { status: 'not_analyzed', reason: 'Resposta incompleta (limite de tamanho atingido).' };
  let data;
  try { data = JSON.parse((resp.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('')); }
  catch { return { status: 'not_analyzed', reason: 'Resposta da IA em formato inesperado.' }; }
  const r = {
    status: 'done',
    tipo_documento: DOC_TYPES.includes(data.tipo_documento) ? data.tipo_documento : 'outro',
    campos: Object.fromEntries(FIELDS.map((f) => [f, data.campos?.[f] ?? null])),
    legibilidade: ['boa', 'regular', 'ruim'].includes(data.legibilidade) ? data.legibilidade : 'ruim',
    sinais_problema: (Array.isArray(data.sinais_problema) ? data.sinais_problema : []).map(String).slice(0, 5),
  };
  r.comparison = compare(expected, r.campos);
  r.summary = summarize(r);
  return r;
}

/** Dados digitados com os quais comparar, conforme o tipo do documento. */
async function expectedFor(doc) {
  const owner = await db.one("SELECT u.* FROM org_members m JOIN users u ON u.id=m.user_id WHERE m.org_id=? AND m.role='owner'", doc.org_id)
    || await db.one('SELECT * FROM users WHERE id=?', doc.user_id);
  const org = doc.org_id ? await db.one('SELECT * FROM organizations WHERE id=?', doc.org_id) : null;
  if (doc.kind === 'identity') return { nome: owner?.name, cpf: owner?.cpf || (org?.person_type === 'pf' ? org.cpf : null), data_nascimento: owner?.birth_date };
  if (org?.person_type === 'pf') return { nome: org.legal_name, cpf: org.cpf };
  return { razao_social: org?.legal_name, cnpj: org?.cnpj };
}

/** Analisa um documento salvo, grava em document_analyses e registra o acesso. */
async function runForDocument(docId, { req = null, userId = null, auto = false } = {}) {
  if (!enabled()) return { status: 'not_analyzed', reason: 'Integração de análise com IA desativada.', skipped: true };
  const doc = await db.one('SELECT * FROM documents WHERE id=?', docId);
  if (!doc) return { status: 'not_analyzed', reason: 'Documento não encontrado.', skipped: true };
  const { privatePath } = require('./guards');
  const p = privatePath(doc.storage_key);
  let result;
  if (!fs.existsSync(p)) result = { status: 'not_analyzed', reason: 'Arquivo indisponível.' };
  else {
    await audit(req, 'document.ai_sent', { orgId: doc.org_id, entity: 'document', entityId: doc.id, userId: userId ?? undefined, detail: { provider: 'anthropic', model: MODEL, auto } });
    result = await analyze({ buffer: fs.readFileSync(p), mime: doc.mime, expected: await expectedFor(doc) });
  }
  await db.run('INSERT INTO document_analyses(document_id,status,result,model,created_by) VALUES(?,?,?,?,?)', doc.id, result.status, JSON.stringify(result), MODEL, userId ?? req?.user?.id ?? null);
  return result;
}

/** Análise automática ao receber: roda fora da requisição do usuário, depois da gravação. */
function queueAuto(docIds) {
  if (!autoEnabled()) return;
  for (const id of [].concat(docIds).filter(Boolean)) {
    setImmediate(() => db.detached(() => runForDocument(Number(id), { auto: true })).catch((e) => console.error('[análise IA]', e.message)));
  }
}

/** Chamada mínima para o botão "Testar" da integração. */
async function testConnection() {
  if (!config.docAi.apiKey) throw new Error('Informe a chave da API da Anthropic.');
  try {
    await makeClient().messages.create({ model: MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'Responda apenas: ok' }] }, { timeout: TIMEOUT_MS });
  } catch (e) { throw new Error(friendlyError(e)); }
}

module.exports = { MODEL, SCHEMA, FIELD_LABEL, enabled, autoEnabled, analyze, compare, normName, isoDate, runForDocument, queueAuto, testConnection, setClientFactory };
