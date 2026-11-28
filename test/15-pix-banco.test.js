'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const tls = require('node:tls');
const h = require('./helpers');
const f = require('./fixtures');
const { db } = h;
const config = require('../src/config');
const integ = require('../src/lib/integrations');
const payments = require('../src/lib/payments');
const pixBank = require('../src/lib/pixBank');
const { handlePixBank } = require('../src/routes/webhooks');

// Certificado e chave SOMENTE PARA TESTE (autoassinados, CN=teste-pix, sem uso em nenhum banco)
const TEST_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIBfTCCASOgAwIBAgIUESTudkeh9OM7Mj4xZPmECrHHSLMwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJdGVzdGUtcGl4MB4XDTI2MTEyODE3NDYwOVoXDTM2MTEyNTE3
NDYwOVowFDESMBAGA1UEAwwJdGVzdGUtcGl4MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAE9oq7SHYEUbiyEMEwCtFZINGawpDWBGihLywM7MWwYPl1w/UL0MX/97eb
7OZ8VteNcwC7aFrjPz8JDNmgTQZZfaNTMFEwHQYDVR0OBBYEFKoU5J3v6T8z5u9B
N1SZN6ljl3PNMB8GA1UdIwQYMBaAFKoU5J3v6T8z5u9BN1SZN6ljl3PNMA8GA1Ud
EwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIgAVYb/SvZojF1EX6J0KytdB9i
lsD5mVd8fM4EysH+HoUCIQCehLYJ++ZA2Oa3pWhnzUJc5ZnxxMYmxG2zwNL31x5d
1Q==
-----END CERTIFICATE-----
`;
const TEST_KEY_PEM = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgOqEZ8MaarHTiJu8N
IVrs/bzj99sj63WCrNHJGdiyGqihRANCAAT2irtIdgRRuLIQwTAK0Vkg0ZrCkNYE
aKEvLAzsxbBg+XXD9QvQxf/3t5vs5nxW141zALtoWuM/PwkM2aBNBll9
-----END PRIVATE KEY-----
`;

// Banco falso que fala a API Pix padrão BACEN (sem internet, sem mTLS real).
const bank = { cobs: {}, calls: [], tokens: 0 };
function fakeTransport({ method, url, headers, body }) {
  const u = new URL(url);
  const j = body && String(headers['Content-Type'] || '').includes('json') ? JSON.parse(body) : body;
  bank.calls.push({ method, path: u.pathname, headers, body: j });
  const reply = (status, json) => Promise.resolve({ status, json, text: JSON.stringify(json) });
  if (u.pathname.endsWith('/oauth/v2/token')) {
    if (headers.Authorization !== 'Basic ' + Buffer.from('cid:csecret').toString('base64')) return reply(401, { error: 'invalid_client' });
    bank.tokens++;
    return reply(200, { access_token: `tok${bank.tokens}`, expires_in: 3600 });
  }
  if (!/^Bearer tok\d+$/.test(headers.Authorization || '')) return reply(401, { title: 'sem token' });
  let m;
  if ((m = /\/pix\/v2\/cob\/([A-Za-z0-9]+)$/.exec(u.pathname))) {
    const txid = m[1];
    if (method === 'PUT') {
      bank.cobs[txid] = { txid, status: 'ATIVA', calendario: j.calendario, valor: j.valor, chave: j.chave, pixCopiaECola: `00020101021226BR.GOV.BCB.PIX${txid}6304ABCD`, pix: [] };
      return reply(201, bank.cobs[txid]);
    }
    return bank.cobs[txid] ? reply(200, bank.cobs[txid]) : reply(404, { title: 'Cobrança não encontrada' });
  }
  if ((m = /\/pix\/v2\/pix\/([A-Za-z0-9]+)\/devolucao\/([A-Za-z0-9]+)$/.exec(u.pathname))) {
    const cob = Object.values(bank.cobs).find((c) => c.pix.some((p) => p.endToEndId === m[1]));
    const p = cob.pix.find((x) => x.endToEndId === m[1]);
    if (method === 'GET') { const d = (p.devolucoes || []).find((x) => x.id === m[2]); return d ? reply(200, d) : reply(404, { title: 'devolução não encontrada' }); }
    // bank.refundMode: 'DEVOLVIDO' (padrão), 'EM_PROCESSAMENTO' ou 'NAO_REALIZADO' (ex.: saldo insuficiente)
    const status = bank.refundMode || 'DEVOLVIDO';
    const dev = { id: m[2], rtrId: `D${m[2].slice(0, 10)}`, valor: j.valor, status, ...(status === 'NAO_REALIZADO' ? { motivo: 'Saldo insuficiente' } : {}) };
    if (status !== 'NAO_REALIZADO') p.devolucoes = [...(p.devolucoes || []), dev];
    return reply(201, dev);
  }
  if ((m = /\/pix\/v2\/webhook\/(.+)$/.exec(u.pathname)) && method === 'PUT') return reply(204, null);
  return reply(404, { title: 'não simulado' });
}
/** Simula o pagador quitando a cobrança no banco. */
function payAtBank(txid, valor) {
  const c = bank.cobs[txid];
  c.status = 'CONCLUIDA';
  const e2e = `E00416968${Date.now()}${Math.floor(Math.random() * 1e6)}`.slice(0, 32);
  c.pix.push({ endToEndId: e2e, txid, valor: valor ?? c.valor.original, horario: new Date().toISOString() });
  return e2e;
}
const cobGets = (txid) => bank.calls.filter((c) => c.method === 'GET' && c.path.endsWith(`/cob/${txid}`)).length;

const PB = { bank: 'inter', env: 'sandbox', clientId: 'cid', clientSecret: 'csecret', certType: 'pem', cert: Buffer.from('CERT').toString('base64'), key: Buffer.from('KEY').toString('base64'), pixKey: 'pix@iararun.test', account: '12345678', baseUrl: '', tokenUrl: '', scopes: '', pfx: '', pfxPass: '', appKey: '' };
let o, ev, admin;
before(async () => {
  await h.start();
  o = await f.organizer(); ev = await f.event(o.c, { sizes: 'P:50, M:50, G:50' });
  admin = new h.Client(); await h.login(admin, await h.makeAdmin()); await admin.post('/contexto', { context: 'admin' });
});
after(async () => { pixBank.setTransport(null); await h.stop(); });
async function newOrder() { const a = await f.athlete(); const r = await f.register(a, ev); return { a, order: r.order }; }
const order = async (code) => await db.one('SELECT * FROM orders WHERE code=?', code);
/** Simula a passagem do tempo desde a última consulta ao banco (as consultas têm intervalo mínimo). */
const aged = async (txid, sec = 60) => await db.run('UPDATE pix_charges SET last_checked_at=? WHERE txid=?', new Date(Date.now() - sec * 1000).toISOString(), txid);

test('certificado inválido é recusado ao salvar e nada é gravado', async () => {
  const r = await admin.postMultipart('/admin/integracoes/pix_bank', { bank: 'inter', env: 'sandbox', client_id: 'x', cert_type: 'pem', pix_key: 'k',
    key: { buffer: Buffer.from('isto não é uma chave'), type: 'application/octet-stream', name: 'chave.key' } });
  assert.match(r.text, /Chave privada inválida/);
  assert.ok(!await db.one("SELECT 1 FROM settings WHERE \"key\"='integration:pix_bank'"));
});

test('certificado e chave em DER viram PEM (o TLS do Node só aceita PEM); par trocado é recusado', async () => {
  const fields = integ.byId.pix_bank.fields;
  const certDer = new crypto.X509Certificate(TEST_CERT_PEM).raw;
  const keyDer = crypto.createPrivateKey(TEST_KEY_PEM).export({ format: 'der', type: 'pkcs8' });
  assert.throws(() => tls.createSecureContext({ cert: certDer, key: keyDer }), 'em DER o TLS recusa');
  const box = integ.mergeFields(fields, { cert_type: 'pem' }, { cert: { buffer: certDer }, key: { buffer: keyDer } }, {});
  const cert = Buffer.from(integ.decrypt(box.cert), 'base64').toString(); const key = Buffer.from(integ.decrypt(box.key), 'base64').toString();
  assert.match(cert, /-----BEGIN CERTIFICATE-----/);
  assert.match(key, /-----BEGIN PRIVATE KEY-----/);
  assert.doesNotThrow(() => tls.createSecureContext({ cert, key }), 'o que foi guardado abre no TLS');
  // PEM com a cadeia é guardado como veio
  const chain = TEST_CERT_PEM + TEST_CERT_PEM;
  assert.equal(Buffer.from(integ.decrypt(integ.mergeFields(fields, {}, { cert: { buffer: Buffer.from(chain) } }, {}).cert), 'base64').toString(), chain);
  const otherKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' });
  assert.throws(() => integ.mergeFields(fields, {}, { cert: { buffer: Buffer.from(TEST_CERT_PEM) }, key: { buffer: Buffer.from(otherKey) } }, {}), /não são do mesmo par/);
});

test('Pix configurado, mas não testado, não aparece ao atleta e a integração avisa', async () => {
  Object.assign(config.pixBank, PB); config.pixBankVerified = null; config.recompute();
  pixBank.setTransport(fakeTransport);
  assert.equal(config.pixBank.mode, 'unverified');
  assert.ok(!payments.availableMethods().some((m) => m.key === 'pix_bank'));
  const { a, order: ord } = await newOrder();
  assert.doesNotMatch((await a.c.get(`/pedido/${ord.code}`)).text, /value="pix_bank"/);
  assert.equal((await a.c.post(`/pedido/${ord.code}/pagar`, { meio: 'pix_bank' })).status, 503);
  const page = await admin.get('/admin/integracoes');
  assert.match(page.text, /Configurado, não testado/);
  assert.match(page.text, /Pix \(configurado, aguardando a cobrança de teste\)/);
  assert.match(page.text, /marcado, mas não aparece para o atleta/);
});

test('token: client_credentials com escopos e conta corrente nas chamadas', async () => {
  const tok = await pixBank.token(config.pixBank, { force: true });
  assert.match(tok, /^tok\d+$/);
  const t = bank.calls.filter((c) => c.path.endsWith('/oauth/v2/token')).pop();
  const form = new URLSearchParams(t.body);
  assert.equal(form.get('grant_type'), 'client_credentials');
  assert.match(form.get('scope'), /cob\.write/);
  assert.equal((await admin.post('/admin/integracoes/pix_bank/webhook', {})).status, 200);
  const wh = bank.calls.find((c) => c.method === 'PUT' && c.path.includes('/webhook/'));
  assert.equal(wh.body.webhookUrl, `${config.baseUrl}/webhooks/pix/inter`);
  assert.equal(wh.headers['x-conta-corrente'], '12345678');
});

test('cobrança de teste de R$ 0,01: só vira "Funcionando" depois de confirmada pelo banco', async () => {
  const r = await admin.post('/admin/integracoes/pix_bank/teste', {});
  const txid = /teste\/([A-Za-z0-9]+)/.exec(r.url)[1];
  assert.match(r.text, /data:image\/png;base64/);
  assert.equal(bank.cobs[txid].valor.original, '0.01');
  await admin.post(`/admin/integracoes/pix_bank/teste/${txid}/verificar`, {});
  assert.equal(config.pixBank.mode, 'unverified', 'sem pagamento no banco continua não testado');
  assert.match((await admin.get(`/admin/integracoes/pix_bank/teste/${txid}`)).text, /Aguardando pagamento/);
  // Webhook do banco (com /pix anexado) para a cobrança de teste: confirma após consultar
  payAtBank(txid);
  await aged(txid); // a verificação acima acabou de consultar o banco
  const res = await fetch(`${await h.start()}/webhooks/pix/inter/pix`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pix: [{ txid, endToEndId: bank.cobs[txid].pix[0].endToEndId, valor: '0.01' }] }) });
  assert.equal(res.status, 200);
  assert.equal(config.pixBank.mode, 'test');
  assert.ok(bank.calls.some((c) => c.path.includes('/devolucao/')), 'devolve o centavo do teste');
  assert.match((await admin.get('/admin/integracoes')).text, /Funcionando \(homologação\)/);
  assert.ok(payments.availableMethods().some((m) => m.key === 'pix_bank'));
});

test('checkout Pix: cria a cobrança, webhook só confirma após consulta, idempotente', async () => {
  const { a, order: ord } = await newOrder();
  assert.match((await a.c.get(`/pedido/${ord.code}`)).text, /value="pix_bank"/);
  const page = await a.c.post(`/pedido/${ord.code}/pagar`, { meio: 'pix_bank' });
  assert.match(page.url, new RegExp(`/pedido/${ord.code}/pix$`));
  assert.match(page.text, /Pix copia e cola/);
  assert.match(page.text, /data-countdown=/);
  const ch = await db.one('SELECT * FROM pix_charges WHERE order_id=?', ord.id);
  const cob = bank.cobs[ch.txid];
  assert.equal(cob.valor.original, (ord.total_cents / 100).toFixed(2));
  assert.equal(cob.chave, PB.pixKey);
  assert.ok(cob.calendario.expiracao > 60);
  assert.match(page.text, new RegExp(cob.pixCopiaECola));

  // Notificação forjada (banco ainda diz ATIVA): consulta e NÃO confirma
  const before = cobGets(ch.txid);
  await handlePixBank('inter', { pix: [{ txid: ch.txid, endToEndId: 'E123FORJADO', valor: cob.valor.original }] });
  assert.ok(cobGets(ch.txid) > before, 'consultou o banco');
  assert.equal((await order(ord.code)).status, 'pending');
  assert.equal(JSON.parse((await a.c.get(`/pedido/${ord.code}/pix/status`)).text).done, false);

  // Rajada de notificações forjadas (txid conhecido, endToEndId aleatório): no máximo uma consulta por intervalo
  const n0 = cobGets(ch.txid); const ev0 = (await db.one('SELECT COUNT(*) n FROM webhook_events')).n;
  const burst = { pix: Array.from({ length: 60 }, (_, i) => ({ txid: ch.txid, endToEndId: `E${i}${crypto.randomBytes(8).toString('hex')}` })) };
  for (let i = 0; i < 5; i++) await handlePixBank('inter', burst);
  assert.equal(cobGets(ch.txid), n0, 'nenhuma consulta extra ao banco');
  assert.equal((await db.one('SELECT COUNT(*) n FROM webhook_events')).n, ev0, 'nada gravado a cada chamada');

  const e2e = payAtBank(ch.txid);
  await aged(ch.txid); // passou o intervalo mínimo
  const hook = { pix: [{ txid: ch.txid, endToEndId: e2e, valor: cob.valor.original }] };
  assert.equal((await handlePixBank('inter', hook)).status, 200);
  assert.equal((await order(ord.code)).status, 'paid');
  const n1 = cobGets(ch.txid);
  const again = await handlePixBank('inter', hook);
  assert.deepEqual(again.result, ['aguardando'], 'cobrança paga: no máximo uma consulta por hora');
  assert.equal(cobGets(ch.txid), n1);
  assert.equal((await db.all('SELECT * FROM payments WHERE order_id=?', ord.id)).length, 1);
  const pay = await db.one('SELECT method, live FROM payments WHERE order_id=?', ord.id);
  assert.equal(pay.method, 'pix');
  assert.equal(pay.live, 0, 'homologação do banco não é dinheiro real');
  assert.equal(JSON.parse((await a.c.get(`/pedido/${ord.code}/pix/status`)).text).status, 'paid');

  // Reembolso por devolução Pix
  await payments.refund(await order(ord.code), ord.total_cents, null);
  assert.equal((await order(ord.code)).status, 'refunded');
  assert.ok(bank.calls.some((c) => c.method === 'PUT' && c.path.includes(`/pix/${e2e}/devolucao/`)));
  assert.equal((await db.one('SELECT status FROM pix_refunds WHERE order_id=?', ord.id)).status, 'done');
});

test('devolução Pix: "não realizada" não reembolsa nada; "em processamento" só conta quando o banco confirmar', async () => {
  const paid = async () => {
    const { a, order: ord } = await newOrder();
    await a.c.post(`/pedido/${ord.code}/pagar`, { meio: 'pix_bank' });
    const ch = await db.one('SELECT * FROM pix_charges WHERE order_id=?', ord.id);
    payAtBank(ch.txid);
    await handlePixBank('inter', { pix: [{ txid: ch.txid }] });
    assert.equal((await order(ord.code)).status, 'paid');
    return ord;
  };
  try {
    // Banco recusa (ex.: saldo insuficiente): erro claro, pedido continua pago, nada registrado como devolvido
    const A = await paid();
    bank.refundMode = 'NAO_REALIZADO';
    await assert.rejects(payments.refund(await order(A.code), A.total_cents, null), /não realizou a devolução Pix \(Saldo insuficiente\)/);
    assert.equal((await order(A.code)).status, 'paid');
    assert.equal((await db.one('SELECT refunded_cents FROM payments WHERE order_id=?', A.id)).refunded_cents, 0);

    // Em processamento: fica pendente; a consulta periódica confirma depois
    const B = await paid();
    bank.refundMode = 'EM_PROCESSAMENTO';
    const r = await payments.refund(await order(B.code), B.total_cents, null);
    assert.equal(r.pending, true);
    assert.equal((await order(B.code)).status, 'paid', 'ainda não reembolsado');
    assert.equal((await db.one('SELECT refunded_cents FROM payments WHERE order_id=?', B.id)).refunded_cents, 0);
    await assert.rejects(payments.refund(await order(B.code), B.total_cents, null), /em processamento/, 'não pede a mesma devolução duas vezes');
    await payments.pollPixRefunds();
    assert.equal((await order(B.code)).status, 'paid', 'banco ainda processando');
    const rf = await db.one('SELECT * FROM pix_refunds WHERE order_id=?', B.id);
    const dev = Object.values(bank.cobs).flatMap((c) => c.pix).flatMap((p) => p.devolucoes || []).find((d) => d.id === rf.refund_id);
    dev.status = 'DEVOLVIDO';
    await db.run('UPDATE pix_refunds SET last_checked_at=NULL WHERE id=?', rf.id);
    await payments.pollPixRefunds();
    assert.equal((await order(B.code)).status, 'refunded');
    assert.equal((await db.one('SELECT refunded_cents FROM payments WHERE order_id=?', B.id)).refunded_cents, B.total_cents);
    assert.equal((await db.one('SELECT status FROM pix_refunds WHERE id=?', rf.id)).status, 'done');

    // Em processamento que o banco depois recusa: exceção de pagamento e aviso ao organizador
    const C = await paid();
    bank.refundMode = 'EM_PROCESSAMENTO';
    await payments.refund(await order(C.code), C.total_cents, null);
    const rc = await db.one('SELECT * FROM pix_refunds WHERE order_id=?', C.id);
    Object.values(bank.cobs).flatMap((c) => c.pix).flatMap((p) => p.devolucoes || []).find((d) => d.id === rc.refund_id).status = 'NAO_REALIZADO';
    await payments.pollPixRefunds();
    assert.equal((await order(C.code)).status, 'paid');
    assert.match((await db.one('SELECT reason FROM payment_exceptions WHERE order_id=? ORDER BY id DESC', C.id)).reason, /não realizada pelo banco/);
    assert.match((await h.lastMailTo(o.email)).subject, /Devolução Pix não realizada/);
  } finally { bank.refundMode = null; }
});

test('Pix pago no último segundo: confirmado mesmo com o pedido já expirado; sem tempo, não cria cobrança', async () => {
  const { a, order: ord } = await newOrder();
  await a.c.post(`/pedido/${ord.code}/pagar`, { meio: 'pix_bank' });
  const ch = await db.one('SELECT * FROM pix_charges WHERE order_id=?', ord.id);
  // a reserva venceu e a vaga foi liberada; o atleta pagou no último segundo e o webhook não chegou
  const past = new Date(Date.now() - 5000).toISOString();
  await db.run('UPDATE orders SET expires_at=? WHERE id=?', past, ord.id);
  await db.run('UPDATE pix_charges SET expires_at=? WHERE id=?', past, ch.id);
  await require('../src/lib/events').expireStale();
  assert.equal((await order(ord.code)).status, 'expired');
  payAtBank(ch.txid);
  await payments.pollPixCharges({ minAgeSec: 0, lateAgeSec: 0 });
  assert.equal((await order(ord.code)).status, 'paid', 'confirmado (havia vaga)');

  // A página do atleta também consulta logo depois do vencimento
  const B = await newOrder();
  await B.a.c.post(`/pedido/${B.order.code}/pagar`, { meio: 'pix_bank' });
  const chB = await db.one('SELECT * FROM pix_charges WHERE order_id=?', B.order.id);
  await db.run('UPDATE orders SET expires_at=? WHERE id=?', past, B.order.id);
  await db.run('UPDATE pix_charges SET expires_at=?, last_checked_at=NULL WHERE id=?', past, chB.id);
  await require('../src/lib/events').expireStale();
  payAtBank(chB.txid);
  assert.equal(JSON.parse((await B.a.c.get(`/pedido/${B.order.code}/pix/status`)).text).status, 'paid');

  // Faltando menos de 1 minuto para a reserva vencer, o Pix não é criado (o banco exige 60 s no mínimo)
  const C = await newOrder();
  await db.run('UPDATE orders SET expires_at=? WHERE id=?', new Date(Date.now() + 30000).toISOString(), C.order.id);
  const r = await C.a.c.post(`/pedido/${C.order.code}/pagar`, { meio: 'pix_bank' });
  assert.match(r.text, /menos de 1 minuto/);
  assert.ok(!await db.one('SELECT 1 FROM pix_charges WHERE order_id=?', C.order.id));
});

test('valor divergente não confirma; txid desconhecido nem é consultado', async () => {
  const { a, order: ord } = await newOrder();
  await a.c.post(`/pedido/${ord.code}/pagar`, { meio: 'pix_bank' });
  const ch = await db.one('SELECT * FROM pix_charges WHERE order_id=?', ord.id);
  const e2e = payAtBank(ch.txid, '0.50');
  await handlePixBank('inter', { pix: [{ txid: ch.txid, endToEndId: e2e, valor: '0.50' }] });
  const o2 = await order(ord.code);
  assert.notEqual(o2.status, 'paid');
  assert.equal(o2.status, 'exception');

  const n = bank.calls.length;
  const out = await handlePixBank('inter', { pix: [{ txid: 'X'.repeat(30), endToEndId: 'E1', valor: '10.00' }] });
  assert.deepEqual(out.result, ['txid_desconhecido']);
  assert.equal(bank.calls.length, n);
});

test('consulta periódica confirma sem webhook', async () => {
  const { a, order: ord } = await newOrder();
  await a.c.post(`/pedido/${ord.code}/pagar`, { meio: 'pix_bank' });
  const ch = await db.one('SELECT * FROM pix_charges WHERE order_id=?', ord.id);
  payAtBank(ch.txid);
  await payments.pollPixCharges({ minAgeSec: 0 });
  assert.equal((await order(ord.code)).status, 'paid');
});

test('trocar a configuração exige novo teste; cobranças antigas não são lidas na configuração nova; banco desconhecido no webhook é 404', async () => {
  // um pedido pago e uma cobrança em aberto, criados com a configuração atual
  const { a, order: ord } = await newOrder();
  await a.c.post(`/pedido/${ord.code}/pagar`, { meio: 'pix_bank' });
  const open = await db.one('SELECT * FROM pix_charges WHERE order_id=?', ord.id);
  const paidOrder = await db.one("SELECT o.* FROM orders o JOIN payments p ON p.order_id=o.id WHERE p.provider='pix_bank' AND o.status='paid' ORDER BY o.id DESC LIMIT 1");
  config.pixBank.pixKey = 'outra-chave'; config.recompute();
  assert.equal(config.pixBank.mode, 'unverified');
  assert.ok(!payments.availableMethods().some((m) => m.key === 'pix_bank'));
  // reembolso de cobrança da configuração antiga: mensagem clara (não um 404 de outro banco)
  await assert.rejects(payments.refund(paidOrder, paidOrder.total_cents, null), /criada com outra configuração do banco/);
  // a consulta periódica não tenta ler a cobrança antiga na configuração nova
  const n = cobGets(open.txid);
  await payments.pollPixCharges({ minAgeSec: 0 });
  assert.equal(cobGets(open.txid), n);
  const res = await fetch(`${await h.start()}/webhooks/pix/sicoob/pix`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"pix":[]}' });
  assert.equal(res.status, 404);
});
