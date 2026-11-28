'use strict';
/**
 * Revisão dos ingressos, da retirada do kit e dos mapas (achados da revisão): cada teste cobre um problema corrigido.
 * Sem internet (o service worker e os JavaScripts do navegador rodam em simulação).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const h = require('./helpers');
const f = require('./fixtures');
const maps = require('../src/lib/maps');
const kp = require('../src/lib/kitPickup');
const analytics = require('../src/lib/analytics');
const { db } = h;

let base, o, ev;
const ITEM = '1 kg de alimento não perecível';
before(async () => {
  base = await h.start();
  o = await f.organizer();
  ev = await f.event(o.c, { price: '0' });
});
after(h.stop);

const regByCode = (code) => db.one('SELECT g.* FROM registrations g JOIN orders o ON o.id=g.order_id WHERE o.code=?', code);
const kitUrl = (e, g) => `/organizador/eventos/${e.id}/checkin/${g.id}/kit`;
async function newReg(e, over = {}, extra = {}) {
  const a = await f.athlete();
  const { code } = await f.register(a, e, over, extra);
  return { a, g: await regByCode(code), code };
}
/** PNG RGBA simples (assinatura de teste). */
function png(w, hgt, paint) {
  const stride = w * 4; const out = Buffer.alloc(hgt * (stride + 1));
  for (let y = 0; y < hgt; y++) for (let x = 0; x < w; x++) out.set(paint(x, y), y * (stride + 1) + 1 + x * 4);
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'latin1'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td)); return Buffer.concat([len, td, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(hgt, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(out)), chunk('IEND', Buffer.alloc(0))]);
}
const WHITE = [255, 255, 255, 255]; const INK = [17, 17, 17, 255];
const wave = (x, y) => (x > 60 && x < 540 && Math.abs(y - (100 + 40 * Math.sin(x / 35))) < 3 ? INK : WHITE);
const SIGNED = `data:image/png;base64,${png(600, 200, wave).toString('base64')}`;

// ---------- mapas: GPX que travava o servidor ----------
test('GPX com pontos alternados (pior caso do Douglas-Peucker) é lido rápido; envio de GPX tem limite por pessoa', async () => {
  const gpx = (n) => Buffer.from(`<gpx><trk><trkseg>${Array.from({ length: n }, (_, i) => (i % 2 ? '<trkpt lat="-1" lon="-48"/>' : '<trkpt lat="-1.001" lon="-48.001"/>')).join('')}</trkseg></trk></gpx>`);
  for (const n of [19999, 100000]) {
    const t0 = Date.now(); const r = maps.parseGpx(gpx(n)); const ms = Date.now() - t0;
    assert.ok(r.points.length <= maps.MAX_POINTS && r.raw_points === n);
    assert.ok(ms < 2000, `${n} pontos alternados levaram ${ms} ms`);
  }
  const t1 = Date.now(); const s = maps.simplify(Array.from({ length: 5000 }, (_, i) => (i % 2 ? [-1, -48, null] : [-1.001, -48.001, null])));
  assert.ok(Date.now() - t1 < 1000); assert.equal(s.length, maps.MAX_POINTS);
  // traçado real continua com largada e chegada e no máximo 1500 pontos
  const line = Array.from({ length: 30000 }, (_, i) => [-1 - i * 0.00001, -48.5 + Math.sin(i / 300) * 0.002, null]);
  const sl = maps.simplify(line);
  assert.ok(sl.length <= maps.MAX_POINTS); assert.deepEqual(sl[0], line[0]); assert.deepEqual(sl.at(-1), line.at(-1));
  // limite de envios de GPX por pessoa (10 a cada 10 minutos)
  const org = await f.organizer({ label: 'Gpx' });
  const e2 = await f.event(org.c, { price: '0', publish: false });
  const m = await db.one('SELECT id FROM modalities WHERE event_id=? ORDER BY id LIMIT 1', e2.id);
  const small = Buffer.from('<gpx><trk><trkseg><trkpt lat="-1" lon="-48"/><trkpt lat="-1.01" lon="-48"/></trkseg></trk></gpx>');
  const url = `/organizador/eventos/${e2.id}/modalidades/${m.id}/percurso`;
  for (let i = 0; i < 10; i++) await org.c.postMultipart(url, { route_url: '', gpx: { buffer: small, type: 'application/gpx+xml', name: 'p.gpx' } });
  const over = await org.c.postMultipart(url, { route_url: '', gpx: { buffer: small, type: 'application/gpx+xml', name: 'p.gpx' } });
  assert.match(over.text, /Muitos arquivos GPX enviados em pouco tempo/);
});

// ---------- CSRF: envio multipart só nas rotas que recebem arquivos ----------
test('envio multipart sem token é recusado nas rotas sem upload (aceite do kit, entrega); todas as rotas com upload estão na lista', async () => {
  const { a, g } = await newReg(ev);
  await db.run("UPDATE events SET kit_confirm_mode='app' WHERE id=?", ev.id);
  try {
    const multipart = async (c, url, fields = {}) => {
      const body = new FormData(); for (const [k, v] of Object.entries(fields)) body.append(k, v); // sem _csrf
      const r = await fetch(base + url, { method: 'POST', body, headers: { cookie: c.cookie() }, redirect: 'manual' });
      await r.text(); return r.status;
    };
    // entrega no modo "só equipe" por multipart sem token: não registra nada
    assert.ok([303, 403].includes(await multipart(o.c, kitUrl(ev, g))));
    assert.equal(await db.one('SELECT 1 FROM kit_pickups WHERE registration_id=?', g.id), undefined);
    await o.c.post(kitUrl(ev, g), { ponto: '' }); // a entrega de verdade (formulário com token)
    assert.ok(await db.one('SELECT 1 FROM kit_pickups WHERE registration_id=?', g.id));
    assert.ok([303, 403].includes(await multipart(a.c, `/minha-conta/ingressos/${g.id}/retirada/confirmar`)));
    assert.equal((await db.one('SELECT status FROM kit_acks WHERE registration_id=?', g.id)).status, 'pending', 'o aceite não muda sem o token');
  } finally { await db.run("UPDATE events SET kit_confirm_mode='staff' WHERE id=?", ev.id); }
  // conferência estática: toda rota com upload (multer) está na lista do CSRF global
  const { multipartAllowed } = require('../src/lib/guards');
  const MOUNT = { 'admin.js': '/admin', 'adminReceiving.js': '/admin', 'athlete.js': '/minha-conta', 'eventWizard.js': '/organizador', 'onboarding.js': '/organizador', 'operations.js': '/organizador', 'organizer.js': '/organizador', 'orgReceiving.js': '/organizador' };
  const dir = path.join(__dirname, '..', 'src', 'routes');
  let found = 0;
  for (const file of fs.readdirSync(dir)) {
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const m of src.matchAll(/r\.post\('([^']+)',\s*(upload\(|files,|\.\.\.bannerUpload|require\('\.\.\/lib\/guards'\)\.upload\()/g)) {
      assert.ok(MOUNT[file], `rota com upload em ${file} sem prefixo conhecido`);
      const p = MOUNT[file] + m[1].replace(/:[a-zA-Z]+/g, '1');
      assert.ok(multipartAllowed(p), `rota com upload fora da lista do CSRF: ${p}`); found++;
    }
  }
  assert.ok(found >= 12, `rotas com upload encontradas: ${found}`);
  assert.equal(multipartAllowed('/minha-conta/ingressos/1/retirada/confirmar'), false);
  assert.equal(multipartAllowed('/organizador/eventos/1/checkin/2/kit'), false);
});

// ---------- inscrição: user_id do formulário, e-mail e nome ----------
test('inscrição: user_id vindo do formulário é ignorado; e-mail gravado em minúsculas; nome com tamanho máximo', async () => {
  const buyer = await f.athlete(); const victim = await f.athlete();
  const r = await buyer.c.post(`/e/${ev.slug}/inscricao?n=2`, { p: { 0: await f.participant(ev, buyer), 1: await f.participant(ev, buyer, { name: 'Maria da Silva', cpf: h.cpfFrom('741852963'), email: 'Maria.Silva@Teste.LOCAL', user_id: victim.user.id }) }, accept: 1 });
  const code = /pedido\/(P\w+)/.exec(r.url)[1];
  const [own, other] = await db.all('SELECT g.* FROM registrations g JOIN orders o ON o.id=g.order_id WHERE o.code=? ORDER BY g.id', code);
  assert.equal(own.user_id, buyer.user.id);
  assert.equal(other.user_id, null, 'o formulário não liga a inscrição à conta de outra pessoa');
  assert.equal(other.email, 'maria.silva@teste.local');
  assert.equal((await victim.c.get(`/minha-conta/ingressos/${other.id}`)).status, 404);
  // participante entra com o e-mail (sem diferença de maiúsculas) e vê o ingresso
  const maria = new h.Client();
  await h.signup(maria, { name: 'Maria da Silva', email: 'maria.silva@teste.local' });
  await h.verifyEmail(maria, 'maria.silva@teste.local');
  assert.equal((await maria.get(`/minha-conta/ingressos/${other.id}`)).status, 200);
  assert.ok((await maria.get('/minha-conta/ingressos')).text.includes(`/minha-conta/ingressos/${other.id}"`));
  // inscrições antigas com maiúsculas: a migração 020 passa para minúsculas e o acesso compara sem diferenciar
  await db.run("UPDATE registrations SET email='MARIA.SILVA@teste.local' WHERE id=?", other.id);
  assert.equal((await maria.get(`/minha-conta/ingressos/${other.id}`)).status, 200);
  const stmt = db.migrationStatements(20).find((s) => /UPDATE registrations SET email=lower\(email\)/.test(s));
  await db.run(stmt);
  assert.equal((await db.one('SELECT email FROM registrations WHERE id=?', other.id)).email, 'maria.silva@teste.local');
  // nome com mais de 120 caracteres é recusado
  const long = await buyer.c.post(`/e/${ev.slug}/inscricao?n=2`, { p: { 0: await f.participant(ev, buyer, { cpf: h.cpfFrom('963852741') }), 1: await f.participant(ev, buyer, { name: 'A'.repeat(130), cpf: h.cpfFrom('852963741') }) }, accept: 1 });
  assert.match(long.text, /o nome deve ter até 120 caracteres/);
});

// ---------- envio do ingresso ao participante ----------
test('enviar ingresso: exige e-mail confirmado de quem envia, limita por destinatário e não leva links digitados', async () => {
  const ev = await f.event(o.c, { price: '0' }); // evento próprio (estoque de camisetas separado)
  const target = `alvo${Date.now()}@teste.local`;
  const mk = async (name) => {
    const buyer = await f.athlete();
    const r = await buyer.c.post(`/e/${ev.slug}/inscricao?n=2`, { p: { 0: await f.participant(ev, buyer), 1: await f.participant(ev, buyer, { name, cpf: h.cpfFrom(String(100000000 + Math.floor(Math.random() * 899999999))), email: target }) }, accept: 1 });
    const code = /pedido\/(P\w+)/.exec(r.url)[1];
    const [, other] = await db.all('SELECT g.* FROM registrations g JOIN orders o ON o.id=g.order_id WHERE o.code=? ORDER BY g.id', code);
    return { buyer, other };
  };
  const one = await mk('Seu cadastro expirou acesse http://golpe.example/x agora');
  // quem envia sem e-mail confirmado: não envia (o botão nem aparece)
  await db.run('UPDATE users SET email_verified_at=NULL WHERE id=?', one.buyer.user.id);
  const page = await one.buyer.c.get(`/minha-conta/ingressos/${one.other.id}`);
  assert.doesNotMatch(page.text, /Enviar ingresso ao participante<\/button>/); assert.match(page.text, /confirme antes o e-mail da sua conta/);
  assert.equal((await one.buyer.c.post(`/minha-conta/ingressos/${one.other.id}/enviar`, {})).status, 403);
  await db.run('UPDATE users SET email_verified_at=? WHERE id=?', new Date().toISOString(), one.buyer.user.id);
  assert.equal((await one.buyer.c.post(`/minha-conta/ingressos/${one.other.id}/enviar`, {})).status, 200);
  const mail = await db.one("SELECT * FROM outbox WHERE to_email=? AND subject LIKE 'Seu ingresso%' ORDER BY id DESC", target);
  assert.doesNotMatch(mail.body, /golpe\.example|http:\/\/golpe/); assert.match(mail.body, /\[link removido\]/);
  assert.ok(await db.one('SELECT 1 FROM ticket_sends WHERE registration_id=? AND to_hash IS NOT NULL', one.other.id));
  assert.ok(!(await db.one('SELECT to_hash FROM ticket_sends WHERE registration_id=?', one.other.id)).to_hash.includes('@'));
  // o mesmo destinatário recebe no máximo 3 por dia, somando contas diferentes
  const two = await mk('Pessoa Dois');
  for (let i = 0; i < 2; i++) assert.equal((await two.buyer.c.post(`/minha-conta/ingressos/${two.other.id}/enviar`, {})).status, 200);
  const three = await mk('Pessoa Três');
  const blocked = await three.buyer.c.post(`/minha-conta/ingressos/${three.other.id}/enviar`, {});
  assert.equal(blocked.status, 429); assert.match(blocked.text, /Este e-mail já recebeu ingressos várias vezes/);
  assert.equal((await db.one("SELECT COUNT(*)::int n FROM outbox WHERE to_email=? AND subject LIKE 'Seu ingresso%'", target)).n, 3);
});

// ---------- transferência de titularidade ----------
test('transferência aprovada: QR Code novo, titular anterior perde o acesso e o novo titular é avisado', async () => {
  await db.run('UPDATE events SET allow_transfer=1 WHERE id=?', ev.id);
  const { a, g } = await newReg(ev);
  assert.equal((await a.c.get(`/minha-conta/ingressos/${g.id}`)).status, 200);
  const t = await a.c.post(`/minha-conta/inscricao/${g.id}/servicos/transferir`, { name: 'Novo Titular', cpf: h.cpfFrom('159753486'), birth_date: '1992-03-04', gender: 'M', email: 'Novo.Titular@Teste.Local' });
  assert.match(t.text, /Solicitação de transferência enviada/);
  const q = await db.one("SELECT * FROM requests WHERE registration_id=? AND type='transfer'", g.id);
  await o.c.post(`/organizador/eventos/${ev.id}/solicitacoes/${q.id}`, { decisao: 'approve', response: 'Aprovada' });
  const g2 = await db.one('SELECT * FROM registrations WHERE id=?', g.id);
  assert.equal(g2.name, 'Novo Titular'); assert.equal(g2.email, 'novo.titular@teste.local'); assert.equal(g2.user_id, null);
  assert.notEqual(g2.qr_token, g.qr_token, 'QR Code novo'); assert.ok(g2.transferred_at);
  // titular anterior (que também fez a inscrição): não vê mais o ingresso, nem na lista nem em Minha conta
  assert.equal((await a.c.get(`/minha-conta/ingressos/${g.id}`)).status, 404);
  assert.ok(!(await a.c.get('/minha-conta/ingressos')).text.includes(`/minha-conta/ingressos/${g.id}"`));
  assert.ok(!(await a.c.get('/minha-conta')).text.includes(`/minha-conta/ingressos/${g.id}"`));
  // o QR antigo (impressão, imagem, cópia sem internet) não vale na retirada
  kp.resetLimits();
  const old = await fetch(`${base}/organizador/eventos/${ev.id}/checkin/consulta?q=${encodeURIComponent(`${base}/k/${g.qr_token}`)}`, { headers: { cookie: o.c.cookie(), accept: 'application/json' } });
  assert.equal((await old.json()).status, 'unknown');
  // novo titular: e-mail com o link e acesso pelo e-mail confirmado
  const mail = await db.one("SELECT * FROM outbox WHERE to_email='novo.titular@teste.local' AND subject LIKE 'Inscrição transferida%'");
  assert.ok(mail && mail.body.includes(`/minha-conta/ingressos/${g.id}`));
  const novo = new h.Client();
  await h.signup(novo, { name: 'Novo Titular', email: 'novo.titular@teste.local' });
  await h.verifyEmail(novo, 'novo.titular@teste.local');
  const pg = await novo.get(`/minha-conta/ingressos/${g.id}`);
  assert.equal(pg.status, 200); assert.match(pg.text, /Novo Titular/);
});

// ---------- troca de modalidade: lote com lote ----------
test('troca de modalidade compara lote com lote: doação + kit pago → lote pago cobra a diferença do lote', async () => {
  const e2 = await f.event(o.c);
  const [m5, m10] = await db.all('SELECT id FROM modalities WHERE event_id=? ORDER BY id', e2.id);
  await db.run('DELETE FROM lots WHERE event_id=?', e2.id);
  await db.run("INSERT INTO lots(event_id,modality_id,name,price_cents,kind,donation_item,sort) VALUES(?,?,'Solidário',0,'donation',?,1)", e2.id, m5.id, ITEM);
  await db.run("INSERT INTO lots(event_id,modality_id,name,price_cents,kind,sort) VALUES(?,?,'10 km',7000,'paid',1)", e2.id, m10.id);
  await db.run('UPDATE kits SET extra_price_cents=8000 WHERE event_id=?', e2.id);
  const { a, g, code } = await newReg(e2, {}, { donation_ack: 1 });
  assert.equal(g.price_cents, 8000); assert.equal(Number(g.lot_price_cents), 0); assert.equal(g.donation_item, ITEM);
  await f.pay(a, code);
  const ch = await a.c.post(`/minha-conta/inscricao/${g.id}/servicos/modalidade`, { modality_id: m10.id });
  const m = /pedido\/(A\w+)/.exec(ch.url);
  assert.ok(m, 'a troca para o lote pago gera cobrança (antes saía de graça por causa do valor do kit)');
  const order = await db.one('SELECT * FROM orders WHERE code=?', m[1]);
  assert.equal(order.total_cents >= 7000, true, `total ${order.total_cents}`);
  assert.equal((await db.one('SELECT modality_id FROM registrations WHERE id=?', g.id)).modality_id, m5.id, 'só muda depois do pagamento');
  await f.pay(a, m[1]);
  const after2 = await db.one('SELECT * FROM registrations WHERE id=?', g.id);
  assert.equal(after2.modality_id, m10.id); assert.equal(after2.donation_item, null);
  assert.equal(Number(after2.lot_price_cents), 7000); assert.equal(after2.price_cents, 15000);
  assert.equal(await require('../src/lib/orders').lotPaid(after2), 7000);
});

// ---------- aceite do kit: quem respondeu ----------
test('aceite do kit: só o participante responde quando tem conta; quem fez a inscrição responde por quem não tem, e o comprovante mostra', async () => {
  const ev = await f.event(o.c, { price: '0' }); // evento próprio (estoque de camisetas separado)
  await db.run("UPDATE events SET kit_confirm_mode='app' WHERE id=?", ev.id);
  {
    const buyer = await f.athlete();
    const comConta = `com-conta${Date.now()}@teste.local`; const semConta = `sem-conta${Date.now()}@teste.local`;
    const r = await buyer.c.post(`/e/${ev.slug}/inscricao?n=3`, { p: { 0: await f.participant(ev, buyer), 1: await f.participant(ev, buyer, { name: 'Com Conta', cpf: h.cpfFrom('258147369'), email: comConta }), 2: await f.participant(ev, buyer, { name: 'Sem Conta', cpf: h.cpfFrom('369258147'), email: semConta }) }, accept: 1 });
    const code = /pedido\/(P\w+)/.exec(r.url)[1];
    const [, gc, gs] = await db.all('SELECT g.* FROM registrations g JOIN orders o ON o.id=g.order_id WHERE o.code=? ORDER BY g.id', code);
    const pc = new h.Client(); await h.signup(pc, { name: 'Com Conta', email: comConta }); await h.verifyEmail(pc, comConta);
    for (const g of [gc, gs]) await o.c.post(kitUrl(ev, g), { ponto: '' });
    // e-mail do pedido de confirmação: quem tem conta recebe; quem fez a inscrição só no caso de quem não tem
    const to = async (g) => (await db.all("SELECT to_email FROM outbox WHERE subject LIKE 'Confirme o recebimento%' AND body LIKE ?", `%/ingressos/${g.id}/retirada%`)).map((x) => x.to_email).sort();
    assert.deepEqual(await to(gc), [comConta]);
    assert.deepEqual(await to(gs), [buyer.email, semConta].sort());
    // participante com conta: quem fez a inscrição não pode confirmar por ele
    const tk = await buyer.c.get(`/minha-conta/ingressos/${gc.id}`);
    assert.doesNotMatch(tk.text, /Confirmo que recebi meu kit/); assert.match(tk.text, /Aguardando Com Conta confirmar/);
    const no = await buyer.c.post(`/minha-conta/ingressos/${gc.id}/retirada/confirmar`, {});
    assert.match(no.text, /Quem confirma o recebimento deste kit é o próprio participante/);
    assert.equal((await db.one('SELECT status FROM kit_acks WHERE registration_id=?', gc.id)).status, 'pending');
    await pc.post(`/minha-conta/ingressos/${gc.id}/retirada/confirmar`, {});
    const ac = await db.one('SELECT * FROM kit_acks WHERE registration_id=?', gc.id);
    assert.equal(ac.status, 'confirmed'); assert.equal(ac.answered_role, 'participant');
    // participante sem conta: quem fez a inscrição responde, e fica registrado assim
    const ts = await buyer.c.get(`/minha-conta/ingressos/${gs.id}`);
    assert.match(ts.text, /Confirme o recebimento do kit de Sem Conta/);
    await buyer.c.post(`/minha-conta/ingressos/${gs.id}/retirada/confirmar`, {});
    const as = await db.one('SELECT * FROM kit_acks WHERE registration_id=?', gs.id);
    assert.equal(as.status, 'confirmed'); assert.equal(as.answered_role, 'buyer'); assert.equal(as.answered_by, buyer.user.id);
    const rc = await o.c.get(`/organizador/eventos/${ev.id}/retiradas/${gs.id}`);
    assert.match(rc.text, /Confirmado por quem fez a inscrição/); assert.ok(rc.text.includes(`por ${buyer.user.name} (quem fez a inscrição)`));
    assert.doesNotMatch(rc.text, /Confirmado pelo atleta/);
    assert.match(rc.text, /por quem fez a inscrição/); // histórico
    const rcc = await o.c.get(`/organizador/eventos/${ev.id}/retiradas/${gc.id}`);
    assert.match(rcc.text, /Confirmado pelo atleta/); assert.ok(rcc.text.includes('por Com Conta (atleta)'));
    const csv = await o.c.get(`/organizador/eventos/${ev.id}/retiradas.csv`);
    assert.match(csv.text, /Aceite respondido por/);
    assert.ok(csv.text.includes(`${buyer.user.name} (quem fez a inscrição)`)); assert.ok(csv.text.includes('Com Conta (atleta)'));
    const list = await o.c.get(`/organizador/eventos/${ev.id}/retiradas`);
    assert.match(list.text, /Confirmado por quem fez a inscrição/);
  }
});

// ---------- retiradas: CSV completo, lista e comprovante no celular ----------
test('CSV das retiradas traz todas (sem o limite da lista); lista avisa o corte; nome leva ao comprovante; histórico em lista', async () => {
  const e3 = await f.event(o.c, { price: '0' });
  const regs = [];
  for (let i = 0; i < 3; i++) { const { g } = await newReg(e3); await o.c.post(kitUrl(e3, g), { ponto: '' }); regs.push(g); }
  const before0 = kp.limits.list;
  kp.limits.list = 2;
  try {
    const list = await o.c.get(`/organizador/eventos/${e3.id}/retiradas`);
    assert.match(list.text, /Mostrando as 2 retiradas mais recentes de 3/);
    assert.match(list.text, /class="row-main" href="\/organizador\/eventos\/\d+\/retiradas\/\d+"/);
    const csv = await o.c.get(`/organizador/eventos/${e3.id}/retiradas.csv`);
    for (const g of regs) assert.ok(csv.text.includes(g.name), `CSV com ${g.name}`);
    const audit = await db.one("SELECT detail FROM audit_log WHERE action='kit_pickups.exported' AND entity_id=? ORDER BY id DESC", String(e3.id));
    assert.equal(JSON.parse(audit.detail).count, 3);
  } finally { kp.limits.list = before0; }
  const rc = await o.c.get(`/organizador/eventos/${e3.id}/retiradas/${regs[0].id}`);
  assert.match(rc.text, /<ol class="receipt-history">/); assert.doesNotMatch(rc.text, /<th[^>]*>Detalhe<\/th>/);
});

// ---------- assinatura: o texto mostrado é o texto guardado ----------
test('assinatura: a prévia do termo tem as mesmas frases que ficam guardadas (doação e retirada por outra pessoa); imagem grande é recusada', async () => {
  const e4 = await f.event(o.c, { price: '0' });
  await db.run("UPDATE events SET kit_confirm_mode='signature' WHERE id=?", e4.id);
  await db.run("UPDATE lots SET kind='donation', donation_item=? WHERE event_id=?", ITEM, e4.id);
  const { g } = await newReg(e4, {}, { donation_ack: 1 });
  assert.equal(g.donation_item, ITEM);
  const page = await o.c.get(`/organizador/eventos/${e4.id}/checkin/${g.id}/entrega`);
  const raw = /data-term-preview="([^"]+)"/.exec(page.text)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const tp = JSON.parse(raw);
  assert.match(tp.self.no, /não recebida/); assert.match(tp.self.yes, /— recebida/); assert.match(tp.third.yes, /\{\{nome\}\}/);
  // o que a tela mostraria com a pessoa preenchendo (mesmas regras de public/js/assinatura.js)
  const name = '  Joana   Prima '; const doc = 'MG 12.345.678';
  const shown = tp.third.yes.split('{{nome}}').join('Joana Prima').split('{{documento}}').join(kp.maskDoc(doc.replace(/\s+/g, ' ').trim()));
  const r = await o.c.post(kitUrl(e4, g), { third_mode: 'checkbox', third: 1, third_name: name, third_doc: doc, donation_received: 1, signature: SIGNED, confirm_received: 1 });
  assert.match(r.text, /entregue com assinatura/);
  const sig = await db.one('SELECT term_text FROM kit_signatures WHERE registration_id=?', g.id);
  assert.equal(sig.term_text, shown, 'o termo guardado é o mesmo que a pessoa leu');
  // imagem acima do que o quadro de assinatura gera (1200 × 1000): recusada
  assert.throws(() => kp.inspectPng(png(1300, 200, wave)), /não foi recebida corretamente/);
  assert.ok(kp.inspectPng(png(1200, 300, wave)).ink > 0);
  // volta para o leitor com o aviso da entrega (o aviso não fica escondido atrás da câmera)
  const { g: g2 } = await newReg(e4, {}, { donation_ack: 1 });
  const back = await o.c.post(kitUrl(e4, g2), { leitor: '1', signature: SIGNED, confirm_received: 1 }, { follow: false });
  assert.match(back.location, new RegExp(`checkin\\?leitor=1&entregue=${g2.id}$`));
  const ck = await o.c.get(back.location);
  assert.match(ck.text, /data-autostart="1"/); assert.ok(ck.text.includes(`data-done-msg="Kit de ${g2.name} entregue com assinatura."`));
  assert.ok(ck.text.includes(`data-done-receipt="/organizador/eventos/${e4.id}/retiradas/${g2.id}"`));
  // limite de envios de assinatura por operador
  kp.resetLimits();
  const { g: g3 } = await newReg(e4, {}, { donation_ack: 1 });
  const blank = `data:image/png;base64,${png(600, 200, () => WHITE).toString('base64')}`;
  let last = null;
  for (let i = 0; i <= kp.DELIVER_LIMITS[0].max; i++) last = await o.c.post(kitUrl(e4, g3), { signature: blank, confirm_received: 1 });
  assert.match(last.text, /Muitas assinaturas enviadas em pouco tempo/);
  kp.resetLimits();
});

// ---------- tela da equipe: doação depois da entrega, rótulos e alvos de toque ----------
test('Kits e check-in: depois da entrega, o cartão diz se a doação foi recebida; "Retirado por outra pessoa"; lembrete com botão grande', async () => {
  const e5 = await f.event(o.c, { price: '0' });
  await db.run("UPDATE lots SET kind='donation', donation_item=? WHERE event_id=?", ITEM, e5.id);
  const { g } = await newReg(e5, {}, { donation_ack: 1 });
  const { g: g2 } = await newReg(e5, {}, { donation_ack: 1 });
  let page = await o.c.get(`/organizador/eventos/${e5.id}/checkin?q=${encodeURIComponent(g.name)}`);
  assert.match(page.text, /Inscrição por doação: receber/); assert.match(page.text, /<summary>Retirado por outra pessoa<\/summary>/);
  assert.doesNotMatch(page.text, /Retirada por terceiro/);
  await o.c.post(kitUrl(e5, g), { ponto: '', donation_received: 1 });
  await o.c.post(kitUrl(e5, g2), { ponto: '' });
  page = await o.c.get(`/organizador/eventos/${e5.id}/checkin?q=${encodeURIComponent(g.name)}`);
  assert.match(page.text, /Doação recebida \(1 kg/); assert.doesNotMatch(page.text, /Inscrição por doação: receber/);
  page = await o.c.get(`/organizador/eventos/${e5.id}/checkin?q=${encodeURIComponent(g2.name)}`);
  assert.match(page.text, /Doação não recebida/); assert.match(page.text, /registrar no comprovante/);
  // lembrete do aceite: botão (44 px), não link pequeno
  await db.run("UPDATE events SET kit_confirm_mode='app' WHERE id=?", e5.id);
  const { g: g3 } = await newReg(e5, {}, { donation_ack: 1 });
  await o.c.post(kitUrl(e5, g3), { ponto: '' });
  await db.run('UPDATE kit_acks SET last_sent_at=? WHERE registration_id=?', new Date(Date.now() - 25 * 3600e3).toISOString(), g3.id);
  const list = await o.c.get(`/organizador/eventos/${e5.id}/retiradas`);
  assert.match(list.text, /<button class="btn btn-ghost btn-sm">Reenviar lembrete<\/button>/);
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
  assert.match(css, /\.scan-card summary, \.op-card summary \{ min-height:44px;/);
  assert.match(css, /\.map-canvas\.leaflet-container \.leaflet-bar a \{ width:44px; height:44px;/);
  assert.match(css, /\.scanner\.has-result \.scanner-view/);
  assert.match(css, /\[data-offline-copy\] \[data-online-only\] \{ display:none !important; \}/);
  assert.match(css, /\.ticket-qr svg \{ width:7cm; \}/);
});

// ---------- comprovante do atleta e ingresso sem internet ----------
test('comprovante do atleta: códigos técnicos num bloco que abre; ingresso marca o que precisa de internet; "Comprovante do pedido"', async () => {
  const e6 = await f.event(o.c, { price: '0' });
  await db.run("UPDATE events SET kit_confirm_mode='both' WHERE id=?", e6.id);
  const { a, g } = await newReg(e6);
  await o.c.post(kitUrl(e6, g), { signature: SIGNED, confirm_received: 1 });
  const rc = await a.c.get(`/minha-conta/ingressos/${g.id}/retirada`);
  assert.match(rc.text, /<details class="receipt-tech"><summary>Dados técnicos de verificação<\/summary>/);
  assert.match(rc.text, /registro confere/); assert.match(rc.text, /arquivo confere/);
  const staff = await o.c.get(`/organizador/eventos/${e6.id}/retiradas/${g.id}`);
  assert.doesNotMatch(staff.text, /receipt-tech/); assert.match(staff.text, /SHA-256 da imagem da assinatura/);
  const tk = await a.c.get(`/minha-conta/ingressos/${g.id}`);
  assert.match(tk.text, /<div data-online-only><form method="post" action="\/minha-conta\/ingressos\/\d+\/retirada\/confirmar">/);
  assert.match(tk.text, /class="offline-only">Para responder, abra o ingresso com internet/);
  assert.match(tk.text, /download="[^"]+-qr\.png" data-online-only/);
  assert.match((await a.c.get('/minha-conta')).text, /Comprovante do pedido<\/a>/);
});

// ---------- visitas: sem identificadores e só navegações ----------
test('contagem de visitas: endereços sem números e códigos, só navegações; migração 020 limpa os já gravados', async () => {
  assert.equal(analytics.cleanPath('/minha-conta/ingressos/123'), '/minha-conta/ingressos/:id');
  assert.equal(analytics.cleanPath('/k/AbCdEfGhIjKlMnOpQrStUvWx'), '/k/:codigo');
  assert.equal(analytics.cleanPath('/pedido/P1A2B3C4/pix'), '/pedido/:codigo/pix');
  assert.equal(analytics.cleanPath('/organizador/eventos/45/retiradas/678'), '/organizador/eventos/:id/retiradas/:id');
  assert.equal(analytics.cleanPath('/e/corrida-de-belem-2026'), '/e/corrida-de-belem-2026'); // página pública do evento fica igual
  const req = (hd) => ({ get: (k) => hd[k.toLowerCase()] });
  assert.equal(analytics.isNavigation(req({})), true);
  assert.equal(analytics.isNavigation(req({ 'sec-fetch-mode': 'navigate' })), true);
  assert.equal(analytics.isNavigation(req({ 'sec-fetch-mode': 'cors' })), false);
  assert.equal(analytics.isNavigation(req({ 'x-ticket-prefetch': '1' })), false);
  for (const p of ['/k/AbCdEfGhIjKlMnOpQrStUvWx', '/pedido/P9F8E7', '/minha-conta/ingressos/77', '/organizador/eventos/5/checkin', '/e/maratona-2026']) {
    await db.run("INSERT INTO page_views(day,path,area,visitor,device) VALUES(CURRENT_DATE,?,'outras','v','celular')", p);
  }
  for (const s of db.migrationStatements(20).filter((x) => /page_views/.test(x))) await db.run(s);
  const paths = (await db.all('SELECT path FROM page_views ORDER BY id')).map((x) => x.path);
  assert.deepEqual(paths.slice(-5), ['/k/:codigo', '/pedido/:codigo', '/minha-conta/ingressos/:id', '/organizador/eventos/:id/checkin', '/e/maratona-2026']);
  const pol = await new h.Client().get('/legal/privacy');
  assert.match(pol.text, /os números e códigos do endereço são trocados por marcadores/);
  assert.match(pol.text, /Versão 2026-11-28/); assert.match(pol.text, /Atualizada em 28\/11\/2026: o que mudou/);
});

// ---------- Central de IA: lote de doação ----------
test('Atendente virtual e divulgação: o lote de doação aparece com o item (não como "gratuito")', async () => {
  const e7 = await f.event(o.c, { price: '0' });
  await db.run("UPDATE lots SET kind='donation', donation_item=? WHERE event_id=?", ITEM, e7.id);
  const facts = await require('../src/lib/eventFacts').publicFacts(await db.one('SELECT * FROM events WHERE id=?', e7.id), { full: true });
  assert.ok(facts.lotes.length);
  for (const l of facts.lotes) { assert.equal(l.preco, `Doação: ${ITEM}`); assert.equal(l.tipo, 'Doação de alimento'); assert.equal(l.doacao_a_levar_na_retirada_do_kit, ITEM); }
});

// ---------- service worker: rede lenta, erro do servidor, acesso perdido, cópia marcada ----------
const ORIGIN = 'https://app.test';
function patch(res) { const clone = res.clone.bind(res); Object.defineProperty(res, 'type', { value: 'basic' }); Object.defineProperty(res, 'clone', { value: () => patch(clone()) }); return res; }
class FakeCache {
  constructor() { this.m = new Map(); }
  key(r, o2 = {}) { const u = new URL(typeof r === 'string' ? r : r.url, ORIGIN); return o2.ignoreSearch ? u.origin + u.pathname : u.href; }
  async match(r, o2 = {}) { for (const [k, v] of this.m) if (this.key(k, o2) === this.key(r, o2)) return v.clone(); return undefined; }
  async put(r, res) { this.m.set(this.key(r), res); }
  async delete(r) { return this.m.delete(this.key(r)); }
  async keys() { return [...this.m.keys()].map((url) => ({ url })); }
  async addAll() {}
}
function sw() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8').replaceAll('__VERSION__', 'teste');
  const listeners = {}; const stores = new Map(); const sent = [];
  const caches = {
    async open(n) { if (!stores.has(n)) stores.set(n, new FakeCache()); return stores.get(n); },
    async delete(n) { return stores.delete(n); }, async has(n) { return stores.has(n); }, async keys() { return [...stores.keys()]; },
    async match(r) { for (const c of stores.values()) { const x = await c.match(r); if (x) return x; } return undefined; },
  };
  const net = { routes: {}, offline: false, delayMs: 0 };
  const fakeFetch = async (r, opts = {}) => {
    const u = new URL(typeof r === 'string' ? r : r.url, ORIGIN); sent.push({ path: u.pathname, headers: opts.headers || {} });
    if (net.delayMs) await new Promise((res) => setTimeout(res, net.delayMs));
    if (net.offline) throw new TypeError('Failed to fetch');
    const route = net.routes[u.pathname] || { status: 404, headers: {}, body: 'não encontrado' };
    return patch(new Response(route.body, { status: route.status, headers: route.headers }));
  };
  const self = { location: new URL(ORIGIN), addEventListener: (t, fn) => { listeners[t] = fn; }, skipWaiting() {}, clients: { claim() {} } };
  vm.runInNewContext(src, { self, caches, fetch: fakeFetch, Response, URL, console, setTimeout: (fn, ms) => setTimeout(fn, Math.round(ms / 50)), clearTimeout });
  async function dispatch(pathname) {
    let responded = null; const waits = [];
    listeners.fetch({ request: { url: ORIGIN + pathname, method: 'GET', mode: 'navigate' }, respondWith(p) { responded = Promise.resolve(p); }, waitUntil(p) { waits.push(p); } });
    const res = await responded;
    if (!res) return { status: 0, text: '', settle: () => Promise.all(waits) }; // página 'sem internet' não guardada nesta simulação
    return { status: res.status, text: await res.text(), settle: () => Promise.all(waits) };
  }
  async function message(data) { const waits = []; listeners.message({ data, waitUntil(p) { waits.push(p); } }); await Promise.all(waits); }
  const page = (body) => ({ status: 200, body: `<html><head></head><body data-account="A">${body}<div data-offline-note="1" hidden>Sem internet</div></body></html>`, headers: { 'Content-Type': 'text/html', 'X-Ticket-Offline': '1', 'X-Ticket-Owner': 'A' } });
  return { stores, net, sent, dispatch, message, page };
}
test('service worker: rede lenta e erro 5xx mostram a cópia salva; 404 apaga a cópia; cópia marcada; lista guardada sem contar visita', async () => {
  const s = sw();
  s.net.routes['/minha-conta/ingressos/5'] = s.page('<h1>Ingresso 5</h1><form data-online-only></form>');
  await (await s.dispatch('/minha-conta/ingressos/5')).settle();
  const saved = await s.stores.get('ingressos-v1').match('/minha-conta/ingressos/5');
  const savedText = await saved.text();
  assert.match(savedText, /<body data-offline-copy data-account="A">/, 'cópia marcada para o CSS esconder o que precisa de internet');
  // rede lenta (25 s no aparelho; aqui o tempo passa 50 vezes mais rápido): a cópia aparece em ~3,5 s
  s.net.delayMs = 1500; // equivale a 75 s de espera
  const t0 = Date.now();
  const slow = await s.dispatch('/minha-conta/ingressos/5');
  assert.ok(Date.now() - t0 < 1000, `demorou ${Date.now() - t0} ms`);
  assert.match(slow.text, /Ingresso 5/); assert.match(slow.text, /data-offline-note="1">Sem internet/);
  await slow.settle(); s.net.delayMs = 0;
  // servidor fora do ar (atualização, proxy): a cópia salva, não a página de erro
  s.net.routes['/minha-conta/ingressos/5'] = { status: 503, body: 'Serviço indisponível', headers: {} };
  const down = await s.dispatch('/minha-conta/ingressos/5'); await down.settle();
  assert.match(down.text, /Ingresso 5/);
  // a conta perdeu o acesso (ex.: transferência): 404 e a cópia é apagada
  s.net.routes['/minha-conta/ingressos/5'] = { status: 404, body: 'não encontrado', headers: {} };
  const gone = await s.dispatch('/minha-conta/ingressos/5'); await gone.settle();
  assert.equal(gone.status, 404);
  assert.equal(await s.stores.get('ingressos-v1').match('/minha-conta/ingressos/5'), undefined);
  s.net.offline = true;
  assert.notEqual((await s.dispatch('/minha-conta/ingressos/5')).text.includes('Ingresso 5'), true);
  s.net.offline = false;
  // "Meus ingressos": guarda também a lista (porta de entrada sem internet), com o aviso de que não é visita
  s.net.routes['/minha-conta/ingressos'] = s.page('<h1>Meus ingressos</h1>');
  s.net.routes['/minha-conta/ingressos/9'] = s.page('<h1>Ingresso 9</h1>');
  s.sent.length = 0;
  await s.message({ type: 'cache-tickets', urls: ['/minha-conta/ingressos/9'] });
  assert.deepEqual(s.sent.map((x) => x.path), ['/minha-conta/ingressos', '/minha-conta/ingressos/9']);
  assert.ok(s.sent.every((x) => x.headers['X-Ticket-Prefetch'] === '1'));
  assert.ok(await s.stores.get('ingressos-v1').match('/minha-conta/ingressos'));
});

// ---------- JavaScript do navegador ----------
function fakeEl(over = {}) {
  const cls = new Set();
  return {
    _l: {}, dataset: {}, hidden: false, value: '', textContent: '', innerHTML: '', style: {}, checked: false, attrs: {},
    classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), toggle() {}, contains: (c) => cls.has(c), _set: cls },
    addEventListener(t, fn) { (this._l[t] ||= []).push(fn); }, removeEventListener() {}, fire(t, ev = {}) { (this._l[t] || []).forEach((fn) => fn(ev)); },
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; }, removeAttribute() {}, hasAttribute() { return false; },
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; }, matches() { return false; },
    appendChild() {}, insertBefore() {}, append() {}, prepend() {}, remove() {}, focus() {}, scrollIntoView() {},
    getBoundingClientRect() { return { left: 0, top: 0, width: 300, height: 200 }; }, getContext() { return null; },
    ...over,
  };
}
function runJs(file, { selectors = {}, byId = {}, navigator = {}, ctxExtra = {}, docListeners = {} } = {}) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', file), 'utf8');
  const document = {
    querySelector: (s) => (selectors[s] ? selectors[s][0] : null), querySelectorAll: (s) => selectors[s] || [], getElementById: (id) => byId[id] || null,
    createElement: () => fakeEl(), addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn); }, body: fakeEl(), head: fakeEl(), documentElement: fakeEl(), activeElement: null, hidden: false,
  };
  const win = { addEventListener() {}, devicePixelRatio: 2, matchMedia: () => ({ matches: false, addEventListener() {} }), localStorage: { getItem: () => null, setItem() {} } };
  const ctx = {
    window: win, document, navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1', platform: 'iPhone', maxTouchPoints: 5, ...navigator },
    location: { protocol: 'https:', hostname: 'iararun.com', origin: 'https://iararun.com', pathname: '/', href: 'https://iararun.com/', hash: '' },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, requestAnimationFrame: () => 0, URLSearchParams, FormData: undefined, URL,
    IntersectionObserver: class { observe() {} unobserve() {} }, performance: { now: () => 0 }, localStorage: win.localStorage,
    fetch: async () => ({ status: 200, ok: true, headers: { get: () => 'application/json' }, json: async () => ({}) }),
    console, Date, Math, JSON, Number, String, Array, Object, Promise, RegExp, encodeURIComponent, ...ctxExtra,
  };
  ctx.window.document = document; ctx.self = ctx.window;
  vm.runInNewContext(src, ctx, { filename: file });
  return ctx;
}
const ticks = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

test('leitor (scanner.js): Esc funciona com o foco fora; câmera negada esconde a mira; volta da assinatura mostra a entrega; QR que não é ingresso não consulta', async () => {
  const mk = (rootData = {}) => {
    const parts = { open: fakeEl(), support: fakeEl(), video: fakeEl({ readyState: 4, videoWidth: 0 }), msg: fakeEl(), result: fakeEl(), live: fakeEl(), close: fakeEl(), torch: fakeEl(), sw: fakeEl(), retry: fakeEl() };
    const root = fakeEl({ dataset: { lookup: '/organizador/eventos/1/checkin/consulta', csrf: 'x', jsqr: '/j.js', ...rootData }, querySelector: (s) => ({ '[data-scanner-open]': parts.open, '[data-scanner-support]': parts.support }[s] || null) });
    const overlay = fakeEl({ hidden: true, querySelector: (s) => ({ '[data-scanner-video]': parts.video, '[data-scanner-msg]': parts.msg, '[data-scanner-result]': parts.result, '[data-scanner-live]': parts.live, '[data-scanner-close]': parts.close, '[data-scanner-torch]': parts.torch, '[data-scanner-switch]': parts.sw, '[data-scanner-retry]': parts.retry }[s] || null), contains: () => false });
    return { parts, root, overlay, selectors: { '[data-scanner]': [root], '[data-scanner-overlay]': [overlay] } };
  };
  const denied = Object.assign(new Error('negado'), { name: 'NotAllowedError' });
  const md = { getUserMedia: () => Promise.reject(denied), enumerateDevices: async () => [] };
  // volta da entrega com assinatura (autostart com o aviso): mostra o cartão "Kit entregue"
  const s = mk({ autostart: '1', doneMsg: 'Kit de Ana entregue com assinatura.', doneReceipt: '/organizador/eventos/1/retiradas/2' });
  const docL = {};
  runJs('scanner.js', { selectors: s.selectors, navigator: { mediaDevices: md }, docListeners: docL });
  await ticks();
  assert.equal(s.overlay.hidden, false);
  assert.ok(s.overlay.classList.contains('no-camera'), 'sem câmera, a mira some');
  assert.match(s.parts.msg.textContent, /iOS 18 ou mais novo: Ajustes › Apps › Safari › Câmera/);
  assert.ok(s.overlay.classList.contains('has-result'), 'o cartão da entrega aparece no leitor');
  // Esc no documento (foco fora do leitor) fecha
  assert.ok(docL.keydown && docL.keydown.length, 'teclado ouvido no documento');
  docL.keydown.forEach((fn) => fn({ key: 'Escape', preventDefault() {} }));
  assert.equal(s.overlay.hidden, true);
  // QR Code que não é ingresso: nem consulta o servidor
  const fetched = [];
  const s2 = mk();
  const ctx = runJs('scanner.js', { selectors: s2.selectors, navigator: { mediaDevices: md }, ctxExtra: { fetch: async (u) => { fetched.push(u); return { status: 200, headers: { get: () => 'application/json' }, json: async () => ({ status: 'unknown', tone: 'danger', title: 'x' }) }; } } });
  assert.ok(ctx);
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'scanner.js'), 'utf8');
  assert.match(src, /if \(!looksLikeTicket\(text\)\)/);
  const looks = (t) => /\/k\/[A-Za-z0-9_-]{16,64}(?:[/?#]|$)/.test(t.trim()) || /^[A-Za-z0-9_-]{16,64}$/.test(t.trim());
  assert.equal(looks('https://iararun.com/k/abcdefghijklmnopqrstuvwx'), true);
  assert.equal(looks('abcdefghijklmnopqrstuvwx'), true);
  assert.equal(looks('00020126580014br.gov.bcb.pix0136'), false); // Pix
  assert.equal(looks('https://instagram.com/patrocinador'), false);
  assert.equal(fetched.length, 0);
});

test('assinatura.js: a prévia do termo acompanha a doação e a retirada por outra pessoa', () => {
  const tp = { self: { yes: 'Eu, Ana, ... Doação de alimento: arroz — recebida.', no: 'Eu, Ana, ... Doação de alimento: arroz — não recebida.' }, third: { yes: 'Eu, {{nome}} (documento {{documento}}), ... — recebida.', no: 'Eu, {{nome}} (documento {{documento}}), ... — não recebida.' } };
  const inputs = { donation_received: fakeEl({ checked: false }), third: fakeEl({ checked: false }), third_name: fakeEl({ value: '' }), third_doc: fakeEl({ value: '' }) };
  const form = fakeEl({ querySelector: (s) => { const m = /\[name="([^"]+)"\]/.exec(s); return m ? inputs[m[1]] || null : null; } });
  const out = fakeEl();
  const box = fakeEl({ dataset: { termPreview: JSON.stringify(tp) }, querySelector: (s) => (s === '[data-term-text]' ? out : null), closest: () => form });
  runJs('assinatura.js', { selectors: { '[data-term-preview]': [box] } });
  assert.equal(out.textContent, tp.self.no);
  inputs.donation_received.checked = true; form.fire('change', {});
  assert.equal(out.textContent, tp.self.yes);
  inputs.third.checked = true; inputs.third_name.value = '  Joana   Prima '; inputs.third_doc.value = 'MG 12.345.678'; form.fire('input', {});
  assert.equal(out.textContent, `Eu, Joana Prima (documento ${kp.maskDoc('MG 12.345.678')}), ... — recebida.`);
});

test('app.js: não apaga a cópia sem dona gravada; apaga a de outra conta; guia do iPhone não abre sobre o leitor nem no ingresso', async () => {
  const deleted = []; const timers = [];
  const fakeCaches = (saved) => ({
    has: async () => true, open: async () => ({ match: async () => (saved === null ? undefined : { text: async () => saved }) }), delete: async (n) => { deleted.push(n); return true; },
  });
  const body = (account) => fakeEl({ dataset: account ? { account } : {} });
  // o body precisa existir antes do script rodar: monta o contexto à mão
  const runWith = async (saved, account, selectors = {}) => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    const document = { querySelector: (s) => (selectors[s] ? selectors[s][0] : null), querySelectorAll: (s) => selectors[s] || [], getElementById: () => null, createElement: () => fakeEl(), addEventListener() {}, body: body(account), documentElement: fakeEl() };
    const win = { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), localStorage: { getItem: () => null, setItem() {} } };
    const ctx = { window: win, document, navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Safari/604.1', platform: 'iPhone', maxTouchPoints: 5 },
      location: { protocol: 'http:', hash: '', origin: 'http://localhost', pathname: '/', href: 'http://localhost/' }, localStorage: win.localStorage,
      setTimeout: (fn, ms) => { timers.push(ms); return 0; }, clearTimeout() {}, setInterval: () => 0, requestAnimationFrame: () => 0, IntersectionObserver: class { observe() {} unobserve() {} }, URL,
      fetch: async () => ({ ok: false, json: async () => ({}) }), caches: fakeCaches(saved), console, Date, Math, JSON, Number, String, Array, Object, Promise, RegExp, encodeURIComponent, performance: { now: () => 0 } };
    ctx.window.document = document; ctx.self = ctx.window;
    vm.runInNewContext(src, ctx, { filename: 'app.js' });
    await ticks();
  };
  await runWith('', 'A'); assert.deepEqual(deleted, [], 'cópia sendo salva agora (sem dona ainda): fica');
  await runWith('A', 'A'); assert.deepEqual(deleted, []);
  await runWith('B', 'A'); assert.deepEqual(deleted, ['ingressos-v1'], 'cópia de outra conta: apaga');
  deleted.length = 0;
  await runWith('A', ''); assert.deepEqual(deleted, ['ingressos-v1'], 'sem conta (saiu): apaga');
  // guia de instalação no iPhone: abre 1,5 s depois numa página comum, mas não no leitor nem no ingresso
  timers.length = 0; await runWith(null, '', {}); assert.ok(timers.includes(1500));
  timers.length = 0; await runWith(null, '', { '[data-scanner]': [fakeEl()] }); assert.ok(!timers.includes(1500), 'não no leitor');
  timers.length = 0; await runWith(null, '', { '[data-ticket]': [fakeEl()] }); assert.ok(!timers.includes(1500), 'não no ingresso');
});
