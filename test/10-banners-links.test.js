'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const f = require('./fixtures');
const { db } = h;

before(h.start);
after(h.stop);

const BROWSER = { 'user-agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36' };
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
const meta = (text, prop) => new RegExp(`<meta (?:property|name)="${prop.replace(/[.:]/g, '\\$&')}" content="([^"]*)"`).exec(text)?.[1];

let o, ev;
before(async () => {
  await h.start();
  o = await f.organizer();
  ev = await f.event(o.c, { price: '0' });
  await o.c.post(`/organizador/eventos/${ev.id}/itens/coupon`, { code: 'AMIGO10', percent_off: 10 });
});

test('página do evento tem metatags Open Graph absolutas e usa o banner de compartilhamento', async () => {
  const anon = new h.Client();
  let page = await anon.get(`/e/${ev.slug}`);
  assert.equal(meta(page.text, 'og:title'), ev.name);
  assert.match(meta(page.text, 'og:url'), new RegExp(`^https?://[^/]+/e/${ev.slug}$`));
  assert.match(meta(page.text, 'og:image'), /^https?:\/\/[^/]+\/static\/img\/og-default\.png$/, 'sem capa nem banner: imagem padrão');
  assert.equal(meta(page.text, 'og:image:width'), '1200');
  assert.equal(meta(page.text, 'twitter:card'), 'summary_large_image');
  assert.equal(meta(page.text, 'og:locale'), 'pt_BR');
  assert.match(meta(page.text, 'og:description'), /^Uma corrida de rua de teste/);

  // WebP é recusado para o banner de compartilhamento
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(16)]);
  const bad = await o.c.postMultipart(`/organizador/eventos/${ev.id}/editar?etapa=1`, { acao: 'salvar', name: ev.name, description: ev.description, start_local: ev.start_local, timezone: ev.timezone, share_banner: { buffer: webp, type: 'image/webp', name: 'b.webp' } });
  assert.match(bad.text, /formato não aceito/);
  assert.ok(!(await db.one('SELECT share_banner_path FROM events WHERE id=?', ev.id)).share_banner_path);

  const r = await o.c.postMultipart(`/organizador/eventos/${ev.id}/editar?etapa=1`, { acao: 'salvar', name: ev.name, description: ev.description, start_local: ev.start_local, timezone: ev.timezone, share_text: 'Corrida noturna na orla com medalha exclusiva!', share_banner: { buffer: JPG, type: 'image/jpeg', name: 'banner.jpg' }, cover: { buffer: h.PNG, type: 'image/png', name: 'capa.png' } });
  assert.match(r.text, /Rascunho salvo/);
  const e2 = await db.one('SELECT * FROM events WHERE id=?', ev.id);
  assert.match(e2.share_banner_path, /\.jpg$/);
  assert.ok(e2.cover_path, 'capa também é salva (formulário multipart)');
  page = await anon.get(`/e/${ev.slug}`);
  assert.match(meta(page.text, 'og:image'), new RegExp(`^https?://[^/]+/media/${e2.share_banner_path}$`));
  assert.equal(meta(page.text, 'og:description'), 'Corrida noturna na orla com medalha exclusiva!');
  assert.match(meta((await anon.get(`/e/${ev.slug}/resultados`)).text, 'og:image'), /\/media\/.*\.jpg$/);

  const long = await o.c.postMultipart(`/organizador/eventos/${ev.id}/editar?etapa=1`, { acao: 'salvar', name: ev.name, description: ev.description, start_local: ev.start_local, timezone: ev.timezone, share_text: 'x'.repeat(201) });
  assert.match(long.text, /até 200 caracteres/);
});

test('banners da página do evento: adicionar, ordenar, remover, carrossel e clonagem', async () => {
  const base = `/organizador/eventos/${ev.id}/banners`;
  await o.c.postMultipart(base, { title: 'Patrocinadores', image: { buffer: h.PNG, type: 'image/png', name: 'a.png' } });
  await o.c.postMultipart(base, { title: 'Kit oficial', image: { buffer: JPG, type: 'image/jpeg', name: 'b.jpg' } });
  let list = await db.all('SELECT * FROM event_banners WHERE event_id=? ORDER BY sort, id', ev.id);
  assert.deepEqual(list.map((b) => b.title), ['Patrocinadores', 'Kit oficial']);
  await o.c.post(`${base}/${list[1].id}/mover`, { dir: 'up' });
  list = await db.all('SELECT * FROM event_banners WHERE event_id=? ORDER BY sort, id', ev.id);
  assert.deepEqual(list.map((b) => b.title), ['Kit oficial', 'Patrocinadores']);
  const page = await new h.Client().get(`/e/${ev.slug}`);
  assert.match(page.text, /class="carousel"[^>]*data-carousel/);
  assert.match(page.text, /aria-label="1 de 2: Kit oficial"/);
  assert.match((await o.c.get(`/organizador/eventos/${ev.id}/editar?etapa=1`)).text, /Banners da página do evento/);
  // limite de 5
  for (let i = 0; i < 3; i++) await o.c.postMultipart(base, { image: { buffer: h.PNG, type: 'image/png', name: 'c.png' } });
  const over = await o.c.postMultipart(base, { image: { buffer: h.PNG, type: 'image/png', name: 'd.png' } });
  assert.match(over.text, /Limite de 5 banners/);
  // clonagem copia banner de compartilhamento, texto e banners
  const dup = await o.c.post(`/organizador/eventos/${ev.id}/duplicar`, {});
  const nid = Number(/eventos\/(\d+)\/editar/.exec(dup.url)[1]);
  const copy = await db.one('SELECT * FROM events WHERE id=?', nid);
  assert.equal(copy.share_text, 'Corrida noturna na orla com medalha exclusiva!');
  assert.ok(copy.share_banner_path);
  assert.equal((await db.one('SELECT COUNT(*) n FROM event_banners WHERE event_id=?', nid)).n, 5);
  for (const b of (await db.all('SELECT id FROM event_banners WHERE event_id=? ORDER BY id DESC LIMIT 3', ev.id))) await o.c.post(`${base}/${b.id}/remover`, {});
  assert.equal((await db.one('SELECT COUNT(*) n FROM event_banners WHERE event_id=?', ev.id)).n, 2);
  // outro organizador não mexe nos banners
  const o2 = await f.organizer({ label: 'Outra' });
  const x = await o2.c.post(`${base}/${list[0].id}/remover`, {});
  assert.ok([403, 404].includes(x.status) || /não encontrado/i.test(x.text));
  assert.equal((await db.one('SELECT COUNT(*) n FROM event_banners WHERE event_id=?', ev.id)).n, 2);
});

test('banners da página inicial: somente administração, CRUD auditado e só os vigentes aparecem', async () => {
  // não administrador: 403
  const deny = await o.c.get('/admin/banners');
  assert.equal(deny.status, 403);
  const denyPost = await o.c.postMultipart('/admin/banners', { title: 'Invasor', image: { buffer: h.PNG, type: 'image/png', name: 'x.png' } });
  assert.equal((await db.one("SELECT COUNT(*) n FROM home_banners WHERE title='Invasor'")).n, 0, denyPost.text.slice(0, 100));

  const a = new h.Client(); await h.login(a, await h.makeAdmin()); await a.post('/contexto', { context: 'admin' });
  assert.match((await a.get('/admin')).text, /href="\/admin\/banners"/);
  const home0 = await new h.Client().get('/');
  assert.doesNotMatch(home0.text, /data-carousel/, 'sem banners, nada aparece');

  const ok = await a.postMultipart('/admin/banners', { title: 'Circuito das Mangueiras', subtitle: 'Etapa Belém', link: `/e/${ev.slug}`, button_text: 'Inscreva-se', active: 1, image: { buffer: h.PNG, type: 'image/png', name: 'h.png' } });
  assert.match(ok.text, /Banner cadastrado/);
  await a.postMultipart('/admin/banners', { title: 'Futuro', starts_local: f.future(10), active: 1, image: { buffer: h.PNG, type: 'image/png', name: 'h.png' } });
  await a.postMultipart('/admin/banners', { title: 'Inativo', image: { buffer: h.PNG, type: 'image/png', name: 'h.png' } });
  const badLink = await a.postMultipart('/admin/banners', { title: 'Link ruim', link: 'javascript:alert(1)', active: 1, image: { buffer: h.PNG, type: 'image/png', name: 'h.png' } });
  assert.match(badLink.text, /Link inválido/);
  assert.match((await a.postMultipart('/admin/banners', { title: 'Link http', link: 'http://exemplo.com', active: 1, image: { buffer: h.PNG, type: 'image/png', name: 'h.png' } })).text, /Link inválido/);
  assert.match((await a.postMultipart('/admin/banners', { title: 'Sem imagem', active: 1 })).text, /Envie a imagem/);

  let home = (await new h.Client().get('/')).text;
  assert.match(home, /Circuito das Mangueiras/);
  assert.match(home, /data-carousel/);
  assert.doesNotMatch(home, /Futuro|>Inativo</);

  const main = await db.one("SELECT * FROM home_banners WHERE title='Circuito das Mangueiras'");
  const edit = await a.postMultipart(`/admin/banners/${main.id}`, { title: 'Circuito das Mangueiras 2027', link: 'https://exemplo.com/regulamento', active: 1 });
  assert.match(edit.text, /Banner atualizado/);
  assert.equal((await db.one('SELECT image_path FROM home_banners WHERE id=?', main.id)).image_path, main.image_path, 'imagem mantida ao editar sem novo arquivo');
  await a.post(`/admin/banners/${main.id}/status`, {});
  assert.doesNotMatch((await new h.Client().get('/')).text, /Circuito das Mangueiras/);
  await a.post(`/admin/banners/${main.id}/status`, {});
  const inativo = await db.one("SELECT * FROM home_banners WHERE title='Inativo'");
  await a.post(`/admin/banners/${inativo.id}/status`, {});
  home = (await new h.Client().get('/')).text;
  assert.ok(home.indexOf('Circuito das Mangueiras 2027') < home.indexOf('>Inativo<'), 'ordem respeitada');
  for (let i = 0; i < 2; i++) await a.post(`/admin/banners/${inativo.id}/mover`, { dir: 'up' }); // passa pelo agendado e pelo principal
  home = (await new h.Client().get('/')).text;
  assert.ok(home.indexOf('Inativo') < home.indexOf('Circuito das Mangueiras 2027'), 'ordem alterada');
  await a.post(`/admin/banners/${inativo.id}/excluir`, {});
  assert.ok(!await db.one('SELECT 1 FROM home_banners WHERE id=?', inativo.id));
  // CSRF: sem token o envio é recusado
  const noCsrf = await fetch(`${(await h.start())}/admin/banners/${main.id}/excluir`, { method: 'POST', headers: { cookie: a.cookie(), 'content-type': 'application/x-www-form-urlencoded' }, body: 'x=1', redirect: 'manual' });
  assert.equal(noCsrf.status, 403);
  const acts = (await db.all("SELECT action FROM audit_log WHERE action LIKE 'admin.home_banner.%'")).map((x) => x.action);
  for (const act of ['admin.home_banner.created', 'admin.home_banner.updated', 'admin.home_banner.deactivated', 'admin.home_banner.activated', 'admin.home_banner.moved', 'admin.home_banner.deleted']) assert.ok(acts.includes(act), act);
});

test('links rápidos: criação, redirecionamento com cupom e UTM, cliques, pedido e desativação', async () => {
  const url = `/organizador/eventos/${ev.id}/divulgacao`;
  const page = await o.c.get(url);
  assert.equal(page.status, 200);
  assert.match(page.text, /Como o link aparece no WhatsApp/);
  assert.match(page.text, /Link padrão do evento/);
  assert.match(page.text, /aria-current="page">Divulgação/);
  assert.match(page.text, /https:\/\/wa\.me\/\?text=/);
  const def = await db.one('SELECT * FROM share_links WHERE event_id=? AND is_default=1', ev.id);
  assert.match(def.code, /^[23456789a-km-zA-HJ-NP-Z]{6,8}$/);
  await o.c.get(url);
  assert.equal((await db.one('SELECT COUNT(*) n FROM share_links WHERE event_id=? AND is_default=1', ev.id)).n, 1, 'link padrão criado uma vez');

  const bad = await o.c.post(url, { label: 'Cupom falso', destination: 'registration', coupon_code: 'NAOEXISTE' });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /NAOEXISTE não existe/);
  const created = await o.c.post(url, { label: 'Stories', destination: 'registration', coupon_code: 'amigo10', utm_source: 'instagram', utm_medium: 'stories', utm_campaign: 'lote1' });
  assert.match(created.text, /Link &quot;Stories&quot; criado|Link "Stories" criado/);
  await o.c.post(url, { preset: 'whatsapp' });
  assert.ok(await db.one("SELECT 1 FROM share_links WHERE event_id=? AND label='WhatsApp' AND utm_source='whatsapp'", ev.id));
  const link = await db.one("SELECT * FROM share_links WHERE event_id=? AND label='Stories'", ev.id);
  assert.equal(link.coupon_code, 'AMIGO10');

  // QR Code em PNG
  const qr = await fetch(`${await h.start()}${url}/${link.id}/qr.png`, { headers: { cookie: o.c.cookie() } });
  assert.equal(qr.headers.get('content-type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await qr.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

  // robô da rede social: recebe a prévia, não conta clique
  const bot = new h.Client();
  const rb = await bot.get(`/l/${link.code}`, { headers: { 'user-agent': 'WhatsApp/2.24.1 A' }, follow: false });
  assert.equal(rb.status, 200);
  assert.equal(meta(rb.text, 'og:title'), ev.name);
  assert.match(meta(rb.text, 'og:image'), /^https?:\/\/[^/]+\/media\//);
  assert.match(rb.text, /http-equiv="refresh" content="0;url=\/e\/[^"]+\/inscricao\?cupom=AMIGO10&amp;utm_source=instagram&amp;utm_medium=stories&amp;utm_campaign=lote1"/);
  await bot.get(`/l/${link.code}`, { headers: { 'user-agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)' }, follow: false });
  assert.equal((await db.one('SELECT clicks FROM share_links WHERE id=?', link.id)).clicks, 0);
  assert.ok(!bot.jar.share_link, 'robô não recebe cookie de origem');

  // navegador: conta uma vez em 30 minutos
  const a = await f.athlete();
  const r1 = await a.c.get(`/l/${link.code}`, { headers: BROWSER, follow: false });
  assert.match(r1.text, /location\.replace\("http[^"]+\/inscricao\?cupom=AMIGO10/);
  assert.match(r1.text, /Toque aqui se a página não abrir/);
  await a.c.get(`/l/${link.code}`, { headers: BROWSER, follow: false });
  assert.equal((await db.one('SELECT clicks FROM share_links WHERE id=?', link.id)).clicks, 1);
  assert.equal(a.c.jar.share_link, String(link.id));
  await new h.Client().get(`/l/${link.code}`, { headers: BROWSER, follow: false });
  assert.equal((await db.one('SELECT clicks FROM share_links WHERE id=?', link.id)).clicks, 2, 'outra pessoa conta');

  // checkout pré-preenche o cupom vindo do link
  const form = await a.c.get(`/e/${ev.slug}/inscricao?cupom=AMIGO10&utm_source=instagram`);
  assert.match(form.text, /name="coupon"[^>]*value="AMIGO10"/);

  // pedido grava o link de origem e conta como inscrição confirmada
  const { order } = await f.register(a, ev);
  assert.ok(order);
  assert.equal(Number(order.share_link_id), Number(link.id));
  const after1 = await o.c.get(url);
  assert.match(after1.text, /<strong>1<\/strong> inscrição\(ões\) confirmada\(s\)/);

  // desativado: 404 amigável
  await o.c.post(`${url}/${link.id}/status`, {});
  const off = await new h.Client().get(`/l/${link.code}`, { headers: BROWSER, follow: false });
  assert.equal(off.status, 404);
  assert.match(off.text, /Link indisponível/);
  await o.c.post(`${url}/${link.id}/status`, {});
  assert.equal((await new h.Client().get(`/l/${link.code}`, { headers: BROWSER, follow: false })).status, 200);
  assert.equal((await new h.Client().get('/l/naoexiste', { follow: false })).status, 404);
});

test('links rápidos: evento em rascunho dá 404, escopo do organizador e botão Compartilhar público', async () => {
  const draft = await f.event(o.c, { publish: false });
  await o.c.get(`/organizador/eventos/${draft.id}/divulgacao`);
  const dl = await db.one('SELECT * FROM share_links WHERE event_id=?', draft.id);
  assert.equal((await new h.Client().get(`/l/${dl.code}`, { headers: BROWSER, follow: false })).status, 404);

  const o2 = await f.organizer({ label: 'Rival' });
  const other = await o2.c.get(`/organizador/eventos/${ev.id}/divulgacao`);
  assert.ok([403, 404].includes(other.status), `status ${other.status}`);
  const link = await db.one('SELECT * FROM share_links WHERE event_id=? AND is_default=1', ev.id);
  const tog = await o2.c.post(`/organizador/eventos/${ev.id}/divulgacao/${link.id}/status`, {});
  assert.ok([403, 404].includes(tog.status) || /não encontrado/i.test(tog.text));
  assert.equal((await db.one('SELECT active FROM share_links WHERE id=?', link.id)).active, 1);
  const qr = await o2.c.get(`/organizador/eventos/${ev.id}/divulgacao/${link.id}/qr.png`);
  assert.ok([403, 404].includes(qr.status));
  // link de outro evento não é alterado pela rota de um evento próprio
  const own = await f.event(o2.c, { publish: false });
  const cross = await o2.c.post(`/organizador/eventos/${own.id}/divulgacao/${link.id}/status`, {});
  assert.ok(/não encontrado/i.test(cross.text) || cross.status === 404);
  assert.equal((await db.one('SELECT active FROM share_links WHERE id=?', link.id)).active, 1);

  const pub = await new h.Client().get(`/e/${ev.slug}`);
  assert.match(pub.text, /class="share-menu"/);
  assert.ok(pub.text.includes(`/l/${link.code}`), 'compartilhar usa o link curto padrão');
  assert.match(pub.text, /facebook\.com\/sharer/);
  assert.match(pub.text, /twitter\.com\/intent\/tweet/);
  assert.match(pub.text, /data-copy=/);
});
