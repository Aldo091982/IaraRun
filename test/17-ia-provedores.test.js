'use strict';
// Central de IA: adaptadores (Anthropic, OpenAI, Gemini, compatível com OpenAI), reserva, limite mensal,
// recusa, migração da integração antiga e telas. Sem internet: fetch, DNS e cliente da Anthropic falsos.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const f = require('./fixtures');
const { db } = h;
const config = require('../src/config');
const integrations = require('../src/lib/integrations');
const ai = require('../src/lib/ai');
const docAnalysis = require('../src/lib/docAnalysis');

// ---------- falsos ----------
let http = []; // chamadas HTTP: { url, method, headers, body, redirect }
let routes = []; // [regex, handler(req) -> { status, json } | Response]
const fakeFetch = async (url, init = {}) => {
  const req = { url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null, redirect: init.redirect };
  http.push(req);
  const hit = routes.find(([re]) => re.test(req.url));
  if (!hit) return new Response(JSON.stringify({ error: { message: 'rota falsa não definida' } }), { status: 599 });
  const out = await hit[1](req);
  if (out instanceof Response) return out;
  return new Response(JSON.stringify(out.json ?? {}), { status: out.status || 200, headers: { 'content-type': 'application/json' } });
};
let dns = { 'api.exemplo-ia.com': ['104.18.2.3'] };
const fakeLookup = async (host) => { if (!dns[host]) throw new Error('ENOTFOUND'); return dns[host].map((address) => ({ address, family: address.includes(':') ? 6 : 4 })); };
let anthropicCalls = [];
let anthropicNext = null;
const anthropicFactory = (key) => {
  const create = (path) => async (body, opts) => { anthropicCalls.push({ path, body, opts, key }); return typeof anthropicNext === 'function' ? anthropicNext(body) : anthropicNext; };
  return { messages: { create: create('messages') }, beta: { messages: { create: create('beta') } }, models: { list: async () => ({ data: [{ id: 'claude-opus-5-5' }, { id: 'claude-sonnet-5' }] }) } };
};

const SCHEMA = { type: 'object', additionalProperties: false, required: ['titulo', 'itens'], properties: { titulo: { type: 'string' }, itens: { type: 'array', items: { type: 'string' } }, nota: { type: ['string', 'null'] } } };
const PNG_B64 = h.PNG.toString('base64');
const PDF_B64 = h.PDF.toString('base64');
const okJson = { titulo: 'Corrida', itens: ['a', 'b'] };

function setAll() {
  Object.assign(config.ai.anthropic, { enabled: 'on', apiKey: 'sk-ant-falsa', model: 'claude-opus-5-5', serverFallback: 'on' });
  Object.assign(config.ai.openai, { enabled: 'on', apiKey: 'sk-openai-falsa', model: 'modelo-openai-teste' });
  Object.assign(config.ai.gemini, { enabled: 'on', apiKey: 'AIza-falsa', model: 'modelo-gemini-teste' });
  Object.assign(config.ai.compat, { enabled: 'on', name: 'Serviço X', baseUrl: 'https://api.exemplo-ia.com/v1', apiKey: 'chave-compat-falsa', model: 'modelo-compat', vision: '', jsonMode: 'on' });
  for (const fn of ai.FEATURE_IDS) Object.assign(config.ai.fn[fn], { enabled: 'on', primary: 'anthropic', fallback: '', limit: 0 });
}
const use = (fn, primary, fallback = '', extra = {}) => Object.assign(config.ai.fn[fn], { enabled: 'on', primary, fallback, limit: 0, ...extra });

before(async () => { await h.start(); ai.setDeps({ fetch: fakeFetch, lookup: fakeLookup, anthropicFactory }); });
after(async () => { ai.setDeps({ fetch: null, lookup: null, anthropicFactory: null }); await integrations.load(); await h.stop(); });
beforeEach(() => { http = []; routes = []; anthropicCalls = []; anthropicNext = null; setAll(); });

test('Anthropic: SDK beta com reserva do servidor, saída estruturada, PDF/imagem, conteúdo após o bloco fallback', async () => {
  anthropicNext = {
    stop_reason: 'end_turn', model: 'claude-opus-5-5',
    content: [{ type: 'text', text: '{"tit' }, { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-substituto' } }, { type: 'text', text: JSON.stringify(okJson) }],
    usage: { input_tokens: 120, output_tokens: 30, iterations: [{ type: 'message' }, { type: 'fallback_message', model: 'claude-substituto' }] },
  };
  const out = await ai.generateJSON({ feature: 'content', system: 'Você é útil.', prompt: 'Gere', schema: SCHEMA, files: [{ mime: 'application/pdf', base64: PDF_B64 }, { mime: 'image/png', base64: PNG_B64 }], maxTokens: 500 });
  assert.deepEqual(out.data, okJson);
  assert.equal(out.provider, 'anthropic'); assert.equal(out.model, 'claude-substituto');
  const { path, body } = anthropicCalls[0];
  assert.equal(path, 'beta');
  assert.deepEqual(body.betas, ['server-side-fallback-2026-07-01']); assert.equal(body.fallbacks, 'default');
  assert.equal(body.model, 'claude-opus-5-5'); assert.equal(body.max_tokens, 500); assert.equal(body.system, 'Você é útil.');
  assert.equal(body.output_config.format.type, 'json_schema'); assert.equal(body.output_config.format.schema.additionalProperties, false);
  assert.equal(body.thinking, undefined); assert.equal(body.tool_choice, undefined);
  assert.deepEqual(body.messages[0].content.map((b) => b.type), ['document', 'image', 'text']);
  assert.equal(body.messages[0].content[0].source.type, 'base64'); assert.equal(body.messages[0].content[1].source.media_type, 'image/png');
  const row = await db.one("SELECT * FROM ai_usage WHERE feature='content' ORDER BY id DESC");
  assert.equal(row.ok, 1); assert.equal(row.outcome, 'ok'); assert.equal(row.input_tokens, 120); assert.equal(row.output_tokens, 30); assert.equal(row.model, 'claude-substituto');

  // reserva do servidor desligada: caminho sem beta e sem campos beta
  config.ai.anthropic.serverFallback = '';
  anthropicNext = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'olá' }] };
  const t = await ai.generateText({ feature: 'content', prompt: 'Oi' });
  assert.equal(t.text, 'olá'); assert.equal(anthropicCalls[1].path, 'messages'); assert.equal(anthropicCalls[1].body.fallbacks, undefined); assert.equal(anthropicCalls[1].body.output_config, undefined);

  // recusa, max_tokens e erro da SDK
  anthropicNext = { stop_reason: 'refusal', content: [] };
  await assert.rejects(ai.generateText({ feature: 'content', prompt: 'x' }), (e) => e.kind === 'refusal');
  anthropicNext = { stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"a' }] };
  await assert.rejects(ai.generateJSON({ feature: 'content', prompt: 'x', schema: SCHEMA }), (e) => e.kind === 'max_tokens');
  const Anthropic = require('@anthropic-ai/sdk');
  anthropicNext = () => { throw new Anthropic.AuthenticationError(401, { error: {} }, 'bad', new Headers()); };
  await assert.rejects(ai.generateText({ feature: 'content', prompt: 'x' }), (e) => e.kind === 'auth' && /Chave da API da Anthropic/.test(e.message));
  anthropicNext = () => { throw new Anthropic.InternalServerError(529, { error: {} }, 'overloaded', new Headers()); };
  await assert.rejects(ai.generateText({ feature: 'content', prompt: 'x' }), (e) => e.kind === 'server');
});

test('OpenAI: Responses API com input_text, input_image, input_file, JSON Schema estrito e leitura da saída', async () => {
  use('content', 'openai');
  routes.push([/api\.openai\.com\/v1\/responses$/, () => ({ json: { model: 'modelo-openai-teste-2026', status: 'completed', output: [{ type: 'reasoning', content: [] }, { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(okJson) }] }], usage: { input_tokens: 50, output_tokens: 9 } } })]);
  const out = await ai.generateJSON({ feature: 'content', system: 'Sistema', prompt: 'Gere', schema: SCHEMA, files: [{ mime: 'image/png', base64: PNG_B64 }, { mime: 'application/pdf', base64: PDF_B64, name: 'regulamento.pdf' }], maxTokens: 300 });
  assert.deepEqual(out.data, okJson); assert.equal(out.model, 'modelo-openai-teste-2026'); assert.deepEqual(out.usage, { input: 50, output: 9 });
  const req = http[0];
  assert.equal(req.method, 'POST'); assert.equal(req.headers.Authorization, 'Bearer sk-openai-falsa'); assert.equal(req.redirect, 'manual');
  assert.equal(req.body.model, 'modelo-openai-teste'); assert.equal(req.body.instructions, 'Sistema'); assert.equal(req.body.store, false); assert.equal(req.body.max_output_tokens, 300);
  const content = req.body.input[0].content;
  assert.equal(req.body.input[0].role, 'user');
  assert.deepEqual(content.map((c) => c.type), ['input_image', 'input_file', 'input_text']);
  assert.match(content[0].image_url, /^data:image\/png;base64,/);
  assert.match(content[1].file_data, /^data:application\/pdf;base64,/); assert.equal(content[1].filename, 'regulamento.pdf');
  const fmt = req.body.text.format;
  assert.equal(fmt.type, 'json_schema'); assert.equal(fmt.strict, true); assert.equal(fmt.name, 'content');
  assert.deepEqual(fmt.schema.required, ['titulo', 'itens', 'nota']); // estrito: todas as chaves; opcional vira anulável

  // output_text direto, recusa, resposta incompleta e chave inválida
  routes = [[/responses$/, () => ({ json: { status: 'completed', output_text: 'texto livre', output: [] } })]];
  assert.equal((await ai.generateText({ feature: 'content', prompt: 'x' })).text, 'texto livre');
  assert.equal(http.at(-1).body.text, undefined);
  routes = [[/responses$/, () => ({ json: { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'não posso' }] }] } })]];
  await assert.rejects(ai.generateText({ feature: 'content', prompt: 'x' }), (e) => e.kind === 'refusal');
  routes = [[/responses$/, () => ({ json: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] } })]];
  await assert.rejects(ai.generateText({ feature: 'content', prompt: 'x' }), (e) => e.kind === 'max_tokens');
  routes = [[/responses$/, () => ({ status: 401, json: { error: { message: 'Incorrect API key provided: sk-openai-falsa', code: 'invalid_api_key' } } })]];
  await assert.rejects(ai.generateText({ feature: 'content', prompt: 'x' }), (e) => e.kind === 'auth' && /OpenAI/.test(e.message) && !e.message.includes('sk-openai-falsa'));

  // Listar modelos
  routes = [[/api\.openai\.com\/v1\/models$/, () => ({ json: { data: [{ id: 'modelo-b' }, { id: 'modelo-a' }] } })]];
  assert.deepEqual(await ai.listModels('openai'), ['modelo-a', 'modelo-b']);
  assert.equal(http.at(-1).method, 'GET'); assert.equal(http.at(-1).headers.Authorization, 'Bearer sk-openai-falsa');
});

test('Gemini: generateContent com x-goog-api-key, inline_data, responseSchema convertido e filtros', async () => {
  use('content', 'gemini');
  routes.push([/generativelanguage\.googleapis\.com\/v1beta\/models\/modelo-gemini-teste:generateContent$/, () => ({ json: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'pensando', thought: true }, { text: JSON.stringify(okJson) }] } }], usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 8, thoughtsTokenCount: 2 }, modelVersion: 'modelo-gemini-teste-001' } })]);
  const out = await ai.generateJSON({ feature: 'content', system: 'Sistema', prompt: 'Gere', schema: SCHEMA, files: [{ mime: 'application/pdf', base64: PDF_B64 }] });
  assert.deepEqual(out.data, okJson); assert.deepEqual(out.usage, { input: 40, output: 10 }); assert.equal(out.model, 'modelo-gemini-teste-001');
  const req = http[0];
  assert.equal(req.headers['x-goog-api-key'], 'AIza-falsa'); assert.ok(!req.url.includes('AIza'), 'a chave não vai na URL');
  const parts = req.body.contents[0].parts;
  assert.deepEqual(parts[0], { inline_data: { mime_type: 'application/pdf', data: PDF_B64 } }); assert.equal(parts[1].text, 'Gere');
  assert.equal(req.body.systemInstruction.parts[0].text, 'Sistema');
  const gc = req.body.generationConfig;
  assert.equal(gc.responseMimeType, 'application/json');
  assert.equal(gc.responseSchema.type, 'OBJECT'); assert.equal(gc.responseSchema.additionalProperties, undefined);
  assert.deepEqual(gc.responseSchema.properties.nota, { nullable: true, type: 'STRING' });
  assert.equal(gc.responseSchema.properties.itens.items.type, 'STRING');
  assert.deepEqual(ai.toGeminiSchema({ type: 'string', enum: ['a', 'b'] }), { enum: ['a', 'b'], format: 'enum', type: 'STRING' });

  routes = [[/:generateContent$/, () => ({ json: { candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }] } })]];
  await assert.rejects(ai.generateText({ feature: 'content', prompt: 'x' }), (e) => e.kind === 'refusal');
  routes = [[/:generateContent$/, () => ({ json: { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } } })]];
  await assert.rejects(ai.generateText({ feature: 'content', prompt: 'x' }), (e) => e.kind === 'refusal');
  routes = [[/:generateContent$/, () => ({ status: 400, json: { error: { code: 400, message: 'API key not valid.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } } })]];
  await assert.rejects(ai.generateText({ feature: 'content', prompt: 'x' }), (e) => e.kind === 'auth');
  config.ai.gemini.model = '../../outra-rota';
  await assert.rejects(ai.generateText({ feature: 'content', prompt: 'x' }), (e) => e.kind === 'bad_config');
  config.ai.gemini.model = 'modelo-gemini-teste';

  routes = [[/v1beta\/models\?pageSize=1000$/, () => ({ json: { models: [{ name: 'models/gem-texto', supportedGenerationMethods: ['generateContent', 'countTokens'] }, { name: 'models/embedding-x', supportedGenerationMethods: ['embedContent'] }] } })]];
  assert.deepEqual(await ai.listModels('gemini'), ['gem-texto']);
});

test('Compatível com OpenAI: https público obrigatório (SSRF), chat/completions em JSON, imagem só com visão, sem PDF', async () => {
  for (const bad of ['http://api.exemplo-ia.com/v1', 'https://127.0.0.1/v1', 'https://10.0.0.5/v1', 'https://[::1]/v1', 'https://169.254.169.254/latest', 'https://localhost:11434/v1', 'https://ollama.local/v1', 'https://usuario:senha@api.exemplo-ia.com/v1', 'https://2130706433/v1', 'nada']) {
    assert.throws(() => ai.checkBaseUrl(bad), (e) => e.kind === 'bad_config', bad);
  }
  assert.equal(ai.checkBaseUrl('https://api.exemplo-ia.com/v1/?x=1'), 'https://api.exemplo-ia.com/v1');

  use('content', 'compat');
  routes.push([/^https:\/\/api\.exemplo-ia\.com\/v1\/chat\/completions$/, () => ({ json: { model: 'modelo-compat', choices: [{ finish_reason: 'stop', message: { content: '```json\n' + JSON.stringify(okJson) + '\n```' } }], usage: { prompt_tokens: 11, completion_tokens: 7 } } })]);
  const out = await ai.generateJSON({ feature: 'content', system: 'Sistema', prompt: 'Gere', schema: SCHEMA });
  assert.deepEqual(out.data, okJson); assert.deepEqual(out.usage, { input: 11, output: 7 });
  const req = http[0];
  assert.equal(req.headers.Authorization, 'Bearer chave-compat-falsa'); assert.equal(req.redirect, 'manual');
  assert.deepEqual(req.body.response_format, { type: 'json_object' });
  assert.equal(req.body.messages[0].role, 'system'); assert.match(req.body.messages[0].content, /JSON Schema/); assert.match(req.body.messages[0].content, /"titulo"/);
  assert.equal(req.body.messages[1].content, 'Gere');

  // imagem: recusada sem visão; com visão vai como image_url (data URI)
  await assert.rejects(ai.generateText({ feature: 'content', prompt: 'x', files: [{ mime: 'image/png', base64: PNG_B64 }] }), (e) => e.kind === 'unsupported');
  config.ai.compat.vision = 'on';
  routes = [[/chat\/completions$/, () => ({ json: { choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] } })]];
  await ai.generateText({ feature: 'content', prompt: 'Descreva', files: [{ mime: 'image/png', base64: PNG_B64 }] });
  const parts = http.at(-1).body.messages.at(-1).content;
  assert.equal(parts[0].type, 'text'); assert.equal(parts[1].type, 'image_url'); assert.match(parts[1].image_url.url, /^data:image\/png;base64,/);
  assert.equal(http.at(-1).body.response_format, undefined); // texto livre não pede JSON
  // PDF nunca
  await assert.rejects(ai.generateText({ feature: 'content', prompt: 'x', files: [{ mime: 'application/pdf', base64: PDF_B64 }] }), (e) => e.kind === 'unsupported' && /PDF/.test(e.message));

  // nome que resolve para a rede interna: bloqueado antes de qualquer envio
  const before = http.length;
  dns['api.exemplo-ia.com'] = ['192.168.0.10'];
  await assert.rejects(ai.generateText({ feature: 'content', prompt: 'x' }), (e) => e.kind === 'bad_config' && /rede interna/.test(e.message));
  assert.equal(http.length, before);
  dns['api.exemplo-ia.com'] = ['104.18.2.3'];
  // redirecionamento não é seguido
  routes = [[/chat\/completions$/, () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })]];
  await assert.rejects(ai.generateText({ feature: 'content', prompt: 'x' }), (e) => e.kind === 'network' && /redirecionamento/.test(e.message));
  assert.equal(http.length, before + 1);
  // finish_reason length = resposta cortada
  routes = [[/chat\/completions$/, () => ({ json: { choices: [{ finish_reason: 'length', message: { content: '{"a' } }] } })]];
  await assert.rejects(ai.generateJSON({ feature: 'content', prompt: 'x', schema: SCHEMA }), (e) => e.kind === 'max_tokens');
});

test('reserva: entra quando o principal falha (5xx, rede, recusa, arquivo não aceito), não entra com chave inválida', async () => {
  use('promo', 'openai', 'gemini');
  const gem = () => ({ json: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(okJson) }] } }] } });
  routes = [[/responses$/, () => ({ status: 503, json: { error: { message: 'down' } } })], [/:generateContent$/, gem]];
  const out = await ai.generateJSON({ feature: 'promo', prompt: 'x', schema: SCHEMA, orgId: 777 });
  assert.equal(out.provider, 'gemini'); assert.equal(out.usedFallback, true); assert.deepEqual(out.data, okJson);
  const rows = await db.all("SELECT provider, attempt, ok, outcome FROM ai_usage WHERE feature='promo' ORDER BY id");
  assert.deepEqual(rows.map((r) => [r.provider, r.attempt, r.ok, r.outcome]), [['openai', 1, 0, 'server'], ['gemini', 2, 1, 'ok']]);

  // erro de rede
  routes = [[/responses$/, () => { throw new TypeError('fetch failed'); }], [/:generateContent$/, gem]];
  assert.equal((await ai.generateJSON({ feature: 'promo', prompt: 'x', schema: SCHEMA })).provider, 'gemini');
  // recusa do principal
  routes = [[/responses$/, () => ({ json: { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'não' }] }] } })], [/:generateContent$/, gem]];
  assert.equal((await ai.generateJSON({ feature: 'promo', prompt: 'x', schema: SCHEMA })).provider, 'gemini');
  // JSON ilegível do principal
  routes = [[/responses$/, () => ({ json: { status: 'completed', output_text: 'isto não é JSON' } })], [/:generateContent$/, gem]];
  assert.equal((await ai.generateJSON({ feature: 'promo', prompt: 'x', schema: SCHEMA })).provider, 'gemini');
  // chave inválida: não troca de provedor (precisa de correção)
  http = [];
  routes = [[/responses$/, () => ({ status: 401, json: { error: { message: 'bad key' } } })], [/:generateContent$/, gem]];
  await assert.rejects(ai.generateJSON({ feature: 'promo', prompt: 'x', schema: SCHEMA }), (e) => e.kind === 'auth');
  assert.equal(http.length, 1);
  // as duas falham: mensagem com os dois motivos
  routes = [[/responses$/, () => ({ status: 500, json: {} })], [/:generateContent$/, () => ({ status: 502, json: {} })]];
  await assert.rejects(ai.generateJSON({ feature: 'promo', prompt: 'x', schema: SCHEMA }), (e) => e.kind === 'server' && /OpenAI: .*Google Gemini: /.test(e.summary));
  // principal sem PDF (compatível) e reserva com PDF: vai direto para a reserva, sem chamar o principal
  use('promo', 'compat', 'openai');
  http = [];
  routes = [[/responses$/, () => ({ json: { status: 'completed', output_text: JSON.stringify(okJson) } })]];
  const pdf = await ai.generateJSON({ feature: 'promo', prompt: 'x', schema: SCHEMA, files: [{ mime: 'application/pdf', base64: PDF_B64 }] });
  assert.equal(pdf.provider, 'openai'); assert.equal(http.length, 1); assert.match(http[0].url, /openai/);
  // principal sem chave: usa a reserva
  use('promo', 'anthropic', 'openai'); config.ai.anthropic.apiKey = '';
  assert.equal((await ai.generateJSON({ feature: 'promo', prompt: 'x', schema: SCHEMA })).provider, 'openai');
  // função desligada: nada é enviado
  http = []; config.ai.fn.promo.enabled = '';
  await assert.rejects(ai.generateText({ feature: 'promo', prompt: 'x' }), (e) => e.kind === 'disabled');
  assert.equal(http.length, 0);
});

test('limite mensal de chamadas por organização (por função)', async () => {
  use('support', 'openai', '', { limit: 2 });
  routes = [[/responses$/, () => ({ json: { status: 'completed', output_text: 'resposta' } })]];
  await ai.generateText({ feature: 'support', prompt: 'x', orgId: 501 });
  await ai.generateText({ feature: 'support', prompt: 'x', orgId: 501 });
  http = [];
  await assert.rejects(ai.generateText({ feature: 'support', prompt: 'x', orgId: 501 }), (e) => e.kind === 'limit' && /Limite mensal de 2/.test(e.message));
  assert.equal(http.length, 0, 'bloqueada antes de chamar o provedor');
  assert.equal(await ai.monthCount('support', 501), 2);
  assert.ok(await db.one("SELECT 1 FROM ai_usage WHERE feature='support' AND org_id=501 AND outcome='limit'"));
  // outra organização e outra função não são afetadas; sem organização não há limite
  await ai.generateText({ feature: 'support', prompt: 'x', orgId: 502 });
  use('content', 'openai', '', { limit: 2 });
  await ai.generateText({ feature: 'content', prompt: 'x', orgId: 501 });
  await ai.generateText({ feature: 'support', prompt: 'x' });
  // uso do mês passado não conta
  await db.run("UPDATE ai_usage SET created_at='2000-01-01T00:00:00.000Z' WHERE feature='support' AND org_id=501");
  await ai.generateText({ feature: 'support', prompt: 'x', orgId: 501 });
  assert.match(ai.monthStartIso(new Date('2026-03-01T02:00:00Z')), /^2026-02-01T03:00:00/); // 1º dia do mês em Brasília
});

test('análise de documentos: provedor configurável, reserva e limite da organização', async () => {
  const reply = { tipo_documento: 'RG', campos: { nome: 'ANA', cpf: null, data_nascimento: null, numero_documento: null, validade: null, razao_social: null, cnpj: null }, legibilidade: 'boa', sinais_problema: [] };
  use('doc_analysis', 'anthropic', 'openai');
  anthropicNext = () => { const A = require('@anthropic-ai/sdk'); throw new A.APIConnectionError({ message: 'sem rede' }); };
  routes = [[/responses$/, () => ({ json: { status: 'completed', model: 'modelo-openai-teste', output_text: JSON.stringify(reply) } })]];
  const seen = [];
  const r1 = await docAnalysis.analyze({ buffer: h.PDF, mime: 'application/pdf', expected: { nome: 'Ana' }, onAttempt: (a) => seen.push(a.provider) });
  assert.equal(r1.status, 'done'); assert.equal(r1.provider, 'openai'); assert.equal(r1.used_fallback, true); assert.deepEqual(r1.comparison, { nome: 'confere' });
  assert.deepEqual(seen, ['anthropic', 'openai'], 'acesso registrado antes de cada envio');
  assert.equal(http[0].body.input[0].content[0].type, 'input_file');
  // limite da organização vira "não analisado", sem envio
  config.ai.fn.doc_analysis.limit = 1;
  await docAnalysis.analyze({ buffer: h.PDF, mime: 'application/pdf', expected: {}, orgId: 900 });
  http = []; anthropicCalls = [];
  const r2 = await docAnalysis.analyze({ buffer: h.PDF, mime: 'application/pdf', expected: {}, orgId: 900 });
  assert.equal(r2.status, 'not_analyzed'); assert.match(r2.reason, /Limite mensal/); assert.equal(http.length + anthropicCalls.length, 0);
});

test('migração da integração antiga "Análise de documentos com IA" sem perder nada', async () => {
  await db.run('DELETE FROM settings WHERE "key" IN (?,?,?)', 'integration:ai_anthropic', 'integration:ai_fn_doc_analysis', 'integration_legacy:doc_ai');
  const box = integrations.encrypt('sk-ant-legado-123');
  await db.setSetting('integration:doc_ai', { enabled: 'on', api_key: box, auto: 'on' });
  await integrations.load();
  assert.equal(config.ai.anthropic.apiKey, 'sk-ant-legado-123');
  assert.equal(config.ai.fn.doc_analysis.enabled, 'on'); assert.equal(config.ai.fn.doc_analysis.auto, 'on'); assert.equal(config.ai.fn.doc_analysis.primary, 'anthropic');
  assert.equal(config.docAi.apiKey, 'sk-ant-legado-123'); assert.equal(config.docAi.enabled, 'on'); // compatibilidade
  assert.equal(await db.one('SELECT 1 FROM settings WHERE "key"=?', 'integration:doc_ai'), undefined);
  const legacy = await db.setting('integration_legacy:doc_ai', null);
  assert.deepEqual(legacy, { enabled: 'on', api_key: box, auto: 'on' }); // guardado como estava
  const stored = (await db.one('SELECT value FROM settings WHERE "key"=?', 'integration:ai_anthropic')).value;
  assert.ok(!stored.includes('sk-ant-legado'), 'continua cifrada');
  assert.ok(await db.one("SELECT 1 FROM audit_log WHERE action='integration.migrated'"));
  // de novo: não duplica nem sobrescreve o que foi salvo depois
  await db.setSetting('integration:ai_fn_doc_analysis', { enabled: '', primary: 'openai' });
  await db.setSetting('integration:doc_ai', { enabled: 'on', auto: 'on' });
  await integrations.load();
  assert.equal(config.ai.fn.doc_analysis.enabled, ''); assert.equal(config.ai.fn.doc_analysis.primary, 'openai');
  await db.run('DELETE FROM settings WHERE "key" IN (?,?,?)', 'integration:ai_anthropic', 'integration:ai_fn_doc_analysis', 'integration_legacy:doc_ai');
  await integrations.load();
});

test('telas: Central de IA só para admin, chaves nunca aparecem, Testar/Listar modelos no cartão, validação da URL, política', async () => {
  await integrations.load(); // volta à configuração salva (vazia)
  const { c: orgC } = await f.organizer({ approve: false, payments: false });
  const adm = new h.Client(); await h.login(adm, await h.makeAdmin()); await adm.post('/contexto', { context: 'admin' });
  assert.notEqual((await orgC.get('/admin/ia')).status, 200);

  let page = await adm.get('/admin/integracoes');
  assert.match(page.text, /Central de IA/); assert.match(page.text, /href="\/admin\/ia"/);
  assert.doesNotMatch(page.text, /id="int-ai_openai"/); assert.doesNotMatch(page.text, /int-doc_ai/);

  const SECRET = 'sk-openai-SEGREDO-123456';
  await adm.post('/admin/ia/ai_openai', { enabled: 'on', api_key: SECRET, model: 'modelo-openai-teste' });
  await adm.post('/admin/ia/ai_gemini', { enabled: 'on', api_key: 'AIzaSEGREDO-GEMINI', model: 'modelo-gemini-teste' });
  await adm.post('/admin/ia/ai_fn_content', { enabled: 'on', primary: 'openai', fallback: 'openai', limit: '30' });
  assert.equal(config.ai.openai.apiKey, SECRET); assert.equal(config.ai.fn.content.fallback, ''); assert.equal(config.ai.fn.content.limit, 30);
  const raw = (await db.one('SELECT value FROM settings WHERE "key"=?', 'integration:ai_openai')).value;
  assert.ok(!raw.includes('SEGREDO'), 'chave cifrada no banco');

  // Testar: resultado no cartão, sem a chave
  routes = [[/responses$/, () => ({ json: { status: 'completed', model: 'modelo-openai-teste', output_text: 'ok' } })], [/v1\/models$/, () => ({ json: { data: [{ id: 'modelo-openai-teste' }, { id: 'outro-modelo' }] } })]];
  const t = await adm.post('/admin/ia/ai_openai/teste', {});
  assert.match(t.text, /Conexão com OpenAI funcionando/); assert.match(t.url, /\/admin\/ia/);
  assert.equal(http[0].body.max_output_tokens >= 16, true);
  const lm = await adm.post('/admin/ia/ai_openai/modelos', {});
  assert.match(lm.text, /2 modelo\(s\) encontrados/); assert.match(lm.text, /<datalist id="models-openai">/); assert.match(lm.text, /list="models-openai"/);
  page = await adm.get('/admin/ia?abrir=ai_openai');
  assert.match(page.text, /Pronto — testado em/); assert.match(page.text, /Custo e privacidade/); assert.match(page.text, /Uso neste mês/);
  assert.match(page.text, /Análise de documentos/); assert.match(page.text, /Atendente virtual/);
  // todas as funções já têm tela que as usa (agentes de IA): assistente, divulgação e atendente
  assert.doesNotMatch(page.text, /Sem tela ainda/);
  assert.match(page.text, /Assistente de conteúdo do evento/); assert.match(page.text, /Agente de divulgação \(Organizador/); assert.match(page.text, /Atendente virtual na página pública do evento/);
  assert.match(page.text, /Verificação de documentos dos organizadores/); // função com tela que a usa
  for (const p of [page, t, lm, await adm.get('/admin/integracoes')]) { assert.ok(!p.text.includes(SECRET)); assert.ok(!p.text.includes('AIzaSEGREDO')); }
  // falha no teste também não mostra a chave
  routes = [[/responses$/, () => ({ status: 401, json: { error: { message: `Incorrect API key provided: ${SECRET}` } } })]];
  const bad = await adm.post('/admin/ia/ai_openai/teste', {});
  assert.match(bad.text, /Falha no teste/); assert.ok(!bad.text.includes(SECRET));
  assert.match((await adm.get('/admin/ia')).text, /Último teste falhou/);

  // URL do compatível: http e rede interna recusados na gravação
  const r1 = await adm.post('/admin/ia/ai_compat', { enabled: 'on', base_url: 'http://10.0.0.2/v1', model: 'x' });
  assert.match(r1.text, /https:\/\//); assert.equal(config.ai.compat.baseUrl, '');
  await adm.post('/admin/ia/ai_compat', { enabled: 'on', name: 'DeepSeek', base_url: 'https://api.exemplo-ia.com/v1/', model: 'deepseek-chat' });
  assert.equal(config.ai.compat.baseUrl, 'https://api.exemplo-ia.com/v1');
  // organizador não altera
  await orgC.post('/admin/ia/ai_openai', { api_key: 'sk-invasor' });
  assert.equal(config.ai.openai.apiKey, SECRET);

  // política de privacidade: provedores de IA, dados, finalidade e opcional
  const pol = await adm.get('/legal/privacy');
  assert.match(pol.text, /Uso de intelig[eê]ncia artificial/); assert.match(pol.text, /opcionais/); assert.match(pol.text, /OpenAI/); assert.match(pol.text, /assistente de conteúdo/i);
  assert.match(pol.text, /Ativadas no momento: assistente de conteúdo/);

  // limpeza
  for (const id of ['ai_openai', 'ai_gemini', 'ai_compat', 'ai_fn_content']) await db.run('DELETE FROM settings WHERE "key"=?', `integration:${id}`);
  await integrations.load();
});

test('revisão: resposta cortada aciona a reserva, effort só onde o Claude aceita, uso pela reserva marcado, teto total e mensagem sem detalhes', async () => {
  // resposta cortada pelo limite de tamanho no principal: a reserva tenta
  use('promo', 'anthropic', 'openai');
  anthropicNext = { stop_reason: 'max_tokens', model: 'claude-opus-5-5', content: [{ type: 'text', text: '{"tit' }], usage: { input_tokens: 5, output_tokens: 4000 } };
  routes = [[/responses$/, () => ({ json: { status: 'completed', model: 'modelo-openai-teste', output_text: JSON.stringify(okJson) } })]];
  const out = await ai.generateJSON({ feature: 'promo', prompt: 'x', schema: SCHEMA, orgId: 98101 });
  assert.equal(out.provider, 'openai'); assert.equal(out.usedFallback, true); assert.deepEqual(out.data, okJson);
  const rows = await db.all('SELECT provider, attempt, used_fallback, outcome FROM ai_usage WHERE org_id=98101 ORDER BY id');
  assert.deepEqual(rows.map((r) => [r.provider, Number(r.attempt), Number(r.used_fallback), r.outcome]), [['anthropic', 1, 0, 'max_tokens'], ['openai', 2, 1, 'ok']]);
  // principal inativo: a reserva é a 1ª chamada (attempt=1, base do limite), mas fica marcada como reserva
  config.ai.anthropic.enabled = '';
  await ai.generateJSON({ feature: 'promo', prompt: 'x', schema: SCHEMA, orgId: 98102 });
  const r2 = await db.one('SELECT attempt, used_fallback FROM ai_usage WHERE org_id=98102');
  assert.equal(Number(r2.attempt), 1); assert.equal(Number(r2.used_fallback), 1);
  config.ai.anthropic.enabled = 'on';

  // effort: vai junto do formato estruturado nos modelos Claude que aceitam; nos outros, não vai
  anthropicNext = { stop_reason: 'end_turn', model: 'claude-opus-5-5', content: [{ type: 'text', text: JSON.stringify(okJson) }], usage: {} };
  use('support', 'anthropic');
  await ai.generateJSON({ feature: 'support', prompt: 'x', schema: SCHEMA, effort: 'low' });
  assert.equal(anthropicCalls.at(-1).body.output_config.effort, 'low'); assert.equal(anthropicCalls.at(-1).body.output_config.format.type, 'json_schema');
  config.ai.anthropic.model = 'claude-haiku-4-5';
  await ai.generateJSON({ feature: 'support', prompt: 'x', schema: SCHEMA, effort: 'low' });
  assert.equal(anthropicCalls.at(-1).body.output_config.effort, undefined, 'modelo sem effort: o parâmetro não vai');
  config.ai.anthropic.model = 'claude-opus-5-5';
  assert.ok(ai.claudeSupportsEffort('claude-sonnet-4-6') && ai.claudeSupportsEffort('claude-opus-4-5') && !ai.claudeSupportsEffort('claude-sonnet-4-5') && !ai.claudeSupportsEffort('gpt-x'));

  // teto total da plataforma (todas as organizações somadas)
  use('content', 'anthropic', '', { globalLimit: (await ai.monthCountAll('content')) + 1 });
  await ai.generateJSON({ feature: 'content', prompt: 'x', schema: SCHEMA, orgId: 901 });
  const n = anthropicCalls.length;
  await assert.rejects(ai.generateJSON({ feature: 'content', prompt: 'x', schema: SCHEMA, orgId: 902 }), (e) => e.kind === 'limit' && e.scope === 'platform');
  assert.equal(anthropicCalls.length, n, 'nada é enviado depois do teto');
  config.ai.fn.content.globalLimit = '';

  // mensagem para quem não é da administração: sem chave, cota, provedor nem Central de IA
  for (const e of [new ai.AIError('auth', 'Chave da API da Anthropic inválida'), new ai.AIError('quota', 'Cota esgotada'), new ai.AIError('limit', 'Central de IA', { scope: 'org' }), new ai.AIError('limit', '', { scope: 'platform' })]) {
    assert.doesNotMatch(ai.userMessage(e), /Central de IA|chave|Anthropic|cota/i);
  }
  assert.match(ai.userMessage(new ai.AIError('limit', '', { scope: 'org' })), /Sua organização usou todas as gerações/);
});

test('compatível: a conexão usa o endereço conferido (sem DNS rebinding); endereços especiais IPv4/IPv6 bloqueados', async () => {
  for (const ip of ['0:0:0:0:0:0:0:1', '::ffff:7f00:1', '::ffff:10.0.0.1', 'fe80::1', 'fd12::1', 'ff02::1', '2002:c0a8:1::1', '64:ff9b::a9fe:a9fe', '2001:db8::1', '2001:0:4136::1', '198.51.100.7', '203.0.113.9']) assert.equal(ai.isPrivateIp(ip), true, ip);
  for (const ip of ['104.18.2.3', '2606:4700::1111']) assert.equal(ai.isPrivateIp(ip), false, ip);
  // 1ª resolução (conferência) pública; 2ª (a da própria conexão) interna: barrada antes de conectar
  let n = 0;
  ai.setDeps({ fetch: null, lookup: async () => (n++ === 0 ? [{ address: '104.18.2.3', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]) });
  try {
    use('content', 'compat');
    await assert.rejects(ai.generateText({ feature: 'content', prompt: 'x' }), (e) => e.kind === 'bad_config' && /rede interna/.test(e.message));
    assert.equal(n, 2, 'conferência antes e resolução da própria conexão');
    const got = await new Promise((res) => ai.pinnedLookup('x.test', { all: true }, (err, list) => res({ err, list })));
    assert.equal(got.err.code, 'EBLOCKEDHOST');
  } finally { ai.setDeps({ fetch: fakeFetch, lookup: fakeLookup }); }
});

test('Central de IA: "pronto" só depois de teste bem-sucedido (resumo em Integrações e selo da função); limites padrão e teto total', async () => {
  await integrations.load();
  const adm = new h.Client(); await h.login(adm, await h.makeAdmin()); await adm.post('/contexto', { context: 'admin' });
  await adm.post('/admin/ia/ai_openai', { enabled: 'on', api_key: 'sk-outra-chave', model: 'modelo-openai-teste' });
  await adm.post('/admin/ia/ai_fn_promo', { enabled: 'on', primary: 'openai', fallback: '' });
  assert.match((await adm.get('/admin/integracoes')).text, /0 provedor\(es\) pronto\(s\) · 1 ainda não testado\(s\)/);
  assert.match((await adm.get('/admin/ia')).text, /Ativa: OpenAI \(ainda não testado/);
  routes = [[/responses$/, () => ({ status: 401, json: { error: { message: 'bad key' } } })]];
  await adm.post('/admin/ia/ai_openai/teste', {});
  assert.match((await adm.get('/admin/integracoes')).text, /1 com teste falho/);
  assert.match((await adm.get('/admin/ia')).text, /Ativa, mas o último teste de OpenAI falhou/);
  routes = [[/responses$/, () => ({ json: { status: 'completed', model: 'modelo-openai-teste', output_text: 'ok' } })]];
  await adm.post('/admin/ia/ai_openai/teste', {});
  const integ = await adm.get('/admin/integracoes');
  assert.match(integ.text, /1 provedor\(es\) pronto\(s\) · 1 função\(ões\) ativada\(s\)/); assert.doesNotMatch(integ.text, /teste falho|não testado/);
  // limite por organização com padrão finito; teto total da plataforma; explicação de tokens
  const pg = await adm.get('/admin/ia?abrir=ai_fn_promo');
  assert.match(pg.text, /padrão da plataforma \(100 por organização por mês\)/); assert.match(pg.text, /Teto mensal total da plataforma/); assert.match(pg.text, /Token é a unidade/); assert.match(pg.text, /3\/4 de uma palavra/);
  assert.equal(config.ai.fn.promo.limit, 100);
  await adm.post('/admin/ia/ai_fn_promo', { enabled: 'on', primary: 'openai', fallback: '', global_limit: '250000' });
  assert.equal(config.ai.fn.promo.globalLimit, 250000);
  for (const id of ['ai_openai', 'ai_fn_promo']) await db.run('DELETE FROM settings WHERE "key"=?', `integration:${id}`);
  await integrations.load();
});
