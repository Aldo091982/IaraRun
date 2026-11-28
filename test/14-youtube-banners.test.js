'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const f = require('./fixtures');
const { db } = h;
const config = require('../src/config');
const integrations = require('../src/lib/integrations');
const youtube = require('../src/lib/youtube');

const prev = { ...config.youtube };
let calls = [];
let nextApi = null; // (id) => { status, body }
const fakeFetch = async (url) => {
  calls.push(String(url));
  const id = new URL(url).searchParams.get('id');
  const r = nextApi ? nextApi(id) : { status: 200, body: { items: [] } };
  return { status: r.status, ok: r.status >= 200 && r.status < 300, type: 'basic', json: async () => r.body };
};
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);

let o, ev, admin;
before(async () => {
  await h.start();
  youtube.setFetch(fakeFetch);
  o = await f.organizer();
  ev = await f.event(o.c, { price: '0' });
  admin = new h.Client(); await h.login(admin, await h.makeAdmin()); await admin.post('/contexto', { context: 'admin' });
});
after(async () => { youtube.setFetch(null); await db.run("DELETE FROM settings WHERE \"key\"='integration:youtube'"); Object.assign(config.youtube, prev); await integrations.load(); await h.stop(); });

test('parseId aceita os formatos do YouTube e recusa o resto', () => {
  const id = 'dQw4w9WgXcQ';
  for (const u of [id, `https://www.youtube.com/watch?v=${id}&t=10s`, `youtube.com/watch?v=${id}`, `https://youtu.be/${id}?si=abc`, `https://www.youtube.com/shorts/${id}`, `https://www.youtube.com/embed/${id}`, `https://www.youtube-nocookie.com/embed/${id}`, `https://www.youtube.com/live/${id}?feature=share`, `https://m.youtube.com/watch?v=${id}`]) assert.equal(youtube.parseId(u), id, u);
  for (const u of ['', 'abc', 'https://vimeo.com/123', `https://evil.com/watch?v=${id}`, `https://youtube.com.evil.com/watch?v=${id}`, 'https://www.youtube.com/watch?v=curto', `javascript:alert(1)//youtu.be/${id}`, `https://www.youtube.com/watch?v=${id}x`,
    'https://www.youtube.com/embed/videoseries?list=PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG']) assert.equal(youtube.parseId(u), null, u);
  // playlist incorporada que aponta um vídeo: vale o vídeo
  assert.equal(youtube.parseId(`https://www.youtube.com/embed/videoseries?list=PLabc&v=${id}`), id);
});

test('organizador adiciona, ordena, remove e clona vídeos; página pública usa fachada leve', async () => {
  Object.assign(config.youtube, { enabled: 'on', apiKey: '' });
  const base = `/organizador/eventos/${ev.id}/videos`;
  let page = await o.c.get(`/organizador/eventos/${ev.id}/editar?etapa=1`);
  assert.match(page.text, /Vídeos do YouTube/);
  assert.match(page.text, /sem conferência automática/);

  const bad = await o.c.post(base, { url: 'https://vimeo.com/123' });
  assert.match(bad.text, /Endereço do YouTube inválido/);

  let r = await o.c.post(base, { url: 'https://youtu.be/AAAAAAAAAAA', title: 'Chamada oficial' });
  assert.match(r.text, /Não conseguimos conferir automaticamente/);
  assert.doesNotMatch(r.text, /YouTube Data API/, 'sem termos técnicos para o organizador');
  assert.equal(calls.length, 0, 'sem chave não consulta a API');
  await o.c.post(base, { url: 'https://www.youtube.com/shorts/BBBBBBBBBBB' });
  const dup = await o.c.post(base, { url: 'https://www.youtube.com/watch?v=BBBBBBBBBBB' });
  assert.match(dup.text, /já está no evento/);

  let list = await db.all('SELECT * FROM event_videos WHERE event_id=? ORDER BY sort, id', ev.id);
  assert.deepEqual(list.map((v) => v.youtube_id), ['AAAAAAAAAAA', 'BBBBBBBBBBB']);
  assert.equal(Number(list[0].verified), 0);
  await o.c.post(`${base}/${list[1].id}/mover`, { dir: 'up' });
  list = await db.all('SELECT * FROM event_videos WHERE event_id=? ORDER BY sort, id', ev.id);
  assert.deepEqual(list.map((v) => v.youtube_id), ['BBBBBBBBBBB', 'AAAAAAAAAAA']);

  // limite de 5
  for (const c of 'CDE') await o.c.post(base, { url: `https://youtu.be/${c.repeat(11)}` });
  const over = await o.c.post(base, { url: 'https://youtu.be/FFFFFFFFFFF' });
  assert.match(over.text, /Limite de 5 vídeos/);
  for (const c of 'CDE') { const v = await db.one('SELECT id FROM event_videos WHERE event_id=? AND youtube_id=?', ev.id, c.repeat(11)); await o.c.post(`${base}/${v.id}/remover`, {}); }
  assert.equal((await db.one('SELECT COUNT(*) n FROM event_videos WHERE event_id=?', ev.id)).n, 2);

  // outro organizador não mexe
  const o2 = await f.organizer();
  const deny = await o2.c.post(`${base}/${list[0].id}/remover`, {});
  assert.notEqual(deny.status, 200);
  assert.equal((await db.one('SELECT COUNT(*) n FROM event_videos WHERE event_id=?', ev.id)).n, 2);

  // página pública
  const anon = new h.Client();
  page = await anon.get(`/e/${ev.slug}`);
  assert.match(page.text, /class="yt-facade" href="https:\/\/www\.youtube\.com\/watch\?v=BBBBBBBBBBB" data-yt="BBBBBBBBBBB"/);
  assert.match(page.text, /https:\/\/i\.ytimg\.com\/vi\/AAAAAAAAAAA\/hqdefault\.jpg/);
  assert.match(page.text, /aria-label="Reproduzir vídeo: Chamada oficial"/);
  assert.ok(page.text.indexOf('BBBBBBBBBBB') < page.text.indexOf('AAAAAAAAAAA'), 'segue a ordem');
  assert.doesNotMatch(page.text, /<iframe/, 'player só carrega ao clicar');
  const js = await anon.get('/static/js/app.js');
  assert.match(js.text, /youtube-nocookie\.com\/embed\//);

  // clonagem copia os vídeos
  const cl = await o.c.post(`/organizador/eventos/${ev.id}/duplicar`, {});
  const nid = Number(/eventos\/(\d+)\/editar/.exec(cl.url)[1]);
  assert.deepEqual((await db.all('SELECT youtube_id, title FROM event_videos WHERE event_id=? ORDER BY sort, id', nid)).map((v) => v.youtube_id), ['BBBBBBBBBBB', 'AAAAAAAAAAA']);

  // desativado: some da página e do assistente, e não aceita novos
  Object.assign(config.youtube, { enabled: '' });
  assert.doesNotMatch((await anon.get(`/e/${ev.slug}`)).text, /yt-facade/);
  assert.doesNotMatch((await o.c.get(`/organizador/eventos/${ev.id}/editar?etapa=1`)).text, /Vídeos do YouTube/);
  assert.match((await o.c.post(base, { url: 'https://youtu.be/GGGGGGGGGGG' })).text, /desativados pela administração/);
  Object.assign(config.youtube, { enabled: 'on' });
});

test('integração YouTube: chave criptografada, conferência pela API, título automático e teste de chave', async () => {
  const r = await admin.post('/admin/integracoes/youtube', { enabled: 'on', api_key: 'AIzaChaveFalsa123' });
  assert.match(r.text, /YouTube: configuração salva/);
  const raw = (await db.one("SELECT value FROM settings WHERE \"key\"='integration:youtube'")).value;
  assert.doesNotMatch(raw, /AIzaChaveFalsa123/, 'chave criptografada no banco');
  assert.equal(config.youtube.apiKey, 'AIzaChaveFalsa123');
  const pg = await admin.get('/admin/integracoes?abrir=youtube');
  assert.match(pg.text, /Conteúdo/);
  assert.match(pg.text, /Ativo, chave configurada \(use &quot;Testar chave&quot; para conferir\)/, 'chave salva, ainda não conferida: não aparece como funcionando');
  assert.match(pg.text, /Testar chave/);
  assert.doesNotMatch(pg.text, /AIzaChaveFalsa123/);

  calls = [];
  nextApi = () => ({ status: 200, body: { items: [] } });
  let t = await admin.post('/admin/integracoes/youtube/teste', {});
  assert.match(t.text, /Chave da YouTube Data API funcionando/);
  assert.match(calls[0], /^https:\/\/www\.googleapis\.com\/youtube\/v3\/videos\?part=snippet,status&id=[A-Za-z0-9_-]{11}&key=AIzaChaveFalsa123$/);
  assert.match(t.text, /Ativo, chave conferida em/);
  nextApi = () => ({ status: 400, body: { error: { errors: [{ reason: 'keyInvalid' }] } } });
  t = await admin.post('/admin/integracoes/youtube/teste', {});
  assert.match(t.text, /Chave recusada pelo YouTube \(keyInvalid\)/);
  assert.match(t.text, /Chave recusada pelo YouTube: vídeos não conferidos/);
  assert.ok(await db.one("SELECT 1 FROM audit_log WHERE action='integration.test' AND entity_id='youtube'"));

  const base = `/organizador/eventos/${ev.id}/videos`;
  nextApi = (id) => (id === 'PRIVADO0000' ? { status: 200, body: { items: [{ id, snippet: { title: 'x' }, status: { privacyStatus: 'private' } }] } }
    : id === 'INEXISTENTE' ? { status: 200, body: { items: [] } }
      : { status: 200, body: { items: [{ id, snippet: { title: 'Percurso <oficial> 2026' }, status: { privacyStatus: 'public', embeddable: true } }] } });
  assert.match((await o.c.post(base, { url: 'https://youtu.be/PRIVADO0000' })).text, /vídeo é privado/);
  assert.match((await o.c.post(base, { url: 'https://youtu.be/INEXISTENTE' })).text, /Vídeo não encontrado/);
  const ok = await o.c.post(base, { url: 'https://www.youtube.com/live/PUBLICO0000' });
  assert.match(ok.text, /conferido no YouTube/);
  const v = await db.one('SELECT * FROM event_videos WHERE event_id=? AND youtube_id=?', ev.id, 'PUBLICO0000');
  assert.equal(v.title, 'Percurso <oficial> 2026');
  assert.equal(Number(v.verified), 1);
  const page = await new h.Client().get(`/e/${ev.slug}`);
  assert.match(page.text, /Percurso &lt;oficial&gt; 2026/, 'título escapado');

  await admin.post('/admin/integracoes/youtube', { enabled: 'on', api_key__remover: 1 });
  assert.equal(config.youtube.apiKey, '');
});

test('pedido de destaque na página inicial: organizador pede, admin aprova ou recusa, com e-mail e auditoria', async () => {
  const url = `/organizador/eventos/${ev.id}/divulgacao`;
  let page = await o.c.get(url);
  assert.match(page.text, /Pedir destaque na página inicial/);
  assert.match(page.text, /1600×600/);

  // sem imagem / sem CSRF
  assert.match((await o.c.postMultipart(`${url}/destaque`, { title: 'Destaque' })).text, /Envie a imagem do destaque/);
  const fd = new FormData(); fd.append('title', 'Forjado'); fd.append('image', new Blob([JPG], { type: 'image/jpeg' }), 'd.jpg');
  const fr = await fetch(`${(await h.start())}${url}/destaque`, { method: 'POST', headers: { cookie: o.c.cookie() }, body: fd, redirect: 'manual' });
  assert.equal(fr.status, 403);
  assert.equal((await db.one('SELECT COUNT(*) n FROM home_banner_requests WHERE event_id=?', ev.id)).n, 0);

  const r = await o.c.postMultipart(`${url}/destaque`, { title: 'Corrida da Orla', subtitle: 'Inscrições abertas', image: { buffer: JPG, type: 'image/jpeg', name: 'd.jpg' } });
  assert.match(r.text, /Pedido de destaque enviado/);
  assert.match(r.text, /Aguardando análise/);
  let q = await db.one('SELECT * FROM home_banner_requests WHERE event_id=? ORDER BY id DESC', ev.id);
  assert.equal(q.status, 'pending');
  assert.equal(q.ends_utc, ev.start_utc, 'sem fim informado: até a data do evento');
  assert.match((await o.c.postMultipart(`${url}/destaque`, { title: 'Outro', image: { buffer: JPG, type: 'image/jpeg', name: 'd.jpg' } })).text, /aguardando análise|Aguarde a resposta/);

  // organizador não acessa a decisão
  assert.notEqual((await o.c.post(`/admin/banners-pedidos/${q.id}/aprovar`, {})).status, 200);

  // recusa exige motivo
  let list = await admin.get('/admin/banners');
  assert.match(list.text, /Pedidos de destaque dos organizadores/);
  assert.match(list.text, /Corrida da Orla/);
  assert.match((await admin.post(`/admin/banners-pedidos/${q.id}/recusar`, { reason: '' })).text, /Informe o motivo/);
  await admin.post(`/admin/banners-pedidos/${q.id}/recusar`, { reason: 'Imagem com texto ilegível.' });
  q = await db.one('SELECT * FROM home_banner_requests WHERE id=?', q.id);
  assert.equal(q.status, 'rejected');
  let mail = await h.lastMailTo(o.email);
  assert.match(mail.subject, /Destaque não aprovado/);
  assert.match(mail.body, /Imagem com texto ilegível/);
  page = await o.c.get(url);
  assert.match(page.text, /Recusado/);
  assert.match(page.text, /Motivo: Imagem com texto ilegível/);
  assert.match((await admin.post(`/admin/banners-pedidos/${q.id}/aprovar`, {})).text, /já foi analisado/);

  // novo pedido e aprovação vira banner ativo com link para o evento
  await o.c.postMultipart(`${url}/destaque`, { title: 'Corrida da Orla 2', image: { buffer: h.PNG, type: 'image/png', name: 'd.png' } });
  const q2 = await db.one("SELECT * FROM home_banner_requests WHERE event_id=? AND status='pending'", ev.id);
  const ap = await admin.post(`/admin/banners-pedidos/${q2.id}/aprovar`, {});
  assert.match(ap.text, /Pedido aprovado/);
  const done = await db.one('SELECT * FROM home_banner_requests WHERE id=?', q2.id);
  assert.equal(done.status, 'approved');
  const b = await db.one('SELECT * FROM home_banners WHERE id=?', done.banner_id);
  assert.equal(b.link, `/e/${ev.slug}`);
  assert.equal(Number(b.active), 1);
  assert.equal(b.image_path, q2.image_path);
  mail = await h.lastMailTo(o.email);
  assert.match(mail.subject, /Destaque aprovado/);
  const home = await new h.Client().get('/');
  assert.match(home.text, /Corrida da Orla 2/);
  for (const a of ['home_banner_request.created', 'admin.home_banner_request.rejected', 'admin.home_banner_request.approved']) assert.ok(await db.one('SELECT 1 FROM audit_log WHERE action=?', a), a);

  // pedido que ficou pendente até depois do fim do período: não vira banner vencido
  await o.c.postMultipart(`${url}/destaque`, { title: 'Corrida da Orla 3', image: { buffer: h.PNG, type: 'image/png', name: 'd.png' } });
  const q3 = await db.one("SELECT * FROM home_banner_requests WHERE event_id=? AND status='pending'", ev.id);
  await db.run('UPDATE home_banner_requests SET ends_utc=? WHERE id=?', new Date(Date.now() - 3600e3).toISOString(), q3.id);
  const nBanners = (await db.one('SELECT COUNT(*) n FROM home_banners')).n;
  assert.match((await admin.post(`/admin/banners-pedidos/${q3.id}/aprovar`, {})).text, /período pedido já terminou/);
  // evento cancelado também não vira destaque
  await db.run("UPDATE home_banner_requests SET ends_utc=NULL WHERE id=?", q3.id);
  await db.run("UPDATE events SET status='cancelled' WHERE id=?", ev.id);
  try {
    assert.match((await admin.post(`/admin/banners-pedidos/${q3.id}/aprovar`, {})).text, /evento foi cancelado/);
    assert.equal((await db.one('SELECT COUNT(*) n FROM home_banners')).n, nBanners);
    assert.equal((await db.one('SELECT status FROM home_banner_requests WHERE id=?', q3.id)).status, 'pending');
  } finally { await db.run("UPDATE events SET status='published' WHERE id=?", ev.id); }
});
