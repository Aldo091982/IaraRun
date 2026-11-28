'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const f = require('./fixtures');
const { db } = h;
const config = require('../src/config');
const integrations = require('../src/lib/integrations');
const docAnalysis = require('../src/lib/docAnalysis');
const { statusLabel } = require('../src/lib/statusLabels');

const prev = { ...config.docAi };
let calls = [];
let nextResponse = null;
const fakeFactory = () => ({ messages: { create: async (body) => { calls.push(body); return typeof nextResponse === 'function' ? nextResponse(body) : nextResponse; } } });
const reply = (obj, stop = 'end_turn') => ({ stop_reason: stop, content: [{ type: 'text', text: JSON.stringify(obj) }] });

before(async () => { await h.start(); docAnalysis.setClientFactory(fakeFactory); });
after(async () => { docAnalysis.setClientFactory(null); Object.assign(config.docAi, prev); await integrations.load(); await h.stop(); });

test('comparação no nosso código: confere, diverge, não encontrado (acentos, caixa, CPF, datas)', () => {
  const cmp = docAnalysis.compare(
    { nome: 'José  da Conceição', cpf: '123.456.789-09', data_nascimento: '1990-05-04', cnpj: '11.222.333/0001-81' },
    { nome: 'JOSE DA CONCEICAO', cpf: '12345678909', data_nascimento: '04/05/1991', cnpj: null },
  );
  assert.deepEqual(cmp, { nome: 'confere', cpf: 'confere', data_nascimento: 'diverge', cnpj: 'nao_encontrado' });
  assert.equal(docAnalysis.isoDate('4/5/1990'), '1990-05-04');
});

test('analyze: formato do pedido, recusa e max_tokens viram "não analisado"', async () => {
  Object.assign(config.docAi, { enabled: 'on', apiKey: 'sk-ant-falsa', auto: '' });
  calls = [];
  nextResponse = reply({ tipo_documento: 'RG', campos: { nome: 'MARIA SILVA', cpf: null, data_nascimento: null, numero_documento: '1', validade: null, razao_social: null, cnpj: null }, legibilidade: 'boa', sinais_problema: ['foto de tela'] });
  const ok = await docAnalysis.analyze({ buffer: h.PDF, mime: 'application/pdf', expected: { nome: 'Maria Silva', cpf: '12345678909' } });
  assert.equal(ok.status, 'done');
  assert.deepEqual(ok.comparison, { nome: 'confere', cpf: 'nao_encontrado' });
  assert.match(ok.summary, /Alertas: foto de tela/);
  const body = calls[0];
  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.output_config.format.type, 'json_schema');
  assert.equal(body.messages[0].content[0].type, 'document');
  assert.equal(body.thinking, undefined); assert.equal(body.tool_choice, undefined);
  const img = await docAnalysis.analyze({ buffer: h.PNG, mime: 'image/png', expected: {} });
  assert.equal(calls[1].messages[0].content[0].type, 'image'); assert.equal(img.status, 'done');

  nextResponse = { stop_reason: 'refusal', content: [] };
  const ref = await docAnalysis.analyze({ buffer: h.PDF, mime: 'application/pdf', expected: {} });
  assert.equal(ref.status, 'not_analyzed'); assert.match(ref.reason, /recusou/);
  nextResponse = { stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"tipo' }] };
  assert.equal((await docAnalysis.analyze({ buffer: h.PDF, mime: 'application/pdf', expected: {} })).status, 'not_analyzed');
  nextResponse = () => { const Anthropic = require('@anthropic-ai/sdk'); throw new Anthropic.AuthenticationError(401, { error: {} }, 'bad', new Headers()); };
  const err = await docAnalysis.analyze({ buffer: h.PDF, mime: 'application/pdf', expected: {} });
  assert.equal(err.status, 'error'); assert.match(err.reason, /Chave da API/);
});

test('fluxo admin: integração desativada não envia, só admin, log de acesso, situação traduzida, nunca decide sozinha', async () => {
  const { c: orgC, org } = await f.organizer({ approve: false, payments: false });
  const doc = await db.one("SELECT * FROM documents WHERE org_id=? AND kind='identity' ORDER BY id DESC", org.id);
  const admin = new h.Client(); await h.login(admin, await h.makeAdmin()); await admin.post('/contexto', { context: 'admin' });

  // desativada: nada é enviado
  Object.assign(config.docAi, { enabled: '', apiKey: 'sk-ant-falsa', auto: 'on' });
  calls = [];
  const off = await docAnalysis.runForDocument(doc.id, {});
  assert.equal(off.skipped, true); assert.equal(calls.length, 0);
  let page = await admin.get(`/admin/organizadores/${org.id}`);
  assert.doesNotMatch(page.text, /Analisar com IA/);
  assert.match(page.text, /Enviado — aguardando análise/); assert.doesNotMatch(page.text, />submitted</);

  // ativada
  Object.assign(config.docAi, { enabled: 'on', auto: '' });
  const owner = await db.one("SELECT u.* FROM org_members m JOIN users u ON u.id=m.user_id WHERE m.org_id=? AND m.role='owner'", org.id);
  nextResponse = reply({ tipo_documento: 'CNH', campos: { nome: owner.name.toUpperCase(), cpf: null, data_nascimento: null, numero_documento: null, validade: '2020-01-01', razao_social: null, cnpj: null }, legibilidade: 'regular', sinais_problema: ['documento vencido'] });

  // organizador não pode acionar
  const denied = await orgC.post(`/admin/documentos/${doc.id}/analisar-ia`, {});
  assert.notEqual(denied.status, 200);
  assert.equal(calls.length, 0);

  const r = await admin.post(`/admin/documentos/${doc.id}/analisar-ia`, {});
  assert.equal(r.status, 200);
  assert.equal(calls.length, 1);
  assert.match(r.text, /Sugestão automática — a decisão é de quem analisa/);
  assert.match(r.text, /Confere/); assert.match(r.text, /documento vencido/); assert.match(r.text, /CNH/);
  const row = await db.one('SELECT * FROM document_analyses WHERE document_id=? ORDER BY id DESC', doc.id);
  assert.equal(row.status, 'done'); assert.equal(row.model, 'claude-opus-5-5'); assert.ok(row.created_by);
  assert.ok(await db.one("SELECT 1 FROM audit_log WHERE action='document.ai_sent' AND entity_id=?", String(doc.id)));
  assert.equal((await db.one('SELECT status FROM documents WHERE id=?', doc.id)).status, 'submitted'); // não decide sozinha

  // automática ao receber: roda fora da requisição
  Object.assign(config.docAi, { auto: 'on' });
  calls = [];
  await orgC.postMultipart('/organizador/empresa/documentos', { identity: { buffer: h.PDF, type: 'application/pdf', name: 'novo.pdf' } });
  for (let i = 0; i < 50 && !calls.length; i++) await new Promise((res) => setTimeout(res, 50));
  const newest = await db.one('SELECT id FROM documents WHERE org_id=? ORDER BY id DESC', org.id);
  for (let i = 0; i < 50 && !await db.one('SELECT 1 FROM document_analyses WHERE document_id=?', newest.id); i++) await new Promise((res) => setTimeout(res, 50));
  assert.ok(await db.one('SELECT 1 FROM document_analyses WHERE document_id=?', newest.id));

  // política de privacidade menciona a análise por IA
  page = await admin.get('/legal/privacy');
  assert.match(page.text, /fornecedor de intelig/);
});

test('tradução de situações', () => {
  assert.deepEqual(statusLabel('document', 'verified'), ['Verificado', 'ok']);
  assert.deepEqual(statusLabel('document', 'rejected'), ['Recusado', 'danger']);
  assert.equal(statusLabel('user', 'active')[0], 'Ativo');
  assert.equal(statusLabel('qualquer', 'pending')[0], 'Pendente');
});
