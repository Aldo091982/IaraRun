'use strict';
/**
 * Retirada do kit: leitor de QR Code da equipe (consulta em JSON com escopo), modos de confirmação, assinatura na
 * hora (PNG conferido no servidor, arquivo privado, evidência imutável), terceiro, "atleta não pode assinar",
 * aceite do atleta no app (confirmação e contestação com chamado), comprovante, histórico, doação, CSV,
 * prazo de guarda e fumaça dos JavaScripts novos (scanner.js e assinatura.js). Tudo sem internet.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const h = require('./helpers');
const f = require('./fixtures');
const kp = require('../src/lib/kitPickup');
const { db } = h;

let base, o, ev, ev2, signed;
const ITEM = '1 kg de alimento não perecível';
before(async () => {
  base = await h.start();
  o = await f.organizer();
  ev = await f.event(o.c, { price: '0' });
  ev2 = await f.event(o.c, { price: '0' });
});
after(h.stop);

// ---------- PNG de teste (RGBA 8 bits), com o filtro de cada linha escolhido para exercitar o decodificador ----------
function png(w, hgt, paint, filterOf = () => 0) {
  const bpp = 4; const stride = w * bpp; const rows = [];
  for (let y = 0; y < hgt; y++) { const row = Buffer.alloc(stride); for (let x = 0; x < w; x++) row.set(paint(x, y), x * bpp); rows.push(row); }
  const paeth = (a, b, c) => { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
  const out = Buffer.alloc(hgt * (stride + 1));
  for (let y = 0; y < hgt; y++) {
    const ft = filterOf(y); out[y * (stride + 1)] = ft;
    const cur = rows[y]; const prev = y ? rows[y - 1] : Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0; const b = prev[i]; const c = i >= bpp ? prev[i - bpp] : 0;
      out[y * (stride + 1) + 1 + i] = (cur[i] - [0, a, b, (a + b) >> 1, paeth(a, b, c)][ft]) & 0xff;
    }
  }
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'latin1'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td)); return Buffer.concat([len, td, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(hgt, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(out)), chunk('IEND', Buffer.alloc(0))]);
}
const WHITE = [255, 255, 255, 255]; const INK = [17, 17, 17, 255];
const wave = (x, y) => (x > 60 && x < 540 && Math.abs(y - (100 + 40 * Math.sin(x / 35))) < 3 ? INK : WHITE);
const SIGNED = png(600, 200, wave);
const BLANK = png(600, 200, () => WHITE);
const RAND = crypto.randomBytes(500 * 300 * 3); // ruído não comprime: PNG acima de 300 KB
const NOISE = png(500, 300, (x, y) => { const i = (y * 500 + x) * 3; return [RAND[i], RAND[i + 1], RAND[i + 2], 255]; });
const dataUrl = (b) => `data:image/png;base64,${b.toString('base64')}`;

// ---------- auxiliares ----------
const regByCode = (code) => db.one('SELECT g.* FROM registrations g JOIN orders o ON o.id=g.order_id WHERE o.code=?', code);
async function newReg(e) {
  const a = await f.athlete();
  const { code } = await f.register(a, e);
  const g = await regByCode(code);
  assert.equal(g.status, 'confirmed');
  return { a, g };
}
async function getJson(c, url) {
  const r = await fetch(base + url, { headers: { cookie: c.cookie(), accept: 'application/json' }, redirect: 'manual' });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, json, type: r.headers.get('content-type') };
}
async function postJson(c, url, form = {}) {
  if (!c.jar.csrf) await c.get('/');
  const body = new URLSearchParams({ _csrf: decodeURIComponent(c.jar.csrf), ...form });
  const r = await fetch(base + url, { method: 'POST', body, headers: { cookie: c.cookie(), accept: 'application/json' }, redirect: 'manual' });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, json };
}
let colSeq = 0;
async function member(perms, e) {
  const c = new h.Client(); const email = `equipe-kit${++colSeq}@teste.local`;
  await h.signup(c, { name: `Equipe Kit ${colSeq}`, email });
  await o.c.post('/organizador/equipe', { email, ...perms, [`ev_${e.id}`]: 1 });
  await c.post('/contexto', { context: `org:${o.org.id}` });
  return { c, email };
}
const lookupUrl = (e, q) => `/organizador/eventos/${e.id}/checkin/consulta?q=${encodeURIComponent(q)}`;
const kitUrl = (e, g) => `/organizador/eventos/${e.id}/checkin/${g.id}/kit`;
const setMode = (e, mode) => db.run('UPDATE events SET kit_confirm_mode=? WHERE id=?', mode, e.id);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('assinatura em PNG: o servidor confere estrutura, filtros, traço e tamanho', () => {
  const ref = kp.inspectPng(SIGNED);
  assert.ok(ref.ink >= kp.SIG.minInk);
  for (const shift of [0, 1, 2, 3, 4]) assert.equal(kp.inspectPng(png(600, 200, wave, (y) => (y + shift) % 5)).ink, ref.ink, `filtros a partir de ${shift}`);
  assert.throws(() => kp.inspectPng(BLANK), /vazia ou curta demais/);
  assert.throws(() => kp.inspectPng(png(600, 200, (x, y) => (x >= 300 && x < 306 && y >= 100 && y < 106 ? INK : WHITE))), /vazia ou curta demais/); // só um ponto
  assert.throws(() => kp.inspectPng(png(600, 200, () => INK)), /não foi recebida corretamente/); // tudo escuro
  const broken = Buffer.from(SIGNED); broken[broken.length - 20] ^= 0xff; // estraga o bloco de dados (CRC não confere)
  assert.throws(() => kp.inspectPng(broken), /não foi recebida corretamente/);
  assert.throws(() => kp.inspectPng(h.PNG), /não foi recebida corretamente/); // 1×1 pixel
  assert.throws(() => kp.inspectPng(Buffer.from('GIF89a'.padEnd(80, 'x'))), /não foi recebida corretamente/);
  assert.ok(NOISE.length > kp.SIG_MAX_BYTES);
  assert.throws(() => kp.inspectPng(NOISE), /300 KB/);
  assert.throws(() => kp.decodeDataUrl('data:image/jpeg;base64,AAAA'), /não foi recebida corretamente/);
  assert.throws(() => kp.decodeDataUrl(`data:image/png;base64,${'A'.repeat(500000)}`), /300 KB/);
  assert.equal(kp.parseToken('https://iararun.com/k/abcdefghijklmnopqrstuvwx'), 'abcdefghijklmnopqrstuvwx');
  assert.equal(kp.parseToken('abcdefghijklmnopqrstuvwx'), 'abcdefghijklmnopqrstuvwx');
  assert.equal(kp.parseToken('https://exemplo.com/x'), null);
  assert.equal(kp.parseToken('<script>'), null);
  assert.equal(kp.maskDoc('MG-12.345.678'), '********678');
});

test('leitor de QR Code: consulta com escopo do evento, outro evento, código desconhecido, permissões e limite', async () => {
  kp.resetLimits();
  const { g } = await newReg(ev);
  const { g: g2 } = await newReg(ev2);
  let r = await getJson(o.c, lookupUrl(ev, `${base}/k/${g.qr_token}`));
  assert.equal(r.status, 200); assert.match(r.type, /application\/json/);
  assert.equal(r.json.status, 'ok'); assert.equal(r.json.tone, 'ok'); assert.equal(r.json.title, 'Pode entregar');
  assert.equal(r.json.person.name, g.name); assert.equal(r.json.person.bib, g.bib); assert.equal(r.json.person.kit, 'Kit Atleta'); assert.equal(r.json.person.size, 'M');
  assert.match(r.json.person.cpf, /^\*\*\*\.\d{3}\.\*\*\*-\*\*$/);
  assert.ok(!JSON.stringify(r.json).includes(g.cpf), 'CPF completo não sai na consulta');
  assert.equal(r.json.action.type, 'post'); assert.equal(r.json.action.url, kitUrl(ev, g));
  assert.equal((await getJson(o.c, lookupUrl(ev, g.qr_token))).json.status, 'ok'); // só o código
  r = await getJson(o.c, lookupUrl(ev, g2.qr_token));
  assert.equal(r.json.status, 'other_event'); assert.equal(r.json.title, 'QR Code de outro evento'); assert.equal(r.json.person, null);
  assert.ok(!JSON.stringify(r.json).includes(g2.name), 'não revela dados de outro evento');
  for (const q of ['https://exemplo.com/qualquer', 'A'.repeat(24), '']) assert.equal((await getJson(o.c, lookupUrl(ev, q))).json.status, 'unknown');
  // situação da inscrição
  await db.run("UPDATE registrations SET status='reserved' WHERE id=?", g2.id);
  assert.equal((await getJson(o.c, lookupUrl(ev2, g2.qr_token))).json.status, 'not_confirmed');
  await db.run("UPDATE registrations SET status='cancelled' WHERE id=?", g2.id);
  r = await getJson(o.c, lookupUrl(ev2, g2.qr_token));
  assert.equal(r.json.status, 'cancelled'); assert.equal(r.json.tone, 'danger'); assert.equal(r.json.action, null);
  await db.run("UPDATE registrations SET status='confirmed' WHERE id=?", g2.id);
  // outra organização: 404 · colaborador sem a função 'kits': recusado · com 'kits' só no evento autorizado
  const other = await f.organizer({ label: 'Outra' });
  r = await getJson(other.c, lookupUrl(ev, g.qr_token));
  assert.equal(r.status, 404); assert.equal(r.json.status, 'error');
  const desk = await member({ perm_registrations: 1 }, ev);
  r = await getJson(desk.c, lookupUrl(ev, g.qr_token));
  assert.equal(r.status, 403); assert.equal(r.json.status, 'error');
  const op = await member({ perm_kits: 1 }, ev);
  assert.equal((await getJson(op.c, lookupUrl(ev, g.qr_token))).json.status, 'ok');
  assert.equal((await getJson(op.c, lookupUrl(ev2, g2.qr_token))).status, 403);
  // página: botão do leitor (escondido sem JavaScript) e a busca de sempre; jsQR servido do próprio site
  const page = await op.c.get(`/organizador/eventos/${ev.id}/checkin`);
  assert.match(page.text, /data-scanner hidden/); assert.match(page.text, /Ler QR Code com a câmera/); assert.match(page.text, /\/static\/js\/scanner\.js\?v=/);
  assert.match(page.text, /class="op-search"/); assert.match(page.text, /Só registro da equipe/);
  const jsqr = await fetch(`${base}/static/vendor/jsqr/jsQR.js`);
  assert.equal(jsqr.status, 200); assert.match(await jsqr.text(), /jsQR/);
  // entrega pelo leitor (JSON): a câmera continua aberta; depois, "já entregue"
  const d = await postJson(op.c, kitUrl(ev, g), { ponto: '' });
  assert.equal(d.status, 200); assert.equal(d.json.ok, true); assert.match(d.json.message, /entregue/);
  r = await getJson(op.c, lookupUrl(ev, g.qr_token));
  assert.equal(r.json.status, 'already'); assert.equal(r.json.tone, 'warn');
  assert.match(r.json.title, /^Kit já entregue em \d{2}\/\d{2} às \d{2}:\d{2} por Equipe Kit \d+$/);
  assert.equal(r.json.pickup.receiptUrl, `/organizador/eventos/${ev.id}/retiradas/${g.id}`);
  const again = await postJson(op.c, kitUrl(ev, g), { ponto: '' });
  assert.equal(again.status, 409); assert.match(again.json.error, /JÁ ENTREGUE/);
  // presença pelo leitor
  const pres = await postJson(op.c, `/organizador/eventos/${ev.id}/checkin/${g.id}/presenca`, {});
  assert.equal(pres.json.ok, true);
  assert.equal((await getJson(op.c, lookupUrl(ev, g.qr_token))).json.checkin.at.length > 0, true);
  // varredura: muitos códigos inválidos seguidos bloqueiam a consulta do operador
  // (textos que nem têm formato de ingresso — QR Code de patrocinador, Pix — não contam: o leitor não trava)
  kp.resetLimits();
  for (let i = 0; i < kp.MISS_LIMITS[0].max + 5; i++) assert.equal((await getJson(op.c, lookupUrl(ev, i % 2 ? `https://patrocinador.com.br/promo${i}` : `pix-${i}`))).json.status, 'unknown');
  assert.equal((await getJson(op.c, lookupUrl(ev, g.qr_token))).status, 200, 'QR Codes que não são ingresso não bloqueiam o leitor');
  for (let i = 0; i < kp.MISS_LIMITS[0].max; i++) await getJson(op.c, lookupUrl(ev, `naoexiste${String(i).padStart(12, '0')}`));
  r = await getJson(op.c, lookupUrl(ev, g.qr_token));
  assert.equal(r.status, 429); assert.equal(r.json.status, 'limit');
  assert.equal((await getJson(o.c, lookupUrl(ev, g.qr_token))).status, 200, 'o limite é por operador');
  kp.resetLimits();
});

test('modo assinatura: escolha no assistente; entrega exige assinatura válida; arquivo privado; visualização auditada; registro imutável', async () => {
  const step7 = await o.c.get(`/organizador/eventos/${ev.id}/editar?etapa=7`);
  for (const m of Object.values(kp.MODES)) { assert.ok(step7.text.includes(m.label)); assert.ok(step7.text.includes(m.help)); }
  assert.match(step7.text, /name="kit_confirm_mode" value="staff" checked/);
  await o.c.post(`/organizador/eventos/${ev.id}/editar?etapa=7`, { acao: 'salvar', kit_pickup_info: 'Retirada na loja parceira, sábado das 9h às 18h.', allow_third_party_pickup: 1, support_email: 'evento@teste.local', support_phone: '(31) 98888-0000', kit_confirm_mode: 'signature' });
  assert.equal((await db.one('SELECT kit_confirm_mode FROM events WHERE id=?', ev.id)).kit_confirm_mode, 'signature');
  await o.c.post(`/organizador/eventos/${ev.id}/editar?etapa=7`, { acao: 'salvar', kit_pickup_info: 'Retirada na loja parceira.', allow_third_party_pickup: 1, support_email: 'evento@teste.local', support_phone: '(31) 98888-0000', kit_confirm_mode: 'qualquer' });
  assert.equal((await db.one('SELECT kit_confirm_mode FROM events WHERE id=?', ev.id)).kit_confirm_mode, 'signature', 'valor inválido não muda o modo');

  const { a, g } = await newReg(ev);
  const count = async () => Number((await db.one('SELECT COUNT(*) n FROM kit_pickups WHERE registration_id=?', g.id)).n);
  const sigDir = path.dirname(kp.sigPath('x.png'));
  const files = () => (fs.existsSync(sigDir) ? fs.readdirSync(sigDir).length : 0);
  const files0 = files();
  let r = await o.c.post(kitUrl(ev, g), { ponto: '' }); // formulário antigo, sem assinatura
  assert.match(r.text, /pede a assinatura de quem retira/);
  const j = await postJson(o.c, kitUrl(ev, g), { ponto: '' });
  assert.equal(j.status, 400); assert.match(j.json.error, /pede a assinatura/);
  r = await o.c.post(kitUrl(ev, g), { signature: dataUrl(BLANK), confirm_received: 1 });
  assert.match(r.text, /vazia ou curta demais/);
  r = await o.c.post(kitUrl(ev, g), { signature: 'data:image/png;base64,iVBORw0KGgo=', confirm_received: 1 });
  assert.match(r.text, /não foi recebida corretamente/);
  r = await o.c.post(kitUrl(ev, g), { signature: 'javascript:alert(1)', confirm_received: 1 });
  assert.match(r.text, /não foi recebida corretamente/);
  r = await o.c.post(kitUrl(ev, g), { signature: dataUrl(NOISE), confirm_received: 1 });
  assert.match(r.text, /300 KB/);
  r = await o.c.post(kitUrl(ev, g), { signature: dataUrl(SIGNED) });
  assert.match(r.text, /Marque &quot;Confirmo que recebi os itens acima&quot;/);
  assert.equal(await count(), 0); assert.equal(files(), files0, 'nada gravado nas tentativas recusadas');
  // a lista e o leitor levam ao passo da assinatura
  assert.ok((await o.c.get(`/organizador/eventos/${ev.id}/checkin?q=${g.bib}`)).text.includes(`/checkin/${g.id}/entrega`));
  const lk = await getJson(o.c, lookupUrl(ev, g.qr_token));
  assert.equal(lk.json.action.type, 'link'); assert.equal(lk.json.action.url, `/organizador/eventos/${ev.id}/checkin/${g.id}/entrega`);
  const step = await o.c.get(`/organizador/eventos/${ev.id}/checkin/${g.id}/entrega?leitor=1`);
  assert.equal(step.status, 200);
  assert.match(step.text, /data-signature-canvas/); assert.match(step.text, /\/static\/js\/assinatura\.js\?v=/);
  assert.match(step.text, /Confirmo que recebi os itens acima/); assert.match(step.text, /Atleta não pode assinar/); assert.match(step.text, /Retirado por outra pessoa/);
  assert.match(step.text, /Kit Atleta · camiseta M/); assert.match(step.text, /name="leitor" value="1"/);
  // assinatura válida: entrega e evidência na mesma transação
  r = await o.c.post(kitUrl(ev, g), { signature: dataUrl(SIGNED), confirm_received: 1, leitor: 1 });
  assert.match(r.text, /entregue com assinatura/); assert.match(r.url, /\/checkin\?leitor=1&entregue=\d+$/); assert.match(r.text, /data-autostart="1"/);
  assert.equal(await count(), 1); assert.equal(files(), files0 + 1);
  const s = await db.one('SELECT * FROM kit_signatures WHERE registration_id=?', g.id);
  assert.equal(s.kind, 'drawn'); assert.equal(s.signer_name, g.name); assert.equal(s.signer_is_third, 0); assert.equal(s.event_id, ev.id);
  assert.match(s.term_text, /confirmo que recebi o kit da inscrição nº/); assert.match(s.term_text, /Lei 14\.063\/2020/);
  assert.equal(JSON.parse(s.items_json).kit, 'Kit Atleta'); assert.equal(s.operator_id, (await db.one('SELECT id FROM users WHERE email=?', o.email)).id);
  assert.equal(s.file_size, SIGNED.length); assert.equal(kp.evidenceHash(s), s.evidence_sha256);
  const file = kp.sigPath(s.file_key);
  assert.ok(fs.existsSync(file));
  assert.ok(file.startsWith(path.join(h.tmp, 'private')), 'na área privada'); assert.ok(!file.startsWith(path.join(h.tmp, 'public')), 'fora da pasta pública');
  assert.match(s.file_key, /^[0-9a-f]{32}\.png$/);
  assert.deepEqual(fs.readFileSync(file), SIGNED); assert.equal(sha(fs.readFileSync(file)), s.file_sha256);
  for (const u of [`/media/${s.file_key}`, `/media/assinaturas-kit/${s.file_key}`, `/static/${s.file_key}`, `/static/assinaturas-kit/${s.file_key}`]) assert.equal((await fetch(base + u)).status, 404, u);
  const k = await db.one('SELECT * FROM kit_pickups WHERE registration_id=?', g.id);
  assert.equal(k.method, 'signature'); assert.equal(k.picked_at, s.created_at);
  // comprovante da equipe e imagem (cada visualização na auditoria)
  const rc = await o.c.get(`/organizador/eventos/${ev.id}/retiradas/${g.id}`);
  assert.equal(rc.status, 200); assert.match(rc.text, /Retirada do kit/); assert.match(rc.text, /Assinatura na hora/);
  assert.ok(rc.text.includes(s.file_sha256)); assert.ok(rc.text.includes(s.evidence_sha256));
  assert.match(rc.text, /arquivo confere/); assert.match(rc.text, /registro confere/); assert.match(rc.text, /horário de Brasília/);
  assert.ok(rc.text.includes(`/organizador/eventos/${ev.id}/retiradas/${g.id}/assinatura.png`));
  const views = async () => Number((await db.one("SELECT COUNT(*) n FROM audit_log WHERE action='kit_signature.viewed' AND entity_id=?", String(s.id))).n);
  const v0 = await views();
  const img = await fetch(`${base}/organizador/eventos/${ev.id}/retiradas/${g.id}/assinatura.png`, { headers: { cookie: o.c.cookie() } });
  assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/png'); assert.match(img.headers.get('cache-control'), /no-store/);
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), SIGNED);
  assert.equal(await views(), v0 + 1);
  const aud = await db.one("SELECT * FROM audit_log WHERE action='kit_signature.viewed' ORDER BY id DESC");
  assert.equal(aud.org_id, o.org.id); assert.equal(JSON.parse(aud.detail).by, 'staff');
  assert.equal((await fetch(`${base}/organizador/eventos/${ev.id}/retiradas/${g.id}/assinatura.png`, { redirect: 'manual' })).status, 303); // sem login
  // a equipe de inscritos (sem 'kits') vê o comprovante e a imagem, mas não registra entrega
  const desk = await member({ perm_registrations: 1 }, ev);
  assert.equal((await desk.c.get(`/organizador/eventos/${ev.id}/retiradas/${g.id}`)).status, 200);
  assert.equal((await fetch(`${base}/organizador/eventos/${ev.id}/retiradas/${g.id}/assinatura.png`, { headers: { cookie: desk.c.cookie() } })).status, 200);
  const list = await desk.c.get(`/organizador/eventos/${ev.id}/inscritos?q=${g.bib}`);
  assert.ok(list.text.includes(`/organizador/eventos/${ev.id}/retiradas/${g.id}`), 'link do comprovante na lista de inscritos');
  // registro imutável: o banco recusa alterar ou apagar
  await assert.rejects(db.run('UPDATE kit_signatures SET signer_name=? WHERE id=?', 'Outra pessoa', s.id), /não pode ser alterado/);
  await assert.rejects(db.run('DELETE FROM kit_signatures WHERE id=?', s.id), /não pode ser alterado/);
  // o passo da assinatura de quem já retirou leva ao comprovante
  const done = await o.c.get(`/organizador/eventos/${ev.id}/checkin/${g.id}/entrega`);
  assert.match(done.url, new RegExp(`/retiradas/${g.id}$`)); assert.match(done.text, /JÁ ENTREGUE/);
  signed = { a, g };
});

test('terceiro exige nome e documento (documento mascarado na tela); atleta que não pode assinar exige motivo', async () => {
  await setMode(ev, 'signature');
  const { g } = await newReg(ev);
  const sig = dataUrl(SIGNED);
  let r = await o.c.post(kitUrl(ev, g), { third: 1, third_name: '', third_doc: '', signature: sig, confirm_received: 1 });
  assert.match(r.text, /informe o nome de quem retira/);
  r = await o.c.post(kitUrl(ev, g), { third: 1, third_name: 'Maria Amiga', third_doc: '', signature: sig, confirm_received: 1 });
  assert.match(r.text, /Informe o documento de quem retira/);
  await db.run('UPDATE events SET allow_third_party_pickup=0 WHERE id=?', ev.id);
  r = await o.c.post(kitUrl(ev, g), { third: 1, third_name: 'Maria Amiga', third_doc: 'MG-12.345.678', signature: sig, confirm_received: 1 });
  assert.match(r.text, /não permite retirada por terceiros/);
  await db.run('UPDATE events SET allow_third_party_pickup=1 WHERE id=?', ev.id);
  assert.equal((await db.one('SELECT COUNT(*) n FROM kit_pickups WHERE registration_id=?', g.id)).n, 0);
  r = await o.c.post(kitUrl(ev, g), { third: 1, third_name: 'Maria Amiga', third_doc: 'MG-12.345.678', signature: sig, confirm_received: 1 });
  assert.match(r.text, /entregue com assinatura/);
  const s = await db.one('SELECT * FROM kit_signatures WHERE registration_id=?', g.id);
  assert.equal(s.signer_name, 'Maria Amiga'); assert.equal(s.signer_is_third, 1); assert.equal(s.signer_doc, 'MG-12.345.678');
  assert.match(s.term_text, /^Eu, Maria Amiga \(documento \*+678\), retirando em nome de /);
  const k = await db.one('SELECT * FROM kit_pickups WHERE registration_id=?', g.id);
  assert.equal(k.third_party_name, 'Maria Amiga'); assert.equal(k.third_party_doc, 'MG-12.345.678');
  const rc = await o.c.get(`/organizador/eventos/${ev.id}/retiradas/${g.id}`);
  assert.ok(!rc.text.includes('MG-12.345.678'), 'documento mascarado no comprovante'); assert.match(rc.text, /documento \*{8}678/);
  assert.match(rc.text, /Assinado por <strong>Maria Amiga<\/strong> \(outra pessoa/);
  // atleta não pode assinar: motivo obrigatório, entrega registrada sem arquivo
  const { g: g2 } = await newReg(ev);
  r = await o.c.post(kitUrl(ev, g2), { unable: 1, unable_reason: '' });
  assert.match(r.text, /escreva o motivo/);
  r = await o.c.post(kitUrl(ev, g2), { unable: 1, unable_reason: 'Braço imobilizado' });
  assert.match(r.text, /sem assinatura \(motivo registrado\)/);
  const s2 = await db.one('SELECT * FROM kit_signatures WHERE registration_id=?', g2.id);
  assert.equal(s2.kind, 'unable'); assert.equal(s2.unable_reason, 'Braço imobilizado'); assert.equal(s2.file_key, null);
  assert.equal((await db.one('SELECT method FROM kit_pickups WHERE registration_id=?', g2.id)).method, 'unable');
  const rc2 = await o.c.get(`/organizador/eventos/${ev.id}/retiradas/${g2.id}`);
  assert.match(rc2.text, /Entrega sem assinatura/); assert.match(rc2.text, /Braço imobilizado/); assert.match(rc2.text, /registro confere/);
  assert.equal((await fetch(`${base}/organizador/eventos/${ev.id}/retiradas/${g2.id}/assinatura.png`, { headers: { cookie: o.c.cookie() } })).status, 404);
  // no passo da assinatura, nome e documento digitados só contam com "Retirado por outra pessoa" marcado
  const { g: g3 } = await newReg(ev);
  r = await o.c.post(kitUrl(ev, g3), { third_mode: 'checkbox', third_name: 'Digitado e desmarcado', third_doc: '999', signature: sig, confirm_received: 1 });
  assert.match(r.text, /entregue com assinatura/);
  assert.equal((await db.one('SELECT third_party_name FROM kit_pickups WHERE registration_id=?', g3.id)).third_party_name, null);
  assert.equal((await db.one('SELECT signer_name, signer_is_third FROM kit_signatures WHERE registration_id=?', g3.id)).signer_is_third, 0);
});

test('aceite no app: e-mail e botões no ingresso; confirmação idempotente; contestação abre um chamado (uma vez); lembrete 1 por dia', async () => {
  await setMode(ev2, 'app');
  const { a, g } = await newReg(ev2);
  await o.c.post(kitUrl(ev2, g), { ponto: '' });
  const ack = await db.one('SELECT * FROM kit_acks WHERE registration_id=?', g.id);
  assert.equal(ack.status, 'pending'); assert.equal(ack.sends, 1);
  const mail = await db.one("SELECT * FROM outbox WHERE to_email=? AND subject LIKE 'Confirme o recebimento do seu kit%' ORDER BY id DESC", a.email);
  assert.ok(mail, 'e-mail do pedido de confirmação');
  assert.ok(mail.body.includes(`/minha-conta/ingressos/${g.id}/retirada#confirmar`)); assert.ok(mail.body.includes('#contestar'));
  assert.match(mail.body, /Kit Atleta · camiseta M/);
  const t = await a.c.get(`/minha-conta/ingressos/${g.id}`);
  assert.match(t.text, /Confirme o recebimento do seu kit/); assert.match(t.text, /Confirmo que recebi meu kit/); assert.match(t.text, /Não recebi \/ veio errado/);
  assert.match(t.text, /Kit retirado em \d{2}\/\d{2} às \d{2}:\d{2}/); assert.ok(t.text.includes(`href="/minha-conta/ingressos/${g.id}/retirada">ver comprovante`));
  assert.match((await a.c.get('/minha-conta')).text, /Confirme o recebimento do seu kit/);
  const rc = await a.c.get(`/minha-conta/ingressos/${g.id}/retirada`);
  assert.equal(rc.status, 200); assert.match(rc.text, /Aguardando o atleta confirmar/); assert.match(rc.text, /id="contestar"/);
  const b = await f.athlete();
  assert.equal((await b.c.post(`/minha-conta/ingressos/${g.id}/retirada/confirmar`, {})).status, 404);
  assert.equal((await b.c.post(`/minha-conta/ingressos/${g.id}/retirada/contestar`, { description: 'Tentando contestar o kit de outra pessoa.' })).status, 404);
  let r = await a.c.post(`/minha-conta/ingressos/${g.id}/retirada/confirmar`, {});
  assert.match(r.text, /Recebimento do kit confirmado/);
  const c1 = await db.one('SELECT * FROM kit_acks WHERE id=?', ack.id);
  assert.equal(c1.status, 'confirmed'); assert.ok(c1.answered_at); assert.equal(c1.answered_by, a.user.id); assert.ok(c1.ip);
  r = await a.c.post(`/minha-conta/ingressos/${g.id}/retirada/confirmar`, {});
  assert.match(r.text, /já estava confirmado/);
  assert.equal((await db.one('SELECT answered_at FROM kit_acks WHERE id=?', ack.id)).answered_at, c1.answered_at);
  assert.equal((await db.one("SELECT COUNT(*) n FROM kit_pickup_events WHERE registration_id=? AND kind='ack_confirmed'", g.id)).n, 1);
  r = await a.c.post(`/minha-conta/ingressos/${g.id}/retirada/contestar`, { description: 'Na verdade faltou a medalha.' });
  assert.match(r.text, /já foi confirmado/);
  assert.equal((await db.one('SELECT status FROM kit_acks WHERE id=?', ack.id)).status, 'confirmed');
  r = await o.c.post(`/organizador/eventos/${ev2.id}/retiradas/${g.id}/lembrete`, {});
  assert.match(r.text, /já respondeu/);

  // assinatura na hora e aceite no app: contestação
  await setMode(ev2, 'both');
  const { a: a2, g: g2 } = await newReg(ev2);
  r = await o.c.post(kitUrl(ev2, g2), { signature: dataUrl(SIGNED), confirm_received: 1 });
  assert.match(r.text, /entregue com assinatura/);
  assert.ok(await db.one('SELECT 1 FROM kit_signatures WHERE registration_id=?', g2.id));
  assert.equal((await db.one('SELECT status FROM kit_acks WHERE registration_id=?', g2.id)).status, 'pending');
  r = await a2.c.post(`/minha-conta/ingressos/${g2.id}/retirada/contestar`, { description: 'curto' });
  assert.match(r.text, /Conte o que aconteceu/);
  r = await a2.c.post(`/minha-conta/ingressos/${g2.id}/retirada/contestar`, { description: 'Veio a camiseta P, mas a minha é M.' });
  assert.match(r.text, /Recebemos o seu aviso/);
  const c2 = await db.one('SELECT * FROM kit_acks WHERE registration_id=?', g2.id);
  assert.equal(c2.status, 'contested'); assert.equal(c2.contest_text, 'Veio a camiseta P, mas a minha é M.'); assert.ok(c2.ticket_id);
  const tk = await db.one('SELECT * FROM support_tickets WHERE id=?', c2.ticket_id);
  assert.equal(tk.kind, 'event'); assert.equal(tk.event_id, ev2.id); assert.equal(tk.org_id, o.org.id); assert.equal(tk.user_id, a2.user.id); assert.equal(tk.status, 'open');
  assert.match(tk.body, /camiseta P/); assert.match(tk.subject, /^Kit: problema na retirada/);
  assert.ok(await db.one("SELECT 1 FROM outbox WHERE to_email='evento@teste.local' AND subject LIKE 'Problema informado na retirada do kit%'"), 'aviso ao atendimento do evento');
  r = await a2.c.post(`/minha-conta/ingressos/${g2.id}/retirada/contestar`, { description: 'Mandando o mesmo aviso de novo.' });
  assert.match(r.text, /já informou um problema/);
  r = await a2.c.post(`/minha-conta/ingressos/${g2.id}/retirada/confirmar`, {});
  assert.match(r.text, /já informou um problema/);
  assert.equal((await db.one("SELECT COUNT(*) n FROM support_tickets WHERE event_id=? AND user_id=? AND subject LIKE 'Kit:%'", ev2.id, a2.user.id)).n, 1);
  assert.match((await o.c.get(`/organizador/eventos/${ev2.id}/atendente`)).text, /camiseta P/);
  const staffRc = await o.c.get(`/organizador/eventos/${ev2.id}/retiradas/${g2.id}`);
  assert.match(staffRc.text, /Problema informado pelo atleta/); assert.ok(staffRc.text.includes(`chamado nº ${c2.ticket_id}`));
  assert.match((await o.c.get(`/organizador/eventos/${ev2.id}/checkin`)).text, /problemas informados: 1/);

  // lembrete do pendente: no máximo 1 envio por dia (o da entrega conta)
  const { a: a3, g: g3 } = await newReg(ev2);
  await o.c.post(kitUrl(ev2, g3), { signature: dataUrl(SIGNED), confirm_received: 1 });
  const remind = `/organizador/eventos/${ev2.id}/retiradas/${g3.id}/lembrete`;
  r = await o.c.post(remind, {});
  assert.match(r.text, /nas últimas 24 horas/);
  await db.run('UPDATE kit_acks SET last_sent_at=? WHERE registration_id=?', new Date(Date.now() - 25 * 3600e3).toISOString(), g3.id);
  r = await o.c.post(remind, {});
  assert.match(r.text, /Lembrete enviado/);
  assert.equal((await db.one('SELECT sends FROM kit_acks WHERE registration_id=?', g3.id)).sends, 2);
  r = await o.c.post(remind, {});
  assert.match(r.text, /nas últimas 24 horas/);
  assert.equal((await db.one("SELECT COUNT(*) n FROM outbox WHERE to_email=? AND subject LIKE 'Confirme o recebimento do seu kit%'", a3.email)).n, 2);
  const pend = await o.c.get(`/organizador/eventos/${ev2.id}/retiradas?aceite=pending`);
  assert.ok(pend.text.includes(`/retiradas/${g3.id}"`)); assert.ok(!pend.text.includes(`/retiradas/${g2.id}"`)); assert.ok(!pend.text.includes(`/retiradas/${g.id}"`));
  assert.match(pend.text, /Aceites pendentes/);
});

test('histórico: correção e doação recebida depois não alteram a assinatura; painel mostra "Doações recebidas: X de Y"', async () => {
  const { g } = signed;
  const s0 = await db.one('SELECT * FROM kit_signatures WHERE registration_id=?', g.id);
  let r = await o.c.post(`/organizador/eventos/${ev.id}/retiradas/${g.id}/correcao`, { text: 'Camiseta trocada de M para G na hora.' });
  assert.match(r.text, /Correção registrada no histórico/); assert.match(r.text, /Camiseta trocada de M para G na hora\./);
  r = await o.c.post(`/organizador/eventos/${ev.id}/retiradas/${g.id}/correcao`, { text: 'x' });
  assert.match(r.text, /Descreva a correção/);
  assert.deepEqual(await db.one('SELECT * FROM kit_signatures WHERE registration_id=?', g.id), s0, 'a assinatura não muda');
  assert.equal(sha(fs.readFileSync(kp.sigPath(s0.file_key))), s0.file_sha256);
  assert.deepEqual((await db.all('SELECT kind FROM kit_pickup_events WHERE registration_id=? ORDER BY id', g.id)).map((x) => x.kind), ['delivered', 'correction']);
  await assert.rejects(db.run("UPDATE kit_pickup_events SET data='{}' WHERE registration_id=?", g.id), /não pode ser alterado/);
  await assert.rejects(db.run('DELETE FROM kit_pickup_events WHERE registration_id=?', g.id), /não pode ser alterado/);
  const desk = await member({ perm_registrations: 1 }, ev);
  assert.equal((await desk.c.post(`/organizador/eventos/${ev.id}/retiradas/${g.id}/correcao`, { text: 'Tentativa sem a função de kits.' })).status, 403);

  // doação de alimento: "recebida?" na entrega e contagem no painel
  await setMode(ev, 'staff');
  const { g: d1 } = await newReg(ev); const { g: d2 } = await newReg(ev);
  await db.run('UPDATE registrations SET donation_item=? WHERE id IN (?,?)', ITEM, d1.id, d2.id);
  const page0 = await o.c.get(`/organizador/eventos/${ev.id}/checkin?q=${d1.bib}`);
  assert.ok(page0.text.includes(`Doação: ${ITEM} — recebida?`)); assert.match(page0.text, /Doações recebidas: 0 de 2/);
  assert.equal((await getJson(o.c, lookupUrl(ev, d1.qr_token))).json.action.donation, ITEM);
  await o.c.post(kitUrl(ev, d1), { ponto: '' }); // sem marcar: não recebida
  await o.c.post(kitUrl(ev, d2), { ponto: '', donation_received: 1 });
  assert.equal((await db.one('SELECT donation_received FROM kit_pickups WHERE registration_id=?', d1.id)).donation_received, 0);
  assert.equal(JSON.parse((await db.one('SELECT items_json FROM kit_pickups WHERE registration_id=?', d2.id)).items_json).donation.received, true);
  assert.match((await o.c.get(`/organizador/eventos/${ev.id}/checkin`)).text, /Doações recebidas: 1 de 2/);
  r = await o.c.post(`/organizador/eventos/${ev.id}/retiradas/${d1.id}/doacao`, {});
  assert.match(r.text, /Doação registrada como recebida/);
  assert.equal((await db.one('SELECT donation_received FROM kit_pickups WHERE registration_id=?', d1.id)).donation_received, 1);
  assert.match((await o.c.get(`/organizador/eventos/${ev.id}/checkin`)).text, /Doações recebidas: 2 de 2/);
  assert.match((await o.c.get(`/organizador/eventos/${ev.id}/retiradas`)).text, /Doações recebidas/);
  r = await o.c.post(`/organizador/eventos/${ev.id}/retiradas/${d1.id}/doacao`, {});
  assert.match(r.text, /já estava registrada/);
  assert.deepEqual((await db.all('SELECT kind FROM kit_pickup_events WHERE registration_id=? ORDER BY id', d1.id)).map((x) => x.kind), ['delivered', 'donation']);
});

test('CSV das retiradas: colunas, situação do aceite e proteção contra fórmulas de planilha', async () => {
  await setMode(ev, 'staff');
  const { g } = await newReg(ev);
  await o.c.post(kitUrl(ev, g), { third_name: '=HYPERLINK("http://mal.example","clique")', third_doc: '@SUM(1+1)' });
  const csv = await o.c.get(`/organizador/eventos/${ev.id}/retiradas.csv`);
  assert.equal(csv.status, 200);
  assert.match(csv.text, /Nome;Número;Modalidade;Kit;Tamanho;Data\/hora \(Brasília\);Operador;Ponto;Método;Assinou;Terceiro;Documento do terceiro;Aceite;Aceite respondido por;Doação;Doação recebida/);
  assert.ok(csv.text.includes(`"'=HYPERLINK(""http://mal.example"",""clique"")"`), 'fórmula neutralizada');
  assert.doesNotMatch(csv.text, /;=HYPERLINK/); assert.doesNotMatch(csv.text, /@SUM/);
  const signedLine = csv.text.split('\r\n').find((l) => l.startsWith(`${signed.g.name};${signed.g.bib};`));
  assert.ok(signedLine, 'linha da retirada assinada'); assert.match(signedLine, /Assinatura na hora;Sim;/);
  assert.match(csv.text, /Sem assinatura \(atleta não pôde assinar\);Não;/);
  assert.match(csv.text, new RegExp(`${ITEM};Sim`));
  const ack = await o.c.get(`/organizador/eventos/${ev2.id}/retiradas.csv`);
  assert.match(ack.text, /;Confirmado;/); assert.match(ack.text, /;Contestado;/); assert.match(ack.text, /;Pendente;/);
  assert.ok(await db.one("SELECT 1 FROM audit_log WHERE action='kit_pickups.exported' AND entity_id=?", String(ev.id)));
  const timing = await member({ perm_timing: 1 }, ev);
  assert.equal((await timing.c.get(`/organizador/eventos/${ev.id}/retiradas.csv`)).status, 403);
  assert.equal((await timing.c.get(`/organizador/eventos/${ev.id}/retiradas`)).status, 403);
});

test('comprovante do atleta: participante vê o próprio (imagem auditada); outras contas e a equipe pela área do atleta recebem 404', async () => {
  const { a, g } = signed;
  const t = await a.c.get(`/minha-conta/ingressos/${g.id}`);
  assert.match(t.text, /Kit retirado em \d{2}\/\d{2} às \d{2}:\d{2}/); assert.ok(t.text.includes(`href="/minha-conta/ingressos/${g.id}/retirada">ver comprovante`));
  assert.doesNotMatch(t.text, /Confirme o recebimento do seu kit/, 'modo só assinatura: sem pedido de aceite');
  const rc = await a.c.get(`/minha-conta/ingressos/${g.id}/retirada`);
  assert.equal(rc.status, 200);
  const s = await db.one('SELECT * FROM kit_signatures WHERE registration_id=?', g.id);
  assert.ok(rc.text.includes(s.file_sha256)); assert.ok(rc.text.includes(`/minha-conta/ingressos/${g.id}/retirada/assinatura.png`));
  assert.match(rc.text, /Camiseta trocada de M para G na hora\./, 'histórico com a correção');
  assert.match(rc.text, /Não se aplica/);
  assert.match((await a.c.get('/minha-conta')).text, /Comprovante da retirada do kit/);
  const img = await fetch(`${base}/minha-conta/ingressos/${g.id}/retirada/assinatura.png`, { headers: { cookie: a.c.cookie() } });
  assert.equal(img.status, 200); assert.deepEqual(Buffer.from(await img.arrayBuffer()), SIGNED);
  const aud = await db.one("SELECT * FROM audit_log WHERE action='kit_signature.viewed' ORDER BY id DESC");
  assert.equal(aud.user_id, a.user.id); assert.equal(aud.org_id, o.org.id); assert.equal(JSON.parse(aud.detail).by, 'athlete');
  const b = await f.athlete();
  assert.equal((await b.c.get(`/minha-conta/ingressos/${g.id}/retirada`)).status, 404);
  assert.equal((await fetch(`${base}/minha-conta/ingressos/${g.id}/retirada/assinatura.png`, { headers: { cookie: b.c.cookie() } })).status, 404);
  assert.equal((await o.c.get(`/minha-conta/ingressos/${g.id}/retirada`)).status, 404, 'a equipe usa as telas do organizador');
  const anon = await new h.Client().get(`/minha-conta/ingressos/${g.id}/retirada`, { follow: false });
  assert.equal(anon.status, 303); assert.match(anon.location, /^\/entrar/);
  const { a: c, g: notYet } = await newReg(ev);
  assert.equal((await c.c.get(`/minha-conta/ingressos/${notYet.id}/retirada`)).status, 404, 'sem retirada, sem comprovante');
  const other = await f.organizer({ label: 'Terceira' });
  assert.equal((await other.c.get(`/organizador/eventos/${ev.id}/retiradas/${g.id}`)).status, 404);
  assert.equal((await fetch(`${base}/organizador/eventos/${ev.id}/retiradas/${g.id}/assinatura.png`, { headers: { cookie: other.c.cookie() } })).status, 404);
});

test('prazo de guarda: 2 anos após o evento, assinatura, histórico e aceites são apagados; a entrega continua contada', async () => {
  const e3 = await f.event(o.c, { price: '0' });
  await setMode(e3, 'both');
  const { g } = await newReg(e3);
  await o.c.post(kitUrl(e3, g), { third: 1, third_name: 'Pessoa Autorizada', third_doc: '12345678', signature: dataUrl(SIGNED), confirm_received: 1 });
  const s = await db.one('SELECT * FROM kit_signatures WHERE registration_id=?', g.id);
  const file = kp.sigPath(s.file_key);
  assert.ok(fs.existsSync(file));
  assert.equal((await kp.purgeExpired()).events, 0, 'eventos recentes ficam');
  assert.ok(fs.existsSync(file));
  await db.run('UPDATE events SET start_utc=? WHERE id=?', new Date(Date.now() - (kp.RETENTION_DAYS + 1) * 864e5).toISOString(), e3.id);
  const out = await kp.purgeExpired();
  assert.equal(out.events, 1); assert.equal(out.files, 1);
  assert.ok(!fs.existsSync(file));
  for (const t of ['kit_signatures', 'kit_pickup_events', 'kit_acks']) assert.equal((await db.one(`SELECT COUNT(*) n FROM ${t} WHERE event_id=?`, e3.id)).n, 0, t);
  const k = await db.one('SELECT * FROM kit_pickups WHERE registration_id=?', g.id);
  assert.ok(k, 'a entrega continua registrada'); assert.equal(k.ip, null); assert.equal(k.user_agent, null); assert.equal(k.third_party_doc, null); assert.equal(k.third_party_name, null);
  assert.equal((await kp.purgeExpired()).events, 0, 'nada a apagar de novo');
  assert.ok(await db.one('SELECT 1 FROM kit_signatures WHERE registration_id=?', signed.g.id), 'outros eventos não são afetados');
});

test('Política de Privacidade explica a retirada do kit e a assinatura eletrônica', async () => {
  const p = await new h.Client().get('/legal/privacy');
  assert.match(p.text, /Retirada do kit e assinatura eletrônica/);
  assert.match(p.text, /2 anos após a data do evento/); assert.match(p.text, /Lei 14\.063\/2020/);
  assert.match(p.text, /Nenhuma imagem da câmera é enviada ao servidor/);
});

// ---------- fumaça do JavaScript do navegador (como em test/22-js-cliente.test.js) ----------
function fakeEl(over = {}) {
  const el = {
    _l: {}, dataset: {}, hidden: false, value: '', textContent: '', innerHTML: '', style: {}, width: 0, height: 0, checked: false, required: false, disabled: false,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener(t, fn) { (this._l[t] ||= []).push(fn); }, removeEventListener() {}, fire(t, ev = {}) { (this._l[t] || []).forEach((fn) => fn(ev)); },
    setAttribute() {}, getAttribute() { return null; }, removeAttribute() {}, hasAttribute() { return false; },
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; }, matches() { return false; },
    appendChild() {}, insertBefore() {}, append() {}, prepend() {}, remove() {}, focus() {}, scrollIntoView() {}, setPointerCapture() {},
    getBoundingClientRect() { return { left: 0, top: 0, width: 300, height: 200 }; },
    getContext() { return { setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillRect() {}, drawImage() {}, getImageData() { return { data: [] }; } }; },
    toDataURL() { return 'data:image/png;base64,AAAA'; },
    ...over,
  };
  return el;
}
function run(file, { selectors = {}, byId = {}, navigator = {}, window = {} } = {}) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', file), 'utf8');
  const document = {
    querySelector: (s) => (selectors[s] ? selectors[s][0] : null), querySelectorAll: (s) => selectors[s] || [],
    getElementById: (id) => byId[id] || null, createElement: () => fakeEl(), addEventListener() {}, body: fakeEl(), head: fakeEl(), documentElement: fakeEl(), activeElement: null, hidden: false,
  };
  const win = { addEventListener() {}, devicePixelRatio: 2, ...window };
  const ctx = {
    window: win, document, navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1', platform: 'iPhone', maxTouchPoints: 5, ...navigator },
    location: { protocol: 'https:', hostname: 'iararun.com', origin: 'https://iararun.com', pathname: '/', href: 'https://iararun.com/' },
    setTimeout: () => 0, clearTimeout() {}, URLSearchParams, FormData: undefined, fetch: async () => ({ status: 200, headers: { get: () => 'application/json' }, json: async () => ({}) }),
    console, Date, Math, JSON, Number, String, Array, Object, Promise, RegExp, encodeURIComponent,
  };
  ctx.window.document = document;
  vm.runInNewContext(src, ctx, { filename: file });
  return ctx;
}

test('scanner.js e assinatura.js rodam sem elementos e com elementos (sem câmera, permissão negada no iPhone, assinatura)', async () => {
  assert.doesNotThrow(() => run('scanner.js'));
  assert.doesNotThrow(() => run('assinatura.js'));
  // leitor: sem câmera no navegador, avisa e não lança
  const mk = () => {
    const parts = { open: fakeEl(), support: fakeEl(), video: fakeEl(), msg: fakeEl(), result: fakeEl(), live: fakeEl(), close: fakeEl(), torch: fakeEl(), sw: fakeEl(), retry: fakeEl() };
    const root = fakeEl({ dataset: { lookup: '/organizador/eventos/1/checkin/consulta', csrf: 'x', jsqr: '/static/vendor/jsqr/jsQR.js' }, querySelector: (s) => ({ '[data-scanner-open]': parts.open, '[data-scanner-support]': parts.support }[s] || null) });
    const overlay = fakeEl({ hidden: true, querySelector: (s) => ({ '[data-scanner-video]': parts.video, '[data-scanner-msg]': parts.msg, '[data-scanner-result]': parts.result, '[data-scanner-live]': parts.live, '[data-scanner-close]': parts.close, '[data-scanner-torch]': parts.torch, '[data-scanner-switch]': parts.sw, '[data-scanner-retry]': parts.retry }[s] || null) });
    return { parts, root, overlay, selectors: { '[data-scanner]': [root], '[data-scanner-overlay]': [overlay] } };
  };
  const s1 = mk();
  assert.doesNotThrow(() => run('scanner.js', { selectors: s1.selectors }));
  assert.equal(s1.root.hidden, false); assert.match(s1.parts.support.textContent, /não permite usar a câmera/);
  // permissão negada no iPhone: caminho Ajustes › Safari › Câmera
  const s2 = mk(); s2.root.dataset.autostart = '1';
  const denied = Object.assign(new Error('negado'), { name: 'NotAllowedError' });
  assert.doesNotThrow(() => run('scanner.js', { selectors: s2.selectors, navigator: { mediaDevices: { getUserMedia: () => Promise.reject(denied), enumerateDevices: async () => [] } } }));
  for (let i = 0; i < 5; i++) await new Promise((res) => setImmediate(res));
  assert.equal(s2.overlay.hidden, false);
  assert.match(s2.parts.msg.textContent, /Ajustes › Safari › Câmera/); assert.equal(s2.parts.retry.hidden, false);
  // assinatura: vazia é barrada; depois de assinar, o PNG vai no campo escondido
  const out = fakeEl(); const msg = fakeEl(); const canvas = fakeEl(); const toggle = fakeEl({ checked: false, getAttribute: () => 'ho-third-fields' }); const thirdBox = fakeEl({ querySelectorAll: () => [fakeEl()] });
  const form = fakeEl({ dataset: {}, querySelector: (s) => ({ '[data-signature-value]': out, '[data-signature-msg]': msg }[s] || null) });
  const pad = fakeEl({ hidden: true, closest: () => form, querySelector: (s) => ({ '[data-signature-canvas]': canvas }[s] || null) });
  assert.doesNotThrow(() => run('assinatura.js', { selectors: { '[data-signature-pad]': [pad], '[data-third-toggle]': [toggle] }, byId: { 'ho-third-fields': thirdBox } }));
  assert.equal(pad.hidden, false); assert.equal(thirdBox.hidden, true);
  let ev0 = { prevented: false, preventDefault() { this.prevented = true; }, submitter: null };
  form.fire('submit', ev0);
  assert.equal(ev0.prevented, true); assert.match(msg.textContent, /vazia ou curta demais/);
  canvas.fire('pointerdown', { button: 0, clientX: 10, clientY: 100, pointerId: 1, preventDefault() {} });
  for (let x = 20; x <= 200; x += 10) canvas.fire('pointermove', { clientX: x, clientY: 100 + (x % 30), preventDefault() {} });
  canvas.fire('pointerup', {});
  ev0 = { prevented: false, preventDefault() { this.prevented = true; }, submitter: null };
  form.fire('submit', ev0);
  assert.equal(ev0.prevented, false); assert.match(out.value, /^data:image\/png;base64,/);
});
