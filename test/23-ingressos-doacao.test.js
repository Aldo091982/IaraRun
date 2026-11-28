'use strict';
/**
 * Inscrição por doação de alimento e "Meus ingressos" (ingresso de cada participante, uso sem internet).
 * Sem internet: o service worker roda numa simulação (caches e rede falsos) para conferir as regras do cache.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const h = require('./helpers');
const f = require('./fixtures');
const { db } = h;

let base, o, donationEv, paidEv;
const ITEM = '1 kg de alimento não perecível';
before(async () => {
  base = await h.start();
  o = await f.organizer();
  // comissão da plataforma configurada: a doação continua sem comissão
  await db.run('UPDATE organizations SET platform_fee_percent=10 WHERE id=?', o.org.id);
  paidEv = await f.event(o.c);
});
after(h.stop);

const headersOf = async (c, url) => { const r = await fetch(base + url, { headers: { cookie: c.cookie() }, redirect: 'manual' }); await r.text(); return r.headers; };

test('lote de doação: item obrigatório, preço sempre 0 no servidor e evento publica sem recebimento', async () => {
  const ev = await f.event(o.c, { publish: false });
  for (const l of await db.all('SELECT id FROM lots WHERE event_id=?', ev.id)) await o.c.post(`/organizador/eventos/${ev.id}/itens/lot/${l.id}/remover`, {});
  const noItem = await o.c.post(`/organizador/eventos/${ev.id}/itens/lot`, { name: 'Lote solidário', kind: 'donation', price: '50,00', sort: 1, donation_item: '' });
  assert.match(noItem.text, /informe o item a doar/);
  const paidZero = await o.c.post(`/organizador/eventos/${ev.id}/itens/lot`, { name: 'Lote pago', kind: 'paid', price: '0', sort: 1 });
  assert.match(paidZero.text, /Lote pago: informe o preço/);
  assert.equal((await db.one('SELECT COUNT(*) n FROM lots WHERE event_id=?', ev.id)).n, 0);
  // o formulário manda preço, mas doação é sempre 0
  await o.c.post(`/organizador/eventos/${ev.id}/itens/lot`, { name: 'Lote solidário', kind: 'donation', price: '50,00', sort: 1, donation_item: `  ${ITEM}  ` });
  const lot = await db.one('SELECT * FROM lots WHERE event_id=?', ev.id);
  assert.equal(lot.kind, 'donation'); assert.equal(lot.price_cents, 0); assert.equal(lot.donation_item, ITEM);
  // nem por fora do formulário: o banco recusa doação com preço
  await assert.rejects(db.run('UPDATE lots SET price_cents=500 WHERE id=?', lot.id));
  await assert.rejects(db.run("UPDATE lots SET donation_item='' WHERE id=?", lot.id));
  const step4 = await o.c.get(`/organizador/eventos/${ev.id}/editar?etapa=4`);
  assert.match(step4.text, /Doação de alimento/);
  assert.ok(step4.text.includes(`Doação: ${ITEM}`));
  assert.match(step4.text, /data-lot-kind/);
  // gratuita com preço informado: o preço é ignorado
  const ev2 = await f.event(o.c, { publish: false });
  await o.c.post(`/organizador/eventos/${ev2.id}/itens/lot`, { name: 'Lote livre', kind: 'free', price: '30,00', sort: 9 });
  assert.equal((await db.one("SELECT price_cents FROM lots WHERE event_id=? AND name='Lote livre'", ev2.id)).price_cents, 0);
  const pub = await o.c.post(`/organizador/eventos/${ev.id}/publicar`, {});
  assert.equal((await db.one('SELECT status FROM events WHERE id=?', ev.id)).status, 'published', pub.text.slice(0, 400));
  assert.equal(await require('../src/lib/events').isPaidEvent(ev.id), false); // não exige recebimento configurado
  donationEv = await db.one('SELECT * FROM events WHERE id=?', ev.id);
});

test('página pública e cartões mostram a doação; o checkout exige o compromisso de levar o item', async () => {
  const page = await new h.Client().get(`/e/${donationEv.slug}`);
  assert.ok(page.text.includes(`Doação: ${ITEM}`));
  assert.match(page.text, /Inscrição por doação de alimento/);
  const search = await new h.Client().get(`/eventos?q=${encodeURIComponent(donationEv.name)}`);
  assert.match(search.text, /donation-tag[^>]*>[^<]*<span[^>]*>[^<]*<\/span> Inscrição por doação de alimento/);
  const home = await new h.Client().get('/');
  assert.match(home.text, /Inscrição por doação de alimento<\/p>/);
  const paidSearch = await new h.Client().get(`/eventos?q=${encodeURIComponent(paidEv.name)}`);
  assert.ok(paidSearch.text.includes(paidEv.name));
  assert.doesNotMatch(paidSearch.text, /Inscrição por doação de alimento<\/p>/);

  const a = await f.athlete();
  const form = await a.c.get(`/e/${donationEv.slug}/inscricao`);
  assert.match(form.text, /Vou levar a doação na retirada do kit/);
  assert.ok(form.text.includes(`doação de ${ITEM}`));
  const noAck = await f.register(a, donationEv);
  assert.equal(noAck.code, undefined);
  assert.match(noAck.r.text, /Marque &quot;Vou levar a doação na retirada do kit&quot;/);
  assert.equal((await db.one('SELECT COUNT(*) n FROM registrations WHERE event_id=?', donationEv.id)).n, 0);
  const ok = await f.register(a, donationEv, {}, { donation_ack: 1 });
  assert.ok(ok.code, ok.r.text.slice(0, 500));
  const order = await db.one('SELECT * FROM orders WHERE code=?', ok.code);
  assert.equal(order.status, 'free'); assert.equal(order.total_cents, 0);
  assert.equal(order.platform_fee_cents, 0); assert.equal(order.fee_cents, 0); // sem comissão nem taxa
  const reg = await db.one('SELECT * FROM registrations WHERE order_id=?', order.id);
  assert.equal(reg.donation_item, ITEM); assert.equal(reg.price_cents, 0); assert.equal(reg.status, 'confirmed');
  // o lote muda depois: a inscrição guarda o item combinado
  await db.run("UPDATE lots SET donation_item='2 kg de arroz' WHERE event_id=?", donationEv.id);
  const receipt = await a.c.get(`/pedido/${ok.code}`);
  assert.ok(receipt.text.includes(`Doação: ${ITEM}`));
  assert.match(receipt.text, /Confirmado \(doação de alimento\)/);
  assert.ok(receipt.text.includes(`/minha-conta/ingressos/${reg.id}`));
  const mail = await db.one("SELECT * FROM outbox WHERE to_email=? AND subject LIKE 'Inscrição confirmada%' ORDER BY id DESC", a.email);
  assert.ok(mail.body.includes(ITEM)); assert.match(mail.body, /doação de alimento/); assert.match(mail.body, /\/minha-conta\/ingressos/);
  const ticket = await a.c.get(`/minha-conta/ingressos/${reg.id}`);
  assert.ok(ticket.text.includes(ITEM)); assert.ok(!ticket.text.includes('2 kg de arroz'));
  // organizador: lista, exportação e conferência na retirada
  const list = await o.c.get(`/organizador/eventos/${donationEv.id}/inscritos`);
  assert.ok(list.text.includes(ITEM));
  const csv = await o.c.get(`/organizador/eventos/${donationEv.id}/inscritos.csv`);
  assert.match(csv.text, /Doação \(item\)/); assert.ok(csv.text.includes(ITEM));
  const op = await o.c.get(`/organizador/eventos/${donationEv.id}/checkin?q=${reg.bib}`);
  assert.ok(op.text.includes(`receber ${ITEM}`));
  await db.run("UPDATE lots SET donation_item=? WHERE event_id=?", ITEM, donationEv.id);
});

test('Meus ingressos: lista e página do ingresso com QR Code, dados e situação do kit', async () => {
  const a = await f.athlete();
  const { code } = await f.register(a, paidEv);
  await f.pay(a, code);
  const reg = await db.one('SELECT g.* FROM registrations g JOIN orders o ON o.id=g.order_id WHERE o.code=?', code);
  assert.equal(reg.status, 'confirmed');
  const dash = await a.c.get('/minha-conta');
  assert.ok(dash.text.includes(`href="/minha-conta/ingressos/${reg.id}">Ver ingresso`));
  assert.match(dash.text, /href="\/minha-conta\/ingressos"[^>]*>Meus ingressos/);
  const list = await a.c.get('/minha-conta/ingressos');
  assert.equal(list.status, 200);
  assert.match(list.text, /Próximos/);
  assert.ok(list.text.includes(`/minha-conta/ingressos/${reg.id}`));
  assert.match(list.text, /data-ticket-cache="\[&quot;\/minha-conta\/ingressos\/\d+&quot;\]"/);
  const t = await a.c.get(`/minha-conta/ingressos/${reg.id}`);
  assert.equal(t.status, 200);
  assert.match(t.text, /class="ticket-qr"[^>]*>\s*<svg/);
  assert.ok(t.text.includes(reg.name));
  assert.match(t.text, /\*\*\*\.\d{3}\.\*\*\*-\*\*/); assert.ok(!t.text.includes(a.cpf)); // CPF mascarado
  assert.ok(t.text.includes(`<dd class="ticket-bib">${reg.bib}</dd>`));
  assert.match(t.text, /5 km/); assert.match(t.text, /Kit Atleta · camiseta M/);
  assert.ok(t.text.includes(code)); assert.match(t.text, /Kit ainda não retirado/);
  assert.match(t.text, /Retirada na loja parceira/); assert.match(t.text, /Balcão 1/);
  assert.match(t.text, /Salvar imagem do ingresso/); assert.match(t.text, /Imprimir \/ salvar PDF/);
  assert.match(t.text, /data-offline-note="1" hidden/);
  assert.match(t.text, /\/static\/js\/ingressos\.js\?v=/);
  assert.match(t.text, /horário de Brasília/);
  const png = await fetch(`${base}/minha-conta/ingressos/${reg.id}/qr.png`, { headers: { cookie: a.c.cookie() } });
  assert.equal(png.status, 200); assert.equal(png.headers.get('content-type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await png.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  // retirada registrada pela equipe aparece no ingresso
  await o.c.post(`/organizador/eventos/${paidEv.id}/checkin/${reg.id}/kit`, { ponto: '' });
  assert.match((await a.c.get(`/minha-conta/ingressos/${reg.id}`)).text, /Kit retirado em \d{2}\/\d{2} às \d{2}:\d{2}/);
  // inscrição cancelada: o ingresso deixa de valer (e a cópia salva é substituída por este aviso)
  await db.run("UPDATE registrations SET status='cancelled' WHERE id=?", reg.id);
  const gone = await a.c.get(`/minha-conta/ingressos/${reg.id}`);
  assert.match(gone.text, /Ingresso indisponível/); assert.doesNotMatch(gone.text, /class="ticket-qr"/);
  assert.ok(!(await a.c.get('/minha-conta/ingressos')).text.includes(`/minha-conta/ingressos/${reg.id}"`));
  await db.run("UPDATE registrations SET status='confirmed' WHERE id=?", reg.id);
});

test('ingresso de outra conta: 404 (inclusive para a equipe do evento e para o QR em PNG)', async () => {
  const a = await f.athlete(); const b = await f.athlete();
  const { code } = await f.register(a, paidEv);
  await f.pay(a, code);
  const reg = await db.one('SELECT g.id FROM registrations g JOIN orders o ON o.id=g.order_id WHERE o.code=?', code);
  assert.equal((await b.c.get(`/minha-conta/ingressos/${reg.id}`)).status, 404);
  assert.equal((await b.c.get(`/minha-conta/ingressos/${reg.id}/qr.png`)).status, 404);
  assert.equal((await b.c.post(`/minha-conta/ingressos/${reg.id}/enviar`, {})).status, 404);
  assert.ok(!(await b.c.get('/minha-conta/ingressos')).text.includes(`/minha-conta/ingressos/${reg.id}"`));
  assert.equal((await o.c.get(`/minha-conta/ingressos/${reg.id}`)).status, 404); // a equipe usa as telas do organizador
  assert.equal((await b.c.get('/minha-conta/ingressos/abc')).status, 404);
  const anon = await new h.Client().get(`/minha-conta/ingressos/${reg.id}`, { follow: false });
  assert.equal(anon.status, 303); assert.match(anon.location, /^\/entrar/);
});

test('comprador vê os ingressos de quem inscreveu e envia ao participante, com limite por dia', async () => {
  const buyer = await f.athlete();
  const colegaEmail = `colega${Date.now()}@teste.local`;
  const r = await buyer.c.post(`/e/${paidEv.slug}/inscricao?n=2`, { p: { 0: await f.participant(paidEv, buyer), 1: await f.participant(paidEv, buyer, { name: 'Colega de Corrida', cpf: h.cpfFrom('321654987'), email: colegaEmail }) }, accept: 1 });
  const code = /pedido\/(P\w+)/.exec(r.url)[1];
  await f.pay(buyer, code);
  const regs = await db.all('SELECT g.* FROM registrations g JOIN orders o ON o.id=g.order_id WHERE o.code=? ORDER BY g.id', code);
  assert.equal(regs.length, 2);
  const [own, other] = regs;
  const list = await buyer.c.get('/minha-conta/ingressos');
  for (const g of regs) assert.ok(list.text.includes(`/minha-conta/ingressos/${g.id}"`));
  assert.match(list.text, /Inscrito por você/);
  const page = await buyer.c.get(`/minha-conta/ingressos/${other.id}`);
  assert.equal(page.status, 200); assert.match(page.text, /Colega de Corrida/);
  assert.match(page.text, /Enviar ingresso ao participante/);
  assert.doesNotMatch((await buyer.c.get(`/minha-conta/ingressos/${own.id}`)).text, /Enviar ingresso ao participante/); // o próprio
  // o participante com conta e e-mail confirmado (o mesmo informado na inscrição) vê só o próprio ingresso
  const colega = new h.Client();
  await h.signup(colega, { name: 'Colega de Corrida', email: colegaEmail });
  assert.equal((await colega.get(`/minha-conta/ingressos/${other.id}`)).status, 404); // e-mail ainda não confirmado
  await h.verifyEmail(colega, colegaEmail);
  assert.equal((await colega.get(`/minha-conta/ingressos/${other.id}`)).status, 200);
  assert.equal((await colega.get(`/minha-conta/ingressos/${own.id}`)).status, 404);
  assert.doesNotMatch((await colega.get(`/minha-conta/ingressos/${other.id}`)).text, /Enviar ingresso ao participante/);
  assert.equal((await colega.post(`/minha-conta/ingressos/${other.id}/enviar`, {})).status, 403);
  // envio com limite de 3 por ingresso a cada 24 horas
  const sent = () => db.one("SELECT COUNT(*) n FROM outbox WHERE to_email=? AND subject LIKE 'Seu ingresso%'", colegaEmail).then((x) => x.n);
  for (let i = 0; i < 3; i++) { const s = await buyer.c.post(`/minha-conta/ingressos/${other.id}/enviar`, {}); assert.equal(s.status, 200, s.text.slice(0, 300)); }
  assert.equal(await sent(), 3);
  const fourth = await buyer.c.post(`/minha-conta/ingressos/${other.id}/enviar`, {});
  assert.equal(fourth.status, 429); assert.match(fourth.text, /3 vezes nas últimas 24 horas/);
  assert.equal(await sent(), 3);
  const mail = await db.one("SELECT * FROM outbox WHERE to_email=? AND subject LIKE 'Seu ingresso%' ORDER BY id DESC", colegaEmail);
  assert.ok(mail.body.includes(`/minha-conta/ingressos/${other.id}`)); assert.match(mail.body, /Colega de Corrida/);
  assert.ok(!mail.body.includes(other.cpf)); // sem CPF no e-mail
  assert.equal((await db.one("SELECT COUNT(*) n FROM audit_log WHERE action='ticket.sent' AND entity_id=?", String(other.id))).n, 3);
});

test('cabeçalho de cache sem internet só nas páginas de ingresso; marca da conta; saída limpa o cache', async () => {
  const a = await f.athlete();
  const { code } = await f.register(a, paidEv);
  await f.pay(a, code);
  const reg = await db.one('SELECT g.id FROM registrations g JOIN orders o ON o.id=g.order_id WHERE o.code=?', code);
  for (const url of ['/minha-conta/ingressos', `/minha-conta/ingressos/${reg.id}`]) {
    const hd = await headersOf(a.c, url);
    assert.equal(hd.get('x-ticket-offline'), '1', url);
    assert.ok(hd.get('x-ticket-owner')?.length >= 16, url);
    assert.match(hd.get('cache-control'), /no-store/);
  }
  for (const url of ['/minha-conta', `/pedido/${code}`, '/minha-conta/perfil', '/', `/e/${paidEv.slug}`, `/minha-conta/ingressos/${reg.id}/qr.png`]) {
    assert.equal((await headersOf(a.c, url)).get('x-ticket-offline'), null, url);
  }
  const owner = (await headersOf(a.c, '/minha-conta/ingressos')).get('x-ticket-owner');
  const home = await a.c.get('/');
  assert.ok(home.text.includes(`data-account="${owner}"`));
  assert.doesNotMatch((await new h.Client().get('/')).text, /data-account=/);
  const b = await f.athlete();
  assert.notEqual((await headersOf(b.c, '/minha-conta/ingressos')).get('x-ticket-owner'), owner);
  const out = await fetch(`${base}/sair`, { method: 'POST', body: new URLSearchParams({ _csrf: decodeURIComponent(a.c.jar.csrf) }), headers: { cookie: a.c.cookie() }, redirect: 'manual' });
  assert.equal(out.status, 303); assert.equal(out.headers.get('clear-site-data'), '"cache"');
});

test('app instalado: atalho "Meus ingressos", página sem internet e service worker servido com as regras', async () => {
  const c = new h.Client();
  const man = JSON.parse((await c.get('/manifest.webmanifest')).text);
  assert.ok(man.shortcuts.some((s) => s.name === 'Meus ingressos' && s.url === '/minha-conta/ingressos'));
  assert.match((await c.get('/offline')).text, /href="\/minha-conta\/ingressos"/);
  const sw = (await c.get('/sw.js')).text;
  assert.doesNotMatch(sw, /__VERSION__/);
  assert.match(sw, /ingressos-v1/); assert.match(sw, /X-Ticket-Offline/); assert.match(sw, /clear-tickets/);
  assert.match((await c.get('/legal/privacy')).text, /Uso sem internet/);
});

// ---------- service worker numa simulação: caches e rede falsos ----------
const ORIGIN = 'https://app.test';
function patch(res) { // respostas do navegador vêm com type "basic"; as do Node, "default"
  const clone = res.clone.bind(res);
  Object.defineProperty(res, 'type', { value: 'basic' });
  Object.defineProperty(res, 'clone', { value: () => patch(clone()) });
  return res;
}
class FakeCache {
  constructor() { this.m = new Map(); }
  key(r, o = {}) { const u = new URL(typeof r === 'string' ? r : r.url, ORIGIN); return o.ignoreSearch ? u.origin + u.pathname : u.href; }
  async match(r, o = {}) { for (const [k, v] of this.m) if (this.key(k, o) === this.key(r, o)) return v.clone(); return undefined; }
  async put(r, res) { this.m.set(this.key(r), res); }
  async delete(r) { return this.m.delete(this.key(r)); }
  async keys() { return [...this.m.keys()].map((url) => ({ url })); }
  async addAll() {}
}
function swHarness({ timeScale = 1 } = {}) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8').replaceAll('__VERSION__', 'teste');
  const listeners = {}; const stores = new Map(); const fetched = []; const sentHeaders = [];
  const caches = {
    async open(n) { if (!stores.has(n)) stores.set(n, new FakeCache()); return stores.get(n); },
    async delete(n) { return stores.delete(n); }, async has(n) { return stores.has(n); }, async keys() { return [...stores.keys()]; },
    async match(r) { for (const c of stores.values()) { const x = await c.match(r); if (x) return x; } return undefined; },
  };
  const net = { routes: {}, offline: false, delayMs: 0 };
  const fakeFetch = async (r, opts = {}) => {
    const u = new URL(typeof r === 'string' ? r : r.url, ORIGIN); fetched.push(u.pathname); sentHeaders.push(opts.headers || {});
    if (net.delayMs) await new Promise((res) => setTimeout(res, net.delayMs)); // sinal fraco
    if (net.offline) throw new TypeError('Failed to fetch');
    const route = net.routes[u.pathname] || { status: 404, headers: {}, body: 'não encontrado' };
    return patch(new Response(route.body, { status: route.status, headers: route.headers }));
  };
  const self = { location: new URL(ORIGIN), addEventListener: (t, fn) => { listeners[t] = fn; }, skipWaiting() {}, clients: { claim() {} } };
  // timeScale: o tempo de espera da rede do service worker passa mais rápido no teste (3,5 s viram alguns milissegundos)
  vm.runInNewContext(src, { self, caches, fetch: fakeFetch, Response, URL, console, setTimeout: (fn, ms) => setTimeout(fn, Math.round(ms * timeScale)), clearTimeout });
  async function dispatch(pathname, { mode = 'navigate', method = 'GET', wait = true } = {}) {
    let responded = null; const waits = [];
    listeners.fetch({ request: { url: ORIGIN + pathname, method, mode }, respondWith(p) { responded = Promise.resolve(p); }, waitUntil(p) { waits.push(p); } });
    if (!responded) return null;
    const res = await responded; if (wait) await Promise.all(waits); else lastWaits = waits;
    return res ? { status: res.status, text: await res.text() } : null;
  }
  async function message(data) { const waits = []; listeners.message({ data, waitUntil(p) { waits.push(p); } }); await Promise.all(waits); }
  const page = (owner, body = '<p>ingresso</p><div class="alert" data-offline-note="1" hidden>Sem internet</div>', extra = {}) => ({ status: 200, body, headers: { 'Content-Type': 'text/html', 'X-Ticket-Offline': '1', 'X-Ticket-Owner': owner, ...extra } });
  let lastWaits = [];
  const settle = () => Promise.all(lastWaits);
  return { caches, stores, net, fetched, sentHeaders, dispatch, message, page, settle };
}

test('service worker: guarda só páginas de ingresso marcadas, usa a cópia sem internet e apaga ao sair', async () => {
  const sw = swHarness();
  (await sw.caches.open('static-teste')).put('/offline', new Response('PÁGINA SEM INTERNET'));
  sw.net.routes = {
    '/minha-conta/ingressos/5': sw.page('dono-A', '<h1>Ingresso 5</h1><div class="alert" data-offline-note="1" hidden>Sem internet — mostrando a versão salva em 01/12 às 10:00</div>'),
    '/minha-conta/ingressos/6': { status: 200, body: 'sem marca', headers: { 'Content-Type': 'text/html' } },
    '/minha-conta/ingressos/7': { status: 404, body: 'não', headers: { 'X-Ticket-Offline': '1', 'X-Ticket-Owner': 'dono-A' } },
    '/minha-conta': sw.page('dono-A', '<h1>Minha conta</h1>'),
    '/pedido/P1': sw.page('dono-A', '<h1>Pedido</h1>'),
  };
  for (const p of ['/minha-conta/ingressos/5', '/minha-conta/ingressos/6', '/minha-conta/ingressos/7', '/minha-conta', '/pedido/P1']) await sw.dispatch(p);
  const tickets = sw.stores.get('ingressos-v1');
  assert.deepEqual((await tickets.keys()).map((k) => new URL(k.url).pathname).sort(), ['/__ingressos-dono__', '/minha-conta/ingressos/5']);
  // sem internet: a cópia salva aparece com o aviso visível; outras páginas vão para "sem internet"
  sw.net.offline = true;
  const saved = await sw.dispatch('/minha-conta/ingressos/5');
  assert.match(saved.text, /Ingresso 5/);
  assert.match(saved.text, /data-offline-note="1">Sem internet — mostrando a versão salva em/);
  assert.equal((await sw.dispatch('/minha-conta')).text, 'PÁGINA SEM INTERNET');
  assert.equal((await sw.dispatch('/minha-conta/ingressos/6')).text, 'PÁGINA SEM INTERNET');
  assert.equal(await sw.dispatch('/minha-conta/ingressos/5', { method: 'POST' }), null); // formulários não passam pelo cache
  sw.net.offline = false;
  // outra conta no mesmo aparelho: a cópia da conta anterior é descartada
  sw.net.routes['/minha-conta/ingressos/8'] = sw.page('dono-B', '<h1>Ingresso 8</h1>');
  await sw.dispatch('/minha-conta/ingressos/8');
  const now = sw.stores.get('ingressos-v1');
  assert.equal(await now.match('/minha-conta/ingressos/5'), undefined);
  assert.match(await (await now.match('/minha-conta/ingressos/8')).text(), /Ingresso 8/);
  // "Meus ingressos": baixa os próximos, ignora endereços fora da regra e descarta os que saíram da lista
  sw.net.routes['/minha-conta/ingressos/9'] = sw.page('dono-B', '<h1>Ingresso 9</h1>');
  sw.fetched.length = 0;
  await sw.message({ type: 'cache-tickets', urls: ['/minha-conta/ingressos/9', 'https://outro.site/minha-conta/ingressos/10', '/minha-conta/perfil', '/minha-conta/ingressos/9'] });
  assert.deepEqual(sw.fetched, ['/minha-conta/ingressos', '/minha-conta/ingressos/9']); // a lista também (porta de entrada sem internet)
  const after9 = sw.stores.get('ingressos-v1');
  assert.ok(await after9.match('/minha-conta/ingressos/9'));
  assert.equal(await after9.match('/minha-conta/ingressos/8'), undefined);
  // ao sair: mensagem do site apaga tudo
  await sw.message({ type: 'clear-tickets' });
  assert.equal(sw.stores.has('ingressos-v1'), false);
});

test('ingressos.js roda sem lançar erro numa página falsa (com e sem elementos)', async () => {
  const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'ingressos.js'), 'utf8');
  const el = (dataset = {}) => ({ dataset, hidden: false, textContent: '', innerHTML: '', addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; }, appendChild() {}, remove() {}, cloneNode() { return el(); }, setAttribute() {} });
  const run = (map = {}) => {
    const document = { querySelector: (s) => (map[s] ? map[s][0] : null), querySelectorAll: (s) => map[s] || [], createElement: () => el(), body: el() };
    const posted = [];
    const navigator = { maxTouchPoints: 0, serviceWorker: { ready: Promise.resolve({ active: { postMessage: (m) => posted.push(m) } }), controller: null } };
    vm.runInNewContext(SRC, { window: {}, document, navigator, JSON, Date, String, Array, Promise, isNaN, URL, Image: function () {}, encodeURIComponent, console });
    return posted;
  };
  assert.doesNotThrow(() => run());
  const note = el({ savedAt: '2026-12-01T13:00:00.000Z' }); const noteBox = el(); noteBox.hidden = true;
  let posted;
  assert.doesNotThrow(() => { posted = run({ '[data-ticket-cache]': [el({ ticketCache: '["/minha-conta/ingressos/1"]' })], '[data-offline-note] [data-saved-at]': [note], '[data-offline-note]': [noteBox], '[data-ticket]': [el({ event: 'Corrida' })], '[data-ticket-png]': [el()] }); });
  await new Promise((r) => setImmediate(r));
  assert.equal(posted.length, 1); assert.equal(posted[0].type, 'cache-tickets'); assert.equal(posted[0].urls[0], '/minha-conta/ingressos/1');
  assert.match(note.textContent, /^\d{2}\/\d{2} às \d{2}:\d{2}$/);
  // cópia salva (aviso visível): não pede para salvar de novo
  const shown = el(); shown.hidden = false;
  const again = run({ '[data-ticket-cache]': [el({ ticketCache: '["/minha-conta/ingressos/1"]' })], '[data-offline-note]': [shown] });
  await new Promise((r) => setImmediate(r));
  assert.equal(again.length, 0);
  assert.doesNotThrow(() => run({ '[data-ticket-cache]': [el({ ticketCache: 'isto não é JSON' })] }));
});
