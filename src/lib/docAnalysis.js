'use strict';
/**
 * Análise de documentos com IA (função "Análise de documentos" da Central de IA).
 *
 * - Desativada por padrão. Só roda com a função ativada e um provedor pronto (principal ou reserva:
 *   Claude, OpenAI, Gemini ou compatível com OpenAI — este último só para imagens).
 * - A IA apenas LÊ o documento e devolve os campos extraídos em JSON estruturado (src/lib/ai.js).
 *   A COMPARAÇÃO com os dados digitados é feita aqui, no nosso código.
 * - O resultado é uma sugestão: nunca aprova nem recusa documento ou conta.
 * - Cada envio a um provedor é um acesso ao documento e fica registrado no log de auditoria
 *   (document.ai_sent, com provedor e modelo), imediatamente antes do envio.
 * - Limite mensal por organização: configurado na Central de IA.
 */
const fs = require('node:fs');
const db = require('../db');
const config = require('../config');
const ai = require('./ai');
const { audit } = require('./core');
const { digits } = require('./docs');

ai.registerConsumer('doc_analysis', 'Verificação de documentos dos organizadores (Administração › Organizadores)');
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

// ---------- cliente (injetável nos testes): repassado ao adaptador da Anthropic da Central de IA ----------
function setClientFactory(fn) { ai.setDeps({ anthropicFactory: fn }); }
const enabled = () => ai.featureReady('doc_analysis');
const autoEnabled = () => enabled() && config.ai.fn.doc_analysis.auto === 'on';
/** Modelo do provedor principal (para registro quando nenhuma chamada chegou a ser feita). */
const plannedModel = () => { const p = ai.chainFor('doc_analysis').find(ai.isActive); return p ? config.ai[p].model : MODEL; };

// Mensagens específicas deste uso para os motivos genéricos da Central de IA
const NOT_ANALYZED = {
  refusal: 'O modelo se recusou a analisar este documento.',
  max_tokens: 'Resposta incompleta (limite de tamanho atingido).',
  invalid_output: 'Resposta da IA em formato inesperado.',
};
const NOT_ANALYZED_KINDS = new Set(['refusal', 'max_tokens', 'invalid_output', 'limit', 'unsupported', 'disabled', 'not_configured']);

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

/**
 * Envia o arquivo à IA e compara. Nunca lança: devolve { status: done | not_analyzed | error, ... }.
 * orgId aplica o limite mensal da organização; onAttempt roda antes de cada envio a um provedor.
 */
async function analyze({ buffer, mime, expected, orgId = null, onAttempt } = {}) {
  if (!MEDIA[mime]) return { status: 'not_analyzed', reason: 'Formato de arquivo não suportado pela análise.' };
  let out;
  try {
    out = await ai.generateJSON({
      feature: 'doc_analysis', prompt: PROMPT, schema: SCHEMA, maxTokens: 16000, timeoutMs: TIMEOUT_MS, orgId, onAttempt,
      files: [{ mime, base64: Buffer.from(buffer).toString('base64'), name: mime === 'application/pdf' ? 'documento.pdf' : 'documento' }],
    });
  } catch (e) {
    if (!(e instanceof ai.AIError)) return { status: 'error', reason: 'Falha inesperada na análise.' };
    const single = (e.attempts || []).filter((a) => !a.ok).length <= 1;
    const reason = single ? (NOT_ANALYZED[e.kind] || e.message) : e.summary || e.message;
    return { status: NOT_ANALYZED_KINDS.has(e.kind) ? 'not_analyzed' : 'error', reason, provider: e.provider || null, model: e.model || null };
  }
  const data = out.data;
  const r = {
    status: 'done',
    tipo_documento: DOC_TYPES.includes(data.tipo_documento) ? data.tipo_documento : 'outro',
    campos: Object.fromEntries(FIELDS.map((f) => [f, data.campos?.[f] ?? null])),
    legibilidade: ['boa', 'regular', 'ruim'].includes(data.legibilidade) ? data.legibilidade : 'ruim',
    sinais_problema: (Array.isArray(data.sinais_problema) ? data.sinais_problema : []).map(String).slice(0, 5),
    provider: out.provider, model: out.model, used_fallback: out.usedFallback,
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
  if (!enabled()) return { status: 'not_analyzed', reason: 'Função "Análise de documentos" desativada ou sem provedor pronto na Central de IA.', skipped: true };
  const doc = await db.one('SELECT * FROM documents WHERE id=?', docId);
  if (!doc) return { status: 'not_analyzed', reason: 'Documento não encontrado.', skipped: true };
  const { privatePath } = require('./guards');
  const p = privatePath(doc.storage_key);
  let result;
  if (!fs.existsSync(p)) result = { status: 'not_analyzed', reason: 'Arquivo indisponível.' };
  else {
    // cada envio a um provedor (principal e, se preciso, reserva) é um acesso ao documento
    const onAttempt = ({ provider, model, attempt }) => audit(req, 'document.ai_sent', { orgId: doc.org_id, entity: 'document', entityId: doc.id, userId: userId ?? undefined, detail: { provider, model, auto, attempt } });
    // o nome original do arquivo não vai ao provedor (pode conter dados pessoais): só o conteúdo
    result = await analyze({ buffer: fs.readFileSync(p), mime: doc.mime, expected: await expectedFor(doc), orgId: doc.org_id, onAttempt });
  }
  await db.run('INSERT INTO document_analyses(document_id,status,result,model,created_by) VALUES(?,?,?,?,?)', doc.id, result.status, JSON.stringify(result), result.model || plannedModel(), userId ?? req?.user?.id ?? null);
  return result;
}

/** Análise automática ao receber: roda fora da requisição do usuário, depois da gravação. */
function queueAuto(docIds) {
  if (!autoEnabled()) return;
  for (const id of [].concat(docIds).filter(Boolean)) {
    setImmediate(() => db.detached(() => runForDocument(Number(id), { auto: true })).catch((e) => console.error('[análise IA]', e.message)));
  }
}

/** Chamada mínima ao provedor principal da função (compatibilidade; a Central de IA testa cada provedor). */
async function testConnection() {
  const p = ai.chainFor('doc_analysis')[0] || 'anthropic';
  try { await ai.testProvider(p); } catch (e) { throw new Error(e.message); }
}

module.exports = { MODEL, SCHEMA, FIELD_LABEL, enabled, autoEnabled, analyze, compare, normName, isoDate, runForDocument, queueAuto, testConnection, setClientFactory };
