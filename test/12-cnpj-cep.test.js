'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const f = require('./fixtures');
const { db } = h;
const config = require('../src/config');
const integrations = require('../src/lib/integrations');
const cnpjProvider = require('../src/lib/cnpjProvider');
const cepProvider = require('../src/lib/cepProvider');
const lookupRoutes = require('../src/routes/lookup');

const prev = { cnpj: { ...config.cnpj }, cep: { ...config.cep } };
before(h.start);
after(async () => {
  cnpjProvider.setFetch(null); cepProvider.setFetch(null);
  Object.assign(config.cnpj, prev.cnpj); Object.assign(config.cep, prev.cep);
  await integrations.load(); await h.stop();
});
beforeEach(() => lookupRoutes.resetLimits());

const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const BRASILAPI = {
  cnpj: '19131243000197', razao_social: 'CORRIDAS DO PARA LTDA', nome_fantasia: 'IARA EVENTOS', descricao_situacao_cadastral: 'ATIVA',
  data_inicio_atividade: '2015-03-10', cnae_fiscal: 9319101, cnae_fiscal_descricao: 'Produção e promoção de eventos esportivos',
  natureza_juridica: 'Sociedade Empresária Limitada', codigo_natureza_juridica: 2062, descricao_tipo_de_logradouro: 'AVENIDA',
  logradouro: 'PRESIDENTE VARGAS', numero: '100', complemento: 'SALA 2', bairro: 'CAMPINA', municipio: 'BELEM', uf: 'PA', cep: '66010000',
  ddd_telefone_1: '9132220000', email: 'CONTATO@IARA.EXEMPLO',
};
const RECEITAWS = {
  status: 'OK', nome: 'RECEITA EXEMPLO SA', fantasia: 'EXEMPLO', situacao: 'ATIVA', abertura: '01/02/2001',
  atividade_principal: [{ code: '93.19-1-01', text: 'Produção e promoção de eventos esportivos' }], natureza_juridica: '205-4 - Sociedade Anônima Fechada',
  logradouro: 'RUA A', numero: '1', complemento: '', bairro: 'CENTRO', municipio: 'ANANINDEUA', uf: 'PA', cep: '67.030-000', telefone: '(91) 3333-4444 / (91) 9999-0000', email: 'a@b.exemplo',
};

test('CNPJ: BrasilAPI e ReceitaWS normalizados, ReceitaWS com token, erros amigáveis', async () => {
  const valid = h.cnpjFrom('191312430');
  const calls = [];
  Object.assign(config.cnpj, { provider: 'brasilapi', token: 'segredo-nao-usado' });
  const b = await cnpjProvider.lookup(valid, { fetchImpl: async (url, o) => { calls.push({ url, o }); return json(200, BRASILAPI); } });
  assert.equal(b.ok, true);
  assert.equal(calls[0].url, `https://brasilapi.com.br/api/cnpj/v1/${valid}`);
  assert.equal(calls[0].o.headers.Authorization, undefined, 'BrasilAPI não recebe token');
  assert.equal(b.source, 'provider:BrasilAPI');
  assert.deepEqual(b.data.cnae, { code: '9319-1/01', description: 'Produção e promoção de eventos esportivos' });
  assert.equal(b.data.legal_nature, '206-2 - Sociedade Empresária Limitada');
  assert.equal(b.data.opened_at, '2015-03-10');
  assert.equal(b.data.phone, '(91) 3222-0000');
  assert.equal(b.data.email, 'contato@iara.exemplo');
  assert.deepEqual(b.data.address, { street: 'AVENIDA PRESIDENTE VARGAS', number: '100', complement: 'SALA 2', district: 'CAMPINA', city: 'BELEM', state: 'PA', zip: '66010-000' });

  Object.assign(config.cnpj, { provider: 'receitaws', token: 'tok-rws' });
  calls.length = 0;
  const r = await cnpjProvider.lookup(valid, { fetchImpl: async (url, o) => { calls.push({ url, o }); return json(200, RECEITAWS); } });
  assert.equal(calls[0].url, `https://receitaws.com.br/v1/cnpj/${valid}`);
  assert.equal(calls[0].o.headers.Authorization, 'Bearer tok-rws');
  assert.equal(r.data.legal_name, 'RECEITA EXEMPLO SA');
  assert.equal(r.data.opened_at, '2001-02-01');
  assert.equal(r.data.cnae.code, '93.19-1-01');
  assert.equal(r.data.phone, '(91) 3333-4444');
  assert.equal(r.data.address.zip, '67.030-000'.replace('.', ''));
  assert.equal((await cnpjProvider.lookup(valid, { fetchImpl: async () => json(200, { status: 'ERROR', message: 'CNPJ inválido' }) })).error, 'not_found');
  assert.equal((await cnpjProvider.lookup(valid, { fetchImpl: async () => json(429, {}) })).error, 'unavailable');
  assert.equal((await cnpjProvider.lookup('11.111.111/1111-11')).error, 'invalid');
  config.cnpj.provider = '';
  assert.equal((await cnpjProvider.lookup(valid)).error, 'not_configured');
});

test('CEP: ViaCEP, reserva BrasilAPI, não encontrado, desativado e cache', async () => {
  config.cep.provider = 'viacep';
  const urls = [];
  cepProvider.setFetch(async (url) => { urls.push(url); return json(200, { cep: '66010-000', logradouro: 'Avenida Presidente Vargas', complemento: '', bairro: 'Campina', localidade: 'Belém', uf: 'PA' }); });
  const a = await cepProvider.lookup('66010-000');
  assert.equal(a.ok, true); assert.equal(a.source, 'ViaCEP');
  assert.deepEqual(a.data, { zip: '66010-000', street: 'Avenida Presidente Vargas', complement: '', district: 'Campina', city: 'Belém', state: 'PA' });
  await cepProvider.lookup('66010000');
  assert.equal(urls.length, 1, 'segunda consulta vem do cache');

  cepProvider.setFetch(async (url) => { if (url.includes('viacep')) throw new Error('fora do ar'); return json(200, { cep: '67030000', street: 'Rua B', neighborhood: 'Centro', city: 'Ananindeua', state: 'PA' }); });
  const b = await cepProvider.lookup('67030-000');
  assert.equal(b.source, 'BrasilAPI'); assert.equal(b.data.city, 'Ananindeua');

  cepProvider.setFetch(async (url) => (url.includes('viacep') ? json(200, { erro: true }) : json(404, {})));
  assert.equal((await cepProvider.lookup('99999-999')).error, 'not_found');
  cepProvider.setFetch(async () => { throw new Error('sem rede'); });
  assert.equal((await cepProvider.lookup('88888-888')).error, 'unavailable');
  assert.equal((await cepProvider.lookup('123')).error, 'invalid');
  config.cep.provider = '';
  assert.equal((await cepProvider.lookup('66010-000')).error, 'not_configured');
});

test('endpoints /api/consulta: login, validação, token não exposto, limite por minuto e rascunho do cadastro', async () => {
  const valid = h.cnpjFrom('191312431');
  Object.assign(config.cnpj, { provider: 'receitaws', token: 'tok-super-secreto' });
  config.cep.provider = 'viacep';
  cnpjProvider.setFetch(async () => json(200, BRASILAPI));
  cepProvider.setFetch(async () => json(200, { logradouro: 'Rua das Mangueiras', bairro: 'Nazaré', localidade: 'Belém', uf: 'PA' }));

  const anon = new h.Client();
  const r0 = await anon.get(`/api/consulta/cnpj/${valid}`);
  assert.equal(r0.status, 401);
  assert.equal((await anon.get('/api/consulta/cep/66010000')).status, 401);

  const a = await f.athlete();
  const bad = await a.c.get('/api/consulta/cnpj/11111111111111');
  assert.equal(bad.status, 400); assert.match(JSON.parse(bad.text).message, /CNPJ inválido/);
  const ok = await a.c.get(`/api/consulta/cnpj/${valid}`);
  assert.equal(ok.status, 200);
  const j = JSON.parse(ok.text);
  assert.equal(j.source, 'ReceitaWS');
  assert.equal(j.fill.legal_name, 'CORRIDAS DO PARA LTDA');
  assert.equal(j.fill.cnae, '9319-1/01 - Produção e promoção de eventos esportivos');
  assert.equal(j.fill.state, 'PA');
  assert.doesNotMatch(ok.text, /tok-super-secreto/);
  assert.doesNotMatch(ok.text, /Receita Federal/);

  const cep = JSON.parse((await a.c.get('/api/consulta/cep/66010-000')).text);
  assert.equal(cep.fill.city, 'Belém'); assert.equal(cep.fill.address, 'Rua das Mangueiras, Nazaré');
  assert.equal((await a.c.get('/api/consulta/cep/123')).status, 400);

  cepProvider.setFetch(async () => { throw new Error('sem rede'); });
  const down = await a.c.get('/api/consulta/cep/12345678');
  assert.equal(down.status, 502); assert.match(JSON.parse(down.text).message, /manualmente/);

  // limite: 20 por minuto
  lookupRoutes.resetLimits();
  let last;
  for (let i = 0; i < 21; i++) last = await a.c.get(`/api/consulta/cnpj/${valid}`);
  assert.equal(last.status, 429);
  lookupRoutes.resetLimits();

  // cadastro do organizador: consulta pelo navegador fica registrada no rascunho (origem dos dados)
  const o = new h.Client(); const email = 'cnpjcep@teste.local';
  await h.signup(o, { name: 'Org CNPJ', email, perfil: 'organizador' }); await h.verifyEmail(o, email);
  await o.post('/organizador/cadastro/1', { acao: 'avancar' });
  const form = await o.get('/organizador/cadastro?etapa=2');
  assert.match(form.text, /data-lookup="cnpj"/);
  assert.match(form.text, /data-lookup="cep"/);
  assert.match(form.text, /data-fill="legal_name"/);
  assert.match(form.text, /Não é uma validação direta junto à Receita Federal/);
  assert.equal((await o.get(`/api/consulta/cnpj/${valid}?cadastro=1`)).status, 200);
  const user = await db.one('SELECT id FROM users WHERE email=?', email);
  const d = JSON.parse((await db.one('SELECT data FROM onboarding_drafts WHERE user_id=?', user.id)).data);
  assert.equal(d.lookup.cnpj, valid); assert.equal(d.lookup.source, 'provider:ReceitaWS');
  const saved = await o.postMultipart('/organizador/cadastro/2', { acao: 'salvar', person_type: 'pj', cnpj: valid, legal_name: 'CORRIDAS DO PARA LTDA', trade_name: 'IARA EVENTOS', zip: '66010-000', city: 'BELEM', state: 'PA', link_role: 'socio' });
  assert.ok(saved.status < 400);
  const org = await db.one('SELECT cnpj_source, cnpj_status FROM organizations WHERE cnpj=?', valid);
  assert.equal(org.cnpj_source, 'provider:ReceitaWS'); assert.equal(org.cnpj_status, 'ATIVA');
});

test('administração: opções de fornecedor, teste da consulta e status', async () => {
  const adm = new h.Client(); await h.login(adm, await h.makeAdmin('cnpjcep-admin@teste.local')); await adm.post('/contexto', { context: 'admin' });
  await adm.post('/admin/integracoes/cnpj', { provider: 'brasilapi' });
  await adm.post('/admin/integracoes/cep', { provider: 'viacep' });
  assert.equal(config.cnpj.provider, 'brasilapi'); assert.equal(config.cep.provider, 'viacep');
  const page = await adm.get('/admin/integracoes?abrir=cnpj');
  assert.match(page.text, /BrasilAPI \(gratuita\)/); assert.match(page.text, /ReceitaWS/); assert.match(page.text, /Outro fornecedor por API/);
  assert.match(page.text, /Consulta de CEP/); assert.match(page.text, /Ativa: BrasilAPI/);
  cnpjProvider.setFetch(async () => json(200, BRASILAPI));
  const t = await adm.post('/admin/integracoes/cnpj/teste', { cnpj: h.cnpjFrom('191312432') });
  assert.match(t.text, /Consulta funcionando \(BrasilAPI\): CORRIDAS DO PARA LTDA/);
  cepProvider.setFetch(async () => json(200, { logradouro: 'Rua X', bairro: 'Umarizal', localidade: 'Belém', uf: 'PA' }));
  const tc = await adm.post('/admin/integracoes/cep/teste', { cep: '66050-000' });
  assert.match(tc.text, /Consulta funcionando \(ViaCEP\)/);
  // desativar explicitamente é respeitado
  await adm.post('/admin/integracoes/cep', { provider: '' });
  assert.equal(config.cep.provider, '');
  await db.run("DELETE FROM settings WHERE \"key\" IN ('integration:cnpj','integration:cep')");
});
