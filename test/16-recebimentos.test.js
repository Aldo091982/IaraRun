'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./helpers');
const f = require('./fixtures');
const { db } = h;
const config = require('../src/config');
const integ = require('../src/lib/integrations');
const mpOauth = require('../src/lib/mpOauth');
const pixBank = require('../src/lib/pixBank');
const R = require('../src/lib/receiving');
const { handleNotification, handlePixBank } = require('../src/routes/webhooks');

let admin;
const ctx = {};
before(async () => {
  await h.start();
  admin = new h.Client(); await h.login(admin, await h.makeAdmin()); await admin.post('/contexto', { context: 'admin' });
});
after(async () => { mpOauth.setFetch(null); pixBank.setTransport(null); await h.stop(); });
const order = async (code) => await db.one('SELECT * FROM orders WHERE code=?', code);
const orgRow = async (id) => await db.one('SELECT * FROM organizations WHERE id=?', id);
const rules = (over = {}) => admin.post('/admin/recebimentos', { fee_percent: '10', models: { 0: 'organizer', 1: 'platform' }, mp_fee_mode: 'inform', payout_days: '3', ...over });
const today = () => new Date().toISOString().slice(0, 10);

test('cada organização escolhe como recebe (auditado) e o percentual fica congelado em cada pedido', async () => {
  assert.equal((await rules()).status, 200);
  assert.deepEqual((await R.settings()).models, ['organizer', 'platform']);
  assert.ok(await db.one("SELECT 1 FROM audit_log WHERE action='admin.receiving_settings'"));
  const o = await f.organizer(); const ev = await f.event(o.c); // lote de R$ 50,00
  const page = await o.c.get('/organizador/recebimentos');
  assert.match(page.text, /Na minha conta/);
  assert.match(page.text, /Na conta da plataforma/);
  assert.match(page.text, /10%/);
  assert.match(page.text, /Ainda não escolhida/);

  // venda antes da escolha: sem modelo, comissão de 10% congelada
  const a1 = await f.athlete(); const A = await f.register(a1, ev);
  assert.equal(A.order.receiver_model, null);
  assert.equal(A.order.platform_fee_percent, 10);
  assert.equal(A.order.platform_fee_cents, 500);

  // sem confirmar que a mudança vale só para vendas novas, nada muda
  await o.c.post('/organizador/recebimentos/modelo', { modelo: 'platform' });
  assert.equal((await orgRow(o.org.id)).receiver_model, null);
  await o.c.post('/organizador/recebimentos/modelo', { modelo: 'platform', ciente: 1 });
  assert.equal((await orgRow(o.org.id)).receiver_model, 'platform');
  const log = await db.one("SELECT * FROM audit_log WHERE action='org.receiver_model_changed' AND org_id=?", o.org.id);
  assert.match(log.detail, /"to":"platform"/);
  assert.match((await h.lastMailTo(o.email)).subject, /Forma de recebimento: Na conta da plataforma/);

  // administração define 20% só para esta organização: vale para a próxima venda
  await admin.post(`/admin/recebimentos/organizacoes/${o.org.id}`, { fee_percent: '20', mp_fee_mode: '' });
  assert.equal((await orgRow(o.org.id)).platform_fee_percent, 20);
  assert.ok(await db.one("SELECT 1 FROM audit_log WHERE action='admin.org_receiving_terms' AND org_id=?", o.org.id));
  const a2 = await f.athlete(); const B = await f.register(a2, ev);
  assert.equal(B.order.receiver_model, 'platform');
  assert.equal(B.order.platform_fee_percent, 20);
  assert.equal(B.order.platform_fee_cents, 1000);

  // pagar depois da mudança não altera o percentual da venda anterior
  await f.pay(a1, A.code); await f.pay(a2, B.code);
  const pa = await order(A.code); const pb = await order(B.code);
  assert.equal(pa.status, 'paid'); assert.equal(pb.status, 'paid');
  assert.equal(pa.platform_fee_percent, 10); assert.equal(pa.platform_fee_cents, 500);
  assert.equal(pa.receiver_account, 'platform'); assert.equal(pb.receiver_account, 'platform');

  // forma não liberada pela administração é recusada
  await rules({ models: { 0: 'platform' } });
  const refused = await o.c.post('/organizador/recebimentos/modelo', { modelo: 'organizer', ciente: 1 });
  assert.match(refused.text, /não está liberada/);
  assert.equal((await orgRow(o.org.id)).receiver_model, 'platform');
  await rules();
  // colaborador sem ser o responsável não altera
  const colab = await f.athlete();
  await o.c.post('/organizador/equipe', { email: colab.email, perm_finance: 1 });
  await colab.c.post('/contexto', { context: `org:${o.org.id}` });
  await colab.c.post('/organizador/recebimentos/modelo', { modelo: 'organizer', ciente: 1 });
  assert.equal((await orgRow(o.org.id)).receiver_model, 'platform');
  Object.assign(ctx, { o, ev, A, B, colab });
});

test('vendas de teste/demonstração e anteriores ao extrato ficam fora dos totais e dos repasses', async () => {
  const { o, A, B } = ctx;
  // A e B foram pagos no simulador (demonstração): aparecem marcados, sem valor a repassar
  let st = await R.statement({ orgId: o.org.id });
  assert.deepEqual(st.rows.filter((x) => [A.code, B.code].includes(x.code)).map((x) => x.state), ['test', 'test']);
  assert.equal(st.totals.payout_cents, 0); assert.equal(st.totals.gross, 0);
  assert.equal(st.totals.test_count, 2);
  assert.ok(!(await R.pendingByOrg()).some((x) => x.org.id === o.org.id), 'nada a repassar para vendas de teste');
  const ext = await o.c.get('/organizador/recebimentos/extrato');
  assert.match(ext.text, /Teste — sem valor real/);
  assert.match(ext.text, /2 venda\(s\) de teste ou demonstração/);
  const receipt = { buffer: h.PDF, type: 'application/pdf', name: 'comprovante.pdf' };
  const tryTest = await admin.postMultipart(`/admin/recebimentos/repasses/${o.org.id}`, { ids: `${A.order.id}`, expected_net: '4500', paid_on: today(), receipt });
  assert.match(tryTest.text, /não são vendas reais/);
  // Venda anterior ao recebimento por organização (sem conta registrada): acerto à parte
  await db.run('UPDATE payments SET live=1 WHERE order_id=?', A.order.id);
  await db.run('UPDATE orders SET receiver_account=NULL WHERE id=?', A.order.id);
  st = await R.statement({ orgId: o.org.id });
  assert.equal(st.rows.find((x) => x.code === A.code).state, 'legacy');
  assert.equal(st.totals.legacy_count, 1);
  assert.equal(st.totals.payout_cents, 0);
  // A partir daqui, A e B passam a ser vendas reais na conta da plataforma (como em produção)
  await db.run("UPDATE orders SET receiver_account='platform' WHERE id=?", A.order.id);
  await db.run('UPDATE payments SET live=1 WHERE order_id IN (?,?)', A.order.id, B.order.id);
});

test('comissão em centavos sem erro de ponto flutuante (meio centavo arredonda para cima)', () => {
  assert.equal(R.commissionCents({ subtotal_cents: 11000, discount_cents: 0 }, 0.35), 39);
  assert.equal(R.commissionCents({ subtotal_cents: 3000, discount_cents: 0 }, 1.15), 35);
  assert.equal(R.commissionCents({ subtotal_cents: 5000, discount_cents: 0 }, 0.57), 29);
  assert.equal(R.commissionCents({ subtotal_cents: 5000, discount_cents: 0 }, 10), 500);
  assert.equal(R.commissionCents({ subtotal_cents: 5000, discount_cents: 1000 }, 12.5), 500);
  assert.equal(R.commissionCents({ subtotal_cents: 999, discount_cents: 0 }, 0), 0);
});

test('extrato com comissão e CSV; repasse marcado só pela administração, com comprovante privado e e-mail', async () => {
  const { o, ev, A, B, colab } = ctx;
  const st = await R.statement({ orgId: o.org.id });
  const rowA = st.rows.find((x) => x.code === A.code); const rowB = st.rows.find((x) => x.code === B.code);
  assert.equal(rowA.holder, 'platform');
  assert.equal(rowA.commission, 500); assert.equal(rowA.net, 4500);
  assert.equal(rowB.commission, 1000); assert.equal(rowB.net, 4000);
  assert.equal(st.totals.payout_cents, 8500);
  assert.equal(rowA.expected.slice(0, 10), new Date(new Date(ev.start_utc).getTime() + 3 * 864e5).toISOString().slice(0, 10), 'repasse previsto 3 dias após o evento');
  assert.equal(rowA.state, 'pending');

  const ext = await o.c.get('/organizador/recebimentos/extrato');
  assert.equal(ext.status, 200);
  assert.ok(ext.text.includes(A.code) && ext.text.includes(B.code));
  assert.match(ext.text, /Repasse pendente/);
  assert.match(ext.text, /85,00/);
  assert.match(ext.text, /\(20%\)/);
  // colaborador com a função Financeiro vê o extrato
  assert.equal((await colab.c.get('/organizador/recebimentos/extrato')).status, 200);
  const csv = await o.c.get('/organizador/recebimentos/extrato.csv');
  assert.match(csv.text, /Comissão \(%\)/);
  assert.ok(csv.text.includes(A.code));
  assert.match(csv.text, /TOTAL/);
  assert.match(csv.text, /85,00/);

  // dados de repasse: criptografados no banco, mascarados para o organizador
  const doc = o.org.cnpj;
  // conta de terceiro (outro CNPJ) não é aceita
  const third = await o.c.post('/organizador/recebimentos/repasse', { kind: 'pix', pix_key_type: 'email', pix_key: 'outro@terceiro.local', holder_name: 'Terceiro LTDA', holder_doc: h.cnpjFrom('99888777000') });
  assert.match(third.text, /precisa ser da própria organização/);
  assert.equal((await orgRow(o.org.id)).payout_account, null);
  await o.c.post('/organizador/recebimentos/repasse', { kind: 'pix', pix_key_type: 'email', pix_key: 'financeiro@org-teste.local', holder_name: 'Org Teste LTDA', holder_doc: doc });
  assert.match((await h.lastMailTo(o.email)).subject, /Dados de repasse cadastrados/, 'o responsável é avisado a cada alteração');
  const raw = (await orgRow(o.org.id)).payout_account;
  assert.ok(raw && !raw.includes('financeiro@org-teste.local') && !raw.includes(doc));
  const pg = await o.c.get('/organizador/recebimentos');
  assert.ok(!pg.text.includes('financeiro@org-teste.local'));
  assert.match(pg.text, /f\*\*\*@org-teste\.local/);
  assert.ok(await db.one("SELECT 1 FROM audit_log WHERE action='org.payout_account_updated' AND org_id=? AND detail NOT LIKE '%financeiro@%'", o.org.id));

  // o organizador não consegue registrar repasse
  const receipt = { buffer: h.PDF, type: 'application/pdf', name: 'comprovante.pdf' };
  const tryOrg = await o.c.postMultipart(`/admin/recebimentos/repasses/${o.org.id}`, { ids: `${rowA.id},${rowB.id}`, paid_on: today(), receipt });
  assert.equal(tryOrg.status, 403);
  assert.equal((await order(A.code)).payout_id, null);

  // administração vê os dados completos (acesso auditado)
  const view = await admin.get(`/admin/recebimentos/repasses/${o.org.id}`);
  assert.ok(view.text.includes('financeiro@org-teste.local'));
  assert.ok(await db.one("SELECT 1 FROM audit_log WHERE action='admin.payout_account_viewed' AND org_id=?", o.org.id));
  assert.match((await admin.get('/admin/recebimentos')).text, /Ver e registrar repasse/);
  assert.match(view.text, /name="expected_net" value="8500"/);
  assert.match(view.text, /alterados há menos de 7 dias/, 'aviso de dados de repasse recém-alterados');
  // sem comprovante não registra
  const noFile = await admin.postMultipart(`/admin/recebimentos/repasses/${o.org.id}`, { ids: `${rowA.id},${rowB.id}`, expected_net: '8500', paid_on: today() });
  assert.match(noFile.text, /Envie o comprovante/);
  assert.equal((await db.one('SELECT COUNT(*) n FROM payouts')).n, 0);
  // o líquido mudou depois que a página foi aberta (ex.: chegou a taxa do meio de pagamento): não registra
  const changed = await admin.postMultipart(`/admin/recebimentos/repasses/${o.org.id}`, { ids: `${rowA.id},${rowB.id}`, expected_net: '9000', expected_count: '2', paid_on: today(), receipt });
  assert.match(changed.text, /Os valores mudaram/);
  assert.equal((await db.one('SELECT COUNT(*) n FROM payouts')).n, 0);

  await admin.postMultipart(`/admin/recebimentos/repasses/${o.org.id}`, { ids: `${rowA.id},${rowB.id}`, expected_net: '8500', expected_count: '2', paid_on: today(), note: 'Pix enviado', receipt });
  const py = await db.one('SELECT * FROM payouts WHERE org_id=?', o.org.id);
  assert.equal(py.net_cents, 8500); assert.equal(py.orders_count, 2); assert.equal(py.paid_on, today());
  assert.ok(fs.existsSync(path.join(config.privateDir, py.receipt_key)), 'comprovante em área privada');
  assert.ok(!fs.existsSync(path.join(config.publicUploadDir, py.receipt_key)));
  assert.equal((await order(A.code)).payout_id, py.id); assert.equal((await order(B.code)).payout_id, py.id);
  assert.ok(await db.one("SELECT 1 FROM audit_log WHERE action='admin.payout_marked' AND org_id=?", o.org.id));
  assert.match((await h.lastMailTo(o.email)).subject, /Repasse realizado/);
  // os mesmos pedidos não são repassados duas vezes
  const dup = await admin.postMultipart(`/admin/recebimentos/repasses/${o.org.id}`, { ids: `${rowA.id}`, expected_net: '4500', paid_on: today(), receipt });
  assert.match(dup.text, /já foram repassados/);
  assert.equal((await db.one('SELECT COUNT(*) n FROM payouts')).n, 1);
  // depois do repasse, o pendente volta a zero e o valor aparece como já repassado
  let after = await R.statement({ orgId: o.org.id });
  assert.equal(after.totals.payout_cents, 0);
  assert.equal(after.totals.paid_out, 8500);

  const ext2 = await o.c.get('/organizador/recebimentos/extrato');
  assert.match(ext2.text, /Repassado em/);
  const rc = await o.c.get(`/organizador/recebimentos/repasses/${py.id}/comprovante`);
  assert.equal(rc.status, 200); assert.match(rc.text, /%PDF/);
  const other = await f.organizer();
  assert.equal((await other.c.get(`/organizador/recebimentos/repasses/${py.id}/comprovante`)).status, 404, 'isolamento entre organizações');

  // reembolso depois do repasse: a diferença vira valor a devolver à plataforma (acerto)
  await require('../src/lib/payments').refund(await order(A.code), 1000, null);
  after = await R.statement({ orgId: o.org.id });
  const lineA = after.rows.find((x) => x.code === A.code);
  assert.equal(lineA.state, 'adjust');
  assert.equal(lineA.adjust, 4500 - lineA.net);
  assert.ok(lineA.adjust > 0);
  assert.equal(after.totals.due_to_platform, lineA.adjust);

  // colaborador com Financeiro só de outro evento: não vê as vendas deste evento, nem os repasses da organização
  const ev2 = await f.event(o.c);
  const scoped = await f.athlete();
  await o.c.post('/organizador/equipe', { email: scoped.email, perm_finance: 1, [`ev_${ev2.id}`]: 1 });
  await scoped.c.post('/contexto', { context: `org:${o.org.id}` });
  const sum = await scoped.c.get('/organizador/recebimentos');
  assert.doesNotMatch(sum.text, /85,00|45,00/, 'resumo só com os eventos permitidos');
  const sx = await scoped.c.get('/organizador/recebimentos/extrato');
  assert.equal(sx.status, 200);
  assert.ok(!sx.text.includes(A.code) && !sx.text.includes(B.code));
  assert.doesNotMatch(sx.text, /Repasses recebidos/);
  assert.equal((await scoped.c.get(`/organizador/recebimentos/repasses/${py.id}/comprovante`)).status, 403);
});

test('"Na minha conta" sem conta conectada e organização sem escolha: cobrança real bloqueada, com aviso', async () => {
  // eventos preparados no simulador; depois a plataforma passa a ter Mercado Pago de produção
  const own = await f.organizer(); const evOwn = await f.event(own.c);
  await own.c.post('/organizador/recebimentos/modelo', { modelo: 'organizer', ciente: 1 });
  const none = await f.organizer(); const evNone = await f.event(none.c);
  const plat = await f.organizer(); const evPlat = await f.event(plat.c);
  await plat.c.post('/organizador/recebimentos/modelo', { modelo: 'platform', ciente: 1 });
  const saved = { token: config.mp.accessToken, methods: config.paymentMethods };
  config.mp.accessToken = 'APP_USR-plataforma-producao'; config.paymentMethods = ['mercadopago']; config.recompute();
  try {
    assert.equal(config.mp.mode, 'mp_live');
    for (const [ev, why] of [[evOwn, 'conta não conectada'], [evNone, 'sem escolha']]) {
      const a = await f.athlete(); const { code } = await f.register(a, ev);
      const p = await a.c.get(`/pedido/${code}`);
      assert.match(p.text, /Inscrições pagas indisponíveis no momento/, why);
      assert.doesNotMatch(p.text, /value="mercadopago"/, why);
      assert.equal((await a.c.post(`/pedido/${code}/pagar`, { meio: 'mercadopago' })).status, 503, why);
      assert.match((await a.c.get(`/e/${ev.slug}`)).text, /Inscrições pagas indisponíveis no momento/, why);
    }
    const warn = await own.c.get('/organizador/recebimentos');
    assert.match(warn.text, /ainda não conectou o Mercado Pago nem ativou o Pix do seu banco/);
    assert.match((await none.c.get('/organizador/recebimentos')).text, /Escolha como receber/);
    // quem escolheu a conta da plataforma vende normalmente
    const a = await f.athlete(); const { code } = await f.register(a, evPlat);
    assert.match((await a.c.get(`/pedido/${code}`)).text, /value="mercadopago"/);
    assert.doesNotMatch((await a.c.get(`/e/${evPlat.slug}`)).text, /Inscrições pagas indisponíveis/);
  } finally {
    config.mp.accessToken = saved.token; config.paymentMethods = saved.methods; config.recompute();
  }
});

// Mercado Pago falso: OAuth, preferências e consulta de pagamentos (sem internet)
const mp = { calls: [], payments: {} };
const reply = (status, j) => new Response(JSON.stringify(j), { status, headers: { 'Content-Type': 'application/json' } });
async function fakeMp(url, opts = {}) {
  const u = new URL(url); const body = opts.body ? JSON.parse(opts.body) : null;
  mp.calls.push({ method: opts.method || 'GET', path: u.pathname, auth: opts.headers?.Authorization, body });
  if (u.pathname === '/oauth/token') {
    if (body.client_id !== 'APP-123' || body.client_secret !== 'segredo-app') return reply(401, { message: 'invalid_client' });
    if (body.grant_type === 'authorization_code') return body.code === 'TG-codigo-bom' ? reply(200, { access_token: 'TEST-token-org-1', refresh_token: 'TG-refresh-1', user_id: 777001, expires_in: 15552000, live_mode: false, public_key: 'TEST-pk' }) : reply(400, { message: 'invalid_grant' });
    if (body.grant_type === 'refresh_token') return body.refresh_token === 'TG-refresh-1' ? reply(200, { access_token: 'TEST-token-org-2', refresh_token: 'TG-refresh-2', user_id: 777001, expires_in: 15552000, live_mode: false }) : reply(400, { message: 'invalid_grant' });
  }
  if (u.pathname === '/checkout/preferences') return reply(201, { id: `PREF-${mp.calls.length}`, init_point: 'https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=X', sandbox_init_point: 'https://sandbox.mercadopago.com.br/checkout/v1/redirect?pref_id=X' });
  const m = /^\/v1\/payments\/(\w+)$/.exec(u.pathname);
  if (m) { const p = mp.payments[m[1]]; return p && opts.headers?.Authorization === `Bearer ${p.token}` ? reply(200, p.data) : reply(404, { message: 'not_found' }); }
  return reply(404, { message: 'não simulado' });
}
const sign = (id, rid) => { const ts = String(Date.now()); const v1 = crypto.createHmac('sha256', 'segredo-webhook').update(`id:${id};request-id:${rid};ts:${ts};`).digest('hex'); return `ts=${ts},v1=${v1}`; };
const notify = (id, orgId) => handleNotification({ provider: 'mercadopago', secret: config.mp.webhookSecret, headers: { 'x-request-id': `req-${id}`, 'x-signature': sign(id, `req-${id}`) }, query: { 'data.id': id, type: 'payment', org: String(orgId) }, body: { type: 'payment', action: 'payment.updated', data: { id } } });

test('Mercado Pago do organizador por OAuth: state validado, token criptografado, preferência na conta dele com comissão retida', async () => {
  mpOauth.setFetch(fakeMp);
  await admin.post('/admin/integracoes/mercadopago', { access_token: 'TEST-plataforma', webhook_secret: 'segredo-webhook', client_id: 'APP-123', client_secret: 'segredo-app' });
  assert.ok(mpOauth.ready());
  const intPage = await admin.get('/admin/integracoes?abrir=mercadopago');
  assert.ok(intPage.text.includes(`${config.baseUrl}/organizador/recebimentos/mercadopago/retorno`), 'mostra a URL de redirecionamento');
  assert.ok(!intPage.text.includes('segredo-app'));
  await rules({ mp_fee_mode: 'retain', payout_days: '' });
  try {
    const o = await f.organizer(); const ev = await f.event(o.c);
    await o.c.post('/organizador/recebimentos/modelo', { modelo: 'organizer', ciente: 1 });
    assert.match((await o.c.get('/organizador/recebimentos')).text, /Conectar minha conta Mercado Pago/);
    const start = await o.c.post('/organizador/recebimentos/mercadopago/conectar', {}, { follow: false });
    assert.equal(start.status, 303);
    const auth = new URL(start.location);
    assert.equal(`${auth.origin}${auth.pathname}`, 'https://auth.mercadopago.com/authorization');
    assert.equal(auth.searchParams.get('client_id'), 'APP-123');
    assert.equal(auth.searchParams.get('response_type'), 'code');
    assert.equal(auth.searchParams.get('platform_id'), 'mp');
    assert.equal(auth.searchParams.get('redirect_uri'), `${config.baseUrl}/organizador/recebimentos/mercadopago/retorno`);
    const state = auth.searchParams.get('state');
    assert.ok(state && state.length >= 20);

    // state forjado ou de outra organização: o code nem é trocado
    const n0 = mp.calls.length;
    const bad = await o.c.get('/organizador/recebimentos/mercadopago/retorno?code=TG-codigo-bom&state=forjado');
    assert.match(bad.text, /Autorização inválida ou expirada/);
    const intruder = await f.organizer();
    await intruder.c.get(`/organizador/recebimentos/mercadopago/retorno?code=TG-codigo-bom&state=${encodeURIComponent(state)}`);
    assert.equal(mp.calls.length, n0);
    assert.equal((await orgRow(intruder.org.id)).mp_oauth_status, 'none');
    assert.equal((await orgRow(o.org.id)).mp_oauth_status, 'none');
    assert.ok(await db.one("SELECT 1 FROM audit_log WHERE action='org.mp_oauth_rejected' AND org_id=?", o.org.id));

    const ok = await o.c.get(`/organizador/recebimentos/mercadopago/retorno?code=TG-codigo-bom&state=${encodeURIComponent(state)}`);
    assert.match(ok.text, /Conta Mercado Pago conectada/);
    const tokCall = mp.calls.find((c) => c.path === '/oauth/token' && c.body.grant_type === 'authorization_code');
    assert.equal(tokCall.method, 'POST');
    assert.equal(tokCall.body.code, 'TG-codigo-bom');
    assert.equal(tokCall.body.redirect_uri, mpOauth.redirectUri());
    let row = await orgRow(o.org.id);
    assert.equal(row.mp_oauth_status, 'connected');
    assert.equal(row.mp_user_id, '777001');
    assert.ok(!row.mp_oauth.includes('TEST-token-org-1') && !row.mp_oauth.includes('TG-refresh-1'), 'token criptografado');
    assert.ok(!ok.text.includes('TEST-token-org-1'));
    const log = await db.one("SELECT detail FROM audit_log WHERE action='org.mp_oauth_connected' AND org_id=?", o.org.id);
    assert.ok(log && !log.detail.includes('TEST-token'));
    // o mesmo state não vale duas vezes
    assert.match((await o.c.get(`/organizador/recebimentos/mercadopago/retorno?code=TG-codigo-bom&state=${encodeURIComponent(state)}`)).text, /Autorização inválida ou expirada/);

    // atleta paga: preferência criada com o token do organizador e marketplace_fee = comissão
    const a = await f.athlete(); const { code } = await f.register(a, ev);
    assert.match((await a.c.get(`/pedido/${code}`)).text, /value="mercadopago"/);
    const pay = await a.c.post(`/pedido/${code}/pagar`, { meio: 'mercadopago' }, { follow: false });
    assert.match(pay.location, /^https:\/\/sandbox\.mercadopago/);
    const pref = mp.calls.filter((c) => c.path === '/checkout/preferences').pop();
    assert.equal(pref.auth, 'Bearer TEST-token-org-1');
    assert.equal(pref.body.marketplace_fee, 5);
    assert.ok(pref.body.notification_url.endsWith(`/webhooks/mercadopago?org=${o.org.id}`));
    const ord = await order(code);
    assert.equal(ord.receiver_model, 'organizer'); assert.equal(ord.receiver_account, 'org_mp');

    // notificação assinada: consulta com o token do organizador e confere a conta recebedora
    const base = { status: 'approved', transaction_amount: ord.total_cents / 100, currency_id: 'BRL', payment_type_id: 'pix', date_last_updated: new Date().toISOString(), fee_details: [{ type: 'mercadopago_fee', amount: 0.5, fee_payer: 'collector' }, { type: 'application_fee', amount: 5, fee_payer: 'collector' }] };
    mp.payments['9001'] = { token: 'TEST-token-org-1', data: { ...base, id: 9001, external_reference: code, collector_id: 777001 } };
    assert.equal((await notify('9001', o.org.id)).status, 200);
    assert.equal((await order(code)).status, 'paid');
    const pr = await db.one('SELECT * FROM payments WHERE order_id=?', ord.id);
    assert.equal(pr.account, `org:${o.org.id}`); assert.equal(pr.fee_cents, 50); assert.equal(pr.marketplace_fee_cents, 500);
    // conta conectada com credencial de testes (TEST-): venda marcada como teste, fora dos totais
    assert.equal(pr.live, 0);
    assert.equal((await R.statement({ orgId: o.org.id })).rows.find((x) => x.code === code).state, 'test');
    await db.run('UPDATE payments SET live=1 WHERE id=?', pr.id); // como seria em produção
    const st = await R.statement({ orgId: o.org.id });
    const line = st.rows.find((x) => x.code === code);
    assert.equal(line.holder, 'organizer'); assert.equal(line.retained, 500); assert.equal(line.due_to_platform, 0); assert.equal(line.state, 'retained');
    assert.equal(line.net, 5000 - 50 - 500);

    // pagamento que caiu em outra conta não confirma
    const a2 = await f.athlete(); const r2 = await f.register(a2, ev);
    await a2.c.post(`/pedido/${r2.code}/pagar`, { meio: 'mercadopago' }, { follow: false });
    mp.payments['9002'] = { token: 'TEST-token-org-1', data: { ...base, id: 9002, external_reference: r2.code, collector_id: 999999 } };
    await notify('9002', o.org.id);
    assert.equal((await order(r2.code)).status, 'exception');

    // renovação com refresh_token quando a autorização está perto de vencer
    const tok = integ.unseal(row.mp_oauth); tok.expires_at = new Date(Date.now() + 864e5).toISOString();
    await db.run('UPDATE organizations SET mp_oauth=? WHERE id=?', integ.seal(tok), o.org.id);
    // nas requisições (página do evento, checkout) usa só o token salvo: nenhuma chamada ao Mercado Pago
    const nCalls = mp.calls.length;
    assert.equal((await mpOauth.credentials(await orgRow(o.org.id))).accessToken, 'TEST-token-org-1');
    await a.c.get(`/e/${ev.slug}`);
    assert.equal(mp.calls.length, nCalls, 'nada de renovação dentro de requisição anônima');
    // a renovação é da tarefa periódica
    await mpOauth.refreshDue();
    const c = await mpOauth.credentials(await orgRow(o.org.id));
    assert.equal(c.accessToken, 'TEST-token-org-2');
    const ref = mp.calls.find((x) => x.path === '/oauth/token' && x.body.grant_type === 'refresh_token');
    assert.equal(ref.body.refresh_token, 'TG-refresh-1');
    row = await orgRow(o.org.id);
    const tok2 = integ.unseal(row.mp_oauth);
    assert.equal(tok2.refresh_token, 'TG-refresh-2');
    assert.ok(new Date(tok2.expires_at) > new Date(Date.now() + 100 * 864e5));
    assert.ok(!row.mp_oauth.includes('TEST-token-org-2'));

    // desconectar: inscrições pagas indisponíveis de novo
    await o.c.post('/organizador/recebimentos/mercadopago/desconectar', {});
    assert.equal((await orgRow(o.org.id)).mp_oauth_status, 'none');
    const a3 = await f.athlete(); const r3 = await f.register(a3, ev);
    assert.match((await a3.c.get(`/pedido/${r3.code}`)).text, /Inscrições pagas indisponíveis no momento/);
  } finally {
    await admin.post('/admin/integracoes/mercadopago', { access_token__remover: 1, webhook_secret__remover: 1, client_secret__remover: 1 });
    await rules();
    mpOauth.setFetch(null);
  }
  assert.equal(config.mp.mode, 'simulator');
});

// Banco falso (API Pix padrão BACEN) para o Pix no banco do próprio organizador
const bank = { cobs: {}, calls: [] };
function fakeBank({ method, url, headers, body }) {
  const u = new URL(url);
  const j = body && String(headers['Content-Type'] || '').includes('json') ? JSON.parse(body) : body;
  bank.calls.push({ method, path: u.pathname, headers, body: j });
  const ok = (status, json) => Promise.resolve({ status, json, text: JSON.stringify(json) });
  if (u.pathname.endsWith('/oauth/v2/token')) return headers.Authorization === 'Basic ' + Buffer.from('org-cid:org-secret').toString('base64') ? ok(200, { access_token: 'tok-org', expires_in: 3600 }) : ok(401, { error: 'invalid_client' });
  if (headers.Authorization !== 'Bearer tok-org') return ok(401, { title: 'sem token' });
  let m;
  if ((m = /\/cob\/([A-Za-z0-9]+)$/.exec(u.pathname))) {
    if (method === 'PUT') { bank.cobs[m[1]] = { txid: m[1], status: 'ATIVA', calendario: j.calendario, valor: j.valor, chave: j.chave, pixCopiaECola: `00020101BR.GOV.BCB.PIX${m[1]}6304ABCD`, pix: [] }; return ok(201, bank.cobs[m[1]]); }
    return bank.cobs[m[1]] ? ok(200, bank.cobs[m[1]]) : ok(404, { title: 'não encontrada' });
  }
  if ((m = /\/pix\/([A-Za-z0-9]+)\/devolucao\/([A-Za-z0-9]+)$/.exec(u.pathname))) return ok(201, { id: m[2], rtrId: `D${m[2].slice(0, 8)}`, valor: j.valor, status: 'DEVOLVIDO' });
  return ok(404, { title: 'não simulado' });
}
function payAtBank(txid) {
  const c = bank.cobs[txid]; c.status = 'CONCLUIDA';
  const e2e = `E1234${Date.now()}${Math.floor(Math.random() * 1e6)}`.slice(0, 32);
  c.pix.push({ endToEndId: e2e, txid, valor: c.valor.original, horario: new Date().toISOString() });
  return e2e;
}

test('Pix no banco do organizador: credenciais criptografadas, cobrança de teste, cobrança na chave dele e valor devido informado', async () => {
  pixBank.setTransport(fakeBank);
  const o = await f.organizer(); const ev = await f.event(o.c);
  await o.c.post('/organizador/recebimentos/modelo', { modelo: 'organizer', ciente: 1 });
  // tentativa de apontar o servidor para um endereço interno (SSRF): os campos de endereço são ignorados
  await o.c.postMultipart('/organizador/recebimentos/pix', { bank: 'inter', env: 'sandbox', client_id: 'org-cid', client_secret: 'org-secret', cert_type: 'pem', pix_key: 'pix@org-teste.local', account: '99887766',
    base_url: 'https://10.0.0.5:8443/pix', token_url: 'https://169.254.169.254/latest/token', scopes: 'tudo' });
  let row = await orgRow(o.org.id);
  assert.ok(row.pix_bank && !row.pix_bank.includes('org-secret') && !row.pix_bank.includes('99887766') && !row.pix_bank.includes('pix@org-teste.local'), 'tudo criptografado');
  assert.equal(R.orgPixMode(row), 'disabled', 'falta o certificado');
  const ep = pixBank.endpoints(R.orgPixConfig(row));
  assert.equal(ep.base, pixBank.PRESETS.inter.sandbox.base); assert.equal(ep.token, pixBank.PRESETS.inter.sandbox.token);
  assert.equal(ep.scopes, pixBank.PRESETS.inter.scopes);
  assert.ok(!('base_url' in integ.unseal(row.pix_bank)) && !('token_url' in integ.unseal(row.pix_bank)));
  const form = await o.c.get('/organizador/recebimentos');
  assert.doesNotMatch(form.text, /name="base_url"|name="token_url"|name="scopes"/, 'o organizador não define endereços');
  assert.match(form.text, /Onde conseguir os dados no Banco Inter/);
  const log = await db.one("SELECT detail FROM audit_log WHERE action='org.pix_bank_updated' AND org_id=?", o.org.id);
  assert.ok(!log.detail.includes('99887766') && !log.detail.includes('org-secret'));
  // certificado inválido é recusado pelo formulário
  const badKey = await o.c.postMultipart('/organizador/recebimentos/pix', { bank: 'inter', env: 'sandbox', client_id: 'org-cid', cert_type: 'pem', pix_key: 'pix@org-teste.local', key: { buffer: Buffer.from('não é chave'), type: 'application/octet-stream', name: 'x.key' } });
  assert.match(badKey.text, /Chave privada inválida/);
  // certificado e chave do banco (aqui já cifrados, como o formulário guarda após validar os arquivos)
  const box = integ.unseal(row.pix_bank);
  box.cert = integ.encrypt(Buffer.from('CERT').toString('base64')); box.key = integ.encrypt(Buffer.from('KEY').toString('base64'));
  await db.run('UPDATE organizations SET pix_bank=? WHERE id=?', integ.seal(box), o.org.id);
  assert.equal(R.orgPixMode(await orgRow(o.org.id)), 'unverified');
  const a0 = await f.athlete(); const r0 = await f.register(a0, ev);
  assert.match((await a0.c.get(`/pedido/${r0.code}`)).text, /Inscrições pagas indisponíveis no momento/, 'sem teste confirmado não aparece');

  // cobrança de teste de R$ 0,01 na chave do organizador, confirmada pelo webhook dele
  const t = await o.c.post('/organizador/recebimentos/pix/teste', {});
  const txid = /teste\/([A-Za-z0-9]+)/.exec(t.url)[1];
  assert.equal(bank.cobs[txid].chave, 'pix@org-teste.local');
  assert.equal(bank.cobs[txid].valor.original, '0.01');
  payAtBank(txid);
  const base = await h.start();
  const wrongRoute = await fetch(`${base}/webhooks/pix/o/${o.org.id + 999}/inter/pix`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pix: [{ txid }] }) });
  assert.equal(wrongRoute.status, 404);
  const hook = await fetch(`${base}/webhooks/pix/o/${o.org.id}/inter/pix`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pix: [{ txid, endToEndId: bank.cobs[txid].pix[0].endToEndId, valor: '0.01' }] }) });
  assert.equal(hook.status, 200);
  assert.equal(R.orgPixMode(await orgRow(o.org.id)), 'test');

  // venda: cobrança no banco do organizador; o endereço da plataforma não confirma cobrança dele
  const a = await f.athlete(); const { code } = await f.register(a, ev);
  const page = await a.c.post(`/pedido/${code}/pagar`, { meio: 'pix_bank' });
  assert.match(page.url, new RegExp(`/pedido/${code}/pix$`));
  const ord = await order(code);
  const ch = await db.one('SELECT * FROM pix_charges WHERE order_id=? AND is_test=0', ord.id);
  assert.equal(ch.org_id, o.org.id);
  assert.equal(bank.cobs[ch.txid].chave, 'pix@org-teste.local');
  assert.equal(ord.receiver_account, 'org_pix');
  const e2e = payAtBank(ch.txid);
  assert.deepEqual((await handlePixBank('inter', { pix: [{ txid: ch.txid, endToEndId: e2e }] })).result, ['txid_desconhecido']);
  assert.equal((await order(code)).status, 'pending');
  assert.equal((await handlePixBank('inter', { pix: [{ txid: ch.txid, endToEndId: e2e }] }, { orgId: o.org.id })).status, 200);
  assert.equal((await order(code)).status, 'paid');
  assert.equal((await db.one('SELECT account FROM payments WHERE order_id=?', ord.id)).account, `org:${o.org.id}`);
  // Pix em homologação do banco: venda de teste, sem valor devido
  const pay = await db.one('SELECT * FROM payments WHERE order_id=?', ord.id);
  assert.equal(pay.live, 0);
  assert.equal((await R.statement({ orgId: o.org.id })).rows.find((x) => x.code === code).state, 'test');
  await db.run('UPDATE payments SET live=1 WHERE id=?', pay.id); // como seria com o banco em produção
  // sem retenção automática: o extrato mostra o valor devido à plataforma (10% de R$ 50,00)
  const line = (await R.statement({ orgId: o.org.id })).rows.find((x) => x.code === code);
  assert.equal(line.holder, 'organizer'); assert.equal(line.due_to_platform, 500); assert.equal(line.state, 'due');
  assert.match((await o.c.get('/organizador/recebimentos/extrato')).text, /Devido à plataforma/);
});

test('Pix do organizador: client secret colado com texto em volta é recusado; 401 do banco diz o que conferir; falhas ficam na auditoria', async () => {
  pixBank.setTransport(fakeBank);
  const o = await f.organizer();
  await o.c.post('/organizador/recebimentos/modelo', { modelo: 'organizer', ciente: 1 });
  const form = (over = {}) => ({ bank: 'inter', env: 'sandbox', client_id: 'org-cid', cert_type: 'pem', pix_key: 'pix@org-teste.local', account: '99887766', ...over });
  await o.c.postMultipart('/organizador/recebimentos/pix', form({ client_secret: 'org-secret' }));
  const box = integ.unseal((await orgRow(o.org.id)).pix_bank);
  box.cert = integ.encrypt(Buffer.from('CERT').toString('base64')); box.key = integ.encrypt(Buffer.from('KEY').toString('base64'));
  await db.run('UPDATE organizations SET pix_bank=? WHERE id=?', integ.seal(box), o.org.id);
  const saved = (await orgRow(o.org.id)).pix_bank;

  // secret colado junto com o texto da página do banco: recusado, nada muda e o valor não volta na tela
  const pasted = await o.c.postMultipart('/organizador/recebimentos/pix', form({ client_secret: 'Client Secret: org-secret   Copiar' }));
  assert.match(pasted.text, /Client secret: cole só o código, sem espaços/);
  assert.doesNotMatch(pasted.text, /org-secret/);
  assert.equal((await orgRow(o.org.id)).pix_bank, saved, 'nada foi salvo');
  const pastedId = await o.c.postMultipart('/organizador/recebimentos/pix', form({ client_id: 'org cid' }));
  assert.match(pastedId.text, /Client ID: cole só o código/);
  assert.equal((await orgRow(o.org.id)).pix_bank, saved);
  assert.match((await o.c.get('/organizador/recebimentos')).text, /no Banco Inter tem 36 caracteres/, 'dica no campo');

  // a conexão segue funcionando; o resultado vem marcado para o script levar à seção do Pix
  const ok = await o.c.post('/organizador/recebimentos/pix/token', {});
  assert.match(ok.text, /data-flash>Conexão com o seu banco funcionando/);

  // secret errado (sem espaços): o 401 do banco vem com o que conferir
  await o.c.postMultipart('/organizador/recebimentos/pix', form({ client_secret: 'outro-secret' }));
  const bad = await o.c.post('/organizador/recebimentos/pix/token', {});
  assert.match(bad.text, /respondeu 401/);
  assert.match(bad.text, /confira se o Client ID e o Client secret são os da mesma integração do certificado/);
  // falha ao gerar a cobrança de teste também fica na auditoria
  const charge = await o.c.post('/organizador/recebimentos/pix/teste', {});
  assert.match(charge.text, /Falha ao gerar a cobrança de teste/);
  assert.ok(await db.one(`SELECT 1 FROM audit_log WHERE org_id=? AND action='org.pix_bank_test' AND detail LIKE '%"step":"charge","ok":false%'`, o.org.id));
});
