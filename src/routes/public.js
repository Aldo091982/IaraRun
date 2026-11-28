'use strict';
const express = require('express');
const db = require('../db');
const config = require('../config');
const { html, raw, brl, fmtDate, fmtDateTime, fmtTime, tzLabel, UF, NotFound, fmtDuration, fmtPace, json, someAsync, filterAsync } = require('../lib/util');
const { publicStatus, PUBLIC_STATUS, currentLot, counts } = require('../lib/events');
const { currentPublished, versionRows, totals, placings, RESULT_STATUS } = require('../lib/results');
const { settings } = require('../lib/core');
const { kitBlockingItem } = require('../lib/kitStock');
const { page, csrf, badge, field, empty, carousel, APP_NAME, ASSET_V } = require('../views/layout');
const share = require('../lib/share');
const { requireUser } = require('../lib/guards');
const { art, sportKey } = require('../views/sportArt');
const lotsLib = require('../lib/lots');
const maps = require('../lib/maps');
const chatWidget = (req, ev) => require('../views/aiChat').widget(req, ev); // atendente virtual (carregado sob demanda)

const r = express.Router();
const statusBadge = async (ev) => { const s = PUBLIC_STATUS[await publicStatus(ev)]; return badge(s.label, s.tone); };

const CTA = { open: ['Inscreva-se', 'go'], soon: ['Em breve', 'off'], soldout: ['Inscrições esgotadas', 'off'], closed: ['Inscrições encerradas', 'off'], completed: ['Ver resultados', 'alt'], cancelled: ['Evento cancelado', 'off'], draft: ['Rascunho', 'off'] };
/** Inscrições abertas com o lote vigente de alguma modalidade por doação de alimento. */
async function hasDonationLot(ev) {
  const mods = await db.all('SELECT id FROM modalities WHERE event_id=?', ev.id);
  return await someAsync(mods, async (m) => lotsLib.isDonation(await currentLot(ev.id, m.id)));
}
const DONATION_BADGE = 'Inscrição por doação de alimento';
async function eventCard(ev) {
  const st = await publicStatus(ev); const [label, tone] = CTA[st] || ['Ver evento', 'go'];
  const href = st === 'completed' ? `/e/${ev.slug}/resultados` : `/e/${ev.slug}`;
  const donation = st === 'open' && await hasDonationLot(ev);
  return html`<article class="event-card">
    <a href="/e/${ev.slug}" class="event-cover" style="${ev.cover_path ? `background-image:url('/media/${ev.cover_path}')` : ''}" aria-hidden="true" tabindex="-1">${ev.cover_path ? '' : html`<span class="cover-art">${raw(art(sportKey(ev.sport)))}</span><span class="cover-sport">${ev.sport || 'Corrida'}</span>`}</a>
    <div class="event-body">
      ${donation ? html`<p class="donation-tag"><span aria-hidden="true">🥫</span> ${DONATION_BADGE}</p>` : ''}
      <h3><a href="/e/${ev.slug}">${ev.name}</a>${ev.is_demo ? html` ${badge('Demo', 'info')}` : ''}</h3>
      <p class="event-when">${fmtDate(ev.start_utc, ev.timezone)} - ${fmtTime(ev.start_utc, ev.timezone)}</p>
      <p class="event-where">${ev.city} - ${ev.state}</p>
      <a class="card-cta cta-${tone}" href="${href}"><span aria-hidden="true">🎟</span> ${label}</a></div></article>`;
}

function searchPanel(q = {}) {
  return html`<form action="/eventos" class="search-panel" role="search" aria-label="Buscar eventos">
    <div class="sp-field sp-grow"><label for="sp-q">Nome do evento</label><input id="sp-q" name="q" value="${q.q || ''}" placeholder="Ex.: Corrida da Orla"></div>
    <div class="sp-field"><label for="sp-uf">Estado</label><select id="sp-uf" name="uf"><option value="">Todos</option>${UF.map((u) => html`<option ${q.uf === u ? 'selected' : ''}>${u}</option>`)}</select></div>
    <div class="sp-field"><label for="sp-de">Data inicial</label><input id="sp-de" type="date" name="de" value="${q.de || ''}"></div>
    <div class="sp-field"><label for="sp-ate">Data final</label><input id="sp-ate" type="date" name="ate" value="${q.ate || ''}"></div>
    <label class="sp-toggle"><input type="checkbox" name="abertas" value="1" ${q.abertas ? 'checked' : ''}><span class="switch" aria-hidden="true"></span>Inscrições abertas</label>
    <div class="sp-actions"><button class="btn">Buscar</button><a class="btn btn-outline" href="/eventos">Limpar</a></div></form>`;
}

/**
 * Números públicos da plataforma, calculados do banco (dados de demonstração não contam).
 * Guardados por 5 minutos para não pesar na página inicial.
 */
let statsCache = { at: 0, value: null };
async function platformStats() {
  if (statsCache.value && Date.now() - statsCache.at < 5 * 60000) return statsCache.value;
  const now = new Date().toISOString();
  const v = await db.one(`SELECT
    (SELECT COUNT(*) FROM events WHERE is_demo=0 AND status IN ('published','closed','completed') AND start_utc < ?) events_done,
    (SELECT COUNT(*) FROM organizations WHERE is_demo=0 AND status='active') organizers,
    (SELECT COUNT(*) FROM users WHERE is_demo=0 AND status='active') athletes,
    (SELECT COUNT(*) FROM registrations g JOIN events e ON e.id=g.event_id WHERE e.is_demo=0 AND g.status='confirmed') registrations`, now);
  statsCache = { at: Date.now(), value: v };
  return v;
}
platformStats.reset = () => { statsCache = { at: 0, value: null }; };
const fmtInt = (n) => Number(n || 0).toLocaleString('pt-BR');

// Cultura paraense: ilustrações próprias e textos curtos
const CULTURA = [
  ['iara', 'Iara', "A mãe-d'água dos rios amazônicos, que dá nome à plataforma. Encanta quem passa pela beira do rio.", '#1f8f8a'],
  ['boto', 'Boto-cor-de-rosa', 'Diz a lenda que, nas noites de festa, ele vira um rapaz de chapéu branco e dança até o amanhecer.', '#f08aa8'],
  ['tacaca', 'Tacacá', 'Tucupi, goma, jambu e camarão na cuia: o sabor de fim de tarde que dá energia para o próximo treino.', '#f2b705'],
  ['mangueira', 'Mangueiras', 'Os túneis verdes de Belém, a "cidade das mangueiras", fazem sombra para quem corre nas ruas.', '#1f6b3a'],
  ['acai', 'Açaí', 'Do açaizeiro para a mesa: força da floresta para atletas de verdade.', '#4a1d4f'],
];
function culturaSection() {
  return html`<section class="cultura" aria-labelledby="cultura-title"><div class="section-head"><h2 id="cultura-title">Correr no Pará tem outro sabor</h2></div>
  <p class="cultura-intro">Lendas, sabores e paisagens que inspiram cada largada.</p>
  <div class="cultura-grid">${CULTURA.map(([img, t, d, c]) => html`<article class="cultura-card" style="--c:${c}"><div class="cc-art"><img src="/static/img/para/${img}.svg" alt="" loading="lazy" width="96" height="96"></div><div class="cc-body"><h3>${t}</h3><p>${d}</p></div></article>`)}</div></section>`;
}
function statsSection(s) {
  const items = [[s.events_done, 'Eventos realizados'], [s.organizers, 'Organizadores'], [s.athletes, 'Atletas cadastrados'], [s.registrations, 'Inscrições realizadas']];
  if (!items.some(([n]) => n > 0)) return ''; // plataforma recém-aberta: a seção aparece com o primeiro número
  return html`<section class="stats-band" aria-labelledby="stats-title">
    <h2 id="stats-title">Nossa história em números</h2>
    <p>Cada prova realizada, cada organizador e cada atleta que cruza a linha de chegada aumenta esses números.</p>
    <div class="stats-grid">${items.map(([n, label]) => html`<div class="stat"><strong data-count="${n}">${n > 0 ? '+' : ''}${fmtInt(n)}</strong><span>${label}</span></div>`)}</div>
  </section>`;
}

/** Banners ativos e vigentes da página inicial (cadastrados pela administração). */
async function homeBanners() {
  const now = new Date().toISOString();
  const rows = await db.all('SELECT * FROM home_banners WHERE active=1 AND (starts_utc IS NULL OR starts_utc<=?) AND (ends_utc IS NULL OR ends_utc>?) ORDER BY sort, id LIMIT 10', now, now);
  return carousel(rows.map((b) => ({ src: `/media/${b.image_path}`, title: b.title, subtitle: b.subtitle, href: b.link, button: b.button_text || (b.link ? 'Saiba mais' : '') })), { label: 'Destaques', id: 'destaques' });
}

r.get('/', async (req, res) => {
  const evs = await db.all("SELECT * FROM events WHERE status='published' AND start_utc > ? ORDER BY start_utc LIMIT 12", new Date().toISOString());
  const stats = await platformStats();
  res.page({ title: null, description: 'Encontre corridas e eventos esportivos, inscreva-se e acompanhe seus resultados.', body: html`
  <section class="hero"><div class="hero-figure hero-runner mascote" aria-hidden="true"><span class="run-lines"></span><picture><source type="image/webp" srcset="/static/img/mascote/corredor.webp?v=${ASSET_V}"><img src="/static/img/mascote/corredor.png?v=${ASSET_V}" alt="" width="730" height="900"></picture><span class="run-shadow"></span></div><div class="hero-in"><h1>Sua próxima largada começa aqui</h1><p>Provas de corrida, ciclismo, triathlon e trail com inscrições abertas — com o calor, as lendas e os sabores do Pará. Escolha a sua e vá além do seu limite.</p></div></section>
  ${searchPanel()}
  ${await homeBanners()}
  <nav class="sport-strip" aria-label="Modalidades">${[['run', 'Corrida', 'Corrida de rua'], ['trail', 'Trail', 'Trail'], ['bike', 'Ciclismo', 'Ciclismo'], ['swim', 'Triathlon', 'Triathlon'], ['medal', 'Resultados', null]].map(([k, l, m]) => html`<a class="sport-chip" href="${m ? `/eventos?modalidade=${encodeURIComponent(m)}` : '/minha-conta/historico'}"><span class="chip-art" aria-hidden="true">${raw(art(k))}</span>${l}</a>`)}</nav>
  <section class="free-band" aria-labelledby="free-title"><div class="free-band-in"><h2 id="free-title">Cadastro gratuito na plataforma</h2><p>Criar sua conta no IaraRun não custa nada. O valor de cada inscrição é definido pelo evento e pela empresa organizadora:</p><ul class="free-types"><li><strong>Gratuito</strong><span>inscrição sem custo</span></li><li><strong>Doação de alimento</strong><span>por exemplo, 1 kg de alimento na retirada do kit</span></li><li><strong>Taxa de inscrição</strong><span>valor conforme o evento e o organizador</span></li></ul></div></section>
  <section><div class="section-head"><h2>Próximos eventos</h2><a href="/eventos">Ver todos</a></div>
  <div class="grid grid-events">${evs.length ? await Promise.all(evs.map(eventCard)) : empty('Nenhum evento publicado ainda.')}</div></section>
  ${statsSection(stats)}
  ${culturaSection()}
  <section class="org-strip"><div><h2>Organiza eventos?</h2><p>Cadastre sua empresa e publique sua prova sozinho, em poucos passos.</p></div><a class="btn btn-lg" href="/organizadores">Quero organizar</a></section>` });
});

r.get('/eventos', async (req, res) => {
  const q = req.query; const where = ["e.status IN ('published','closed','completed','cancelled')"]; const p = [];
  if (q.q) { where.push('(e.name ILIKE ? OR e.city ILIKE ?)'); p.push(`%${q.q}%`, `%${q.q}%`); }
  if (q.uf) { where.push('e.state=?'); p.push(q.uf); }
  if (q.cidade) { where.push('e.city ILIKE ?'); p.push(`%${q.cidade}%`); }
  if (q.modalidade) { where.push('e.sport=?'); p.push(q.modalidade); }
  if (q.de) { where.push('e.start_utc>=?'); p.push(q.de); }
  if (q.ate) { where.push('e.start_utc<=?'); p.push(q.ate + 'T23:59:59Z'); }
  if (q.dist) { const [a, b] = String(q.dist).split('-').map(Number); where.push('EXISTS (SELECT 1 FROM modalities m WHERE m.event_id=e.id AND m.distance_km>=? AND m.distance_km<=?)'); p.push(a || 0, b || 1000); }
  if (!q.passados) { where.push('e.start_utc>=?'); p.push(new Date(Date.now() - 864e5).toISOString()); }
  let evs = await db.all(`SELECT e.* FROM events e WHERE ${where.join(' AND ')} ORDER BY e.start_utc LIMIT 60`, ...p);
  if (q.abertas) evs = await filterAsync(evs, async (e) => await publicStatus(e) === 'open');
  const sports = (await db.all("SELECT DISTINCT sport FROM events WHERE status<>'draft' ORDER BY sport")).map((s) => s.sport);
  res.page({ title: 'Eventos', wide: true, body: html`<h1>Eventos</h1>${searchPanel(q)}
  <details class="more-filters" ${q.cidade || q.modalidade || q.dist || q.passados ? 'open' : ''}><summary>Mais filtros</summary>
  <form class="filters card" role="search" aria-label="Filtrar eventos">
    ${field('q', 'Nome ou cidade', { value: q.q })}${field('uf', 'Estado', { value: q.uf, options: [['', 'Todos'], ...UF] })}
    ${field('cidade', 'Cidade', { value: q.cidade })}${field('modalidade', 'Modalidade', { value: q.modalidade, options: [['', 'Todas'], ...sports] })}
    ${field('dist', 'Distância', { value: q.dist, options: [['', 'Todas'], ['0-5', 'Até 5 km'], ['5.01-10', '5 a 10 km'], ['10.01-21.1', '10 a 21 km'], ['21.1-42.2', 'Meia a maratona'], ['42.3-1000', 'Ultra']] })}
    ${field('de', 'De', { type: 'date', value: q.de })}${field('ate', 'Até', { type: 'date', value: q.ate })}
    ${field('passados', 'Incluir eventos passados', { type: 'checkbox', value: q.passados })}
    ${q.abertas ? html`<input type="hidden" name="abertas" value="1">` : ''}<div class="filters-actions"><button class="btn">Filtrar</button> <a href="/eventos">Limpar</a></div></form></details>
  <p class="muted" aria-live="polite">${evs.length} evento(s) encontrado(s).</p>
  <div class="grid">${evs.length ? await Promise.all(evs.map(eventCard)) : empty('Nenhum evento corresponde aos filtros. Tente ampliar a busca.')}</div>` });
});

/* ---------- Mapas (src/lib/maps.js, public/js/mapa.js) ----------
 * Nada de terceiros carrega com a página: o Leaflet (do próprio site) e os blocos do OpenStreetMap só vêm quando a
 * pessoa toca em "Mostrar mapa" ou "Ver percurso". Sem JavaScript, os botões do mapa ficam escondidos e os links
 * "Como chegar", "Baixar GPX" e o link do percurso continuam funcionando. */
function mapFacade({ kind, title, button, lat, lng, src }) {
  return html`<div class="map-facade" data-map="${kind}" ${lat != null ? raw(`data-lat="${maps.fmtCoord(lat)}" data-lng="${maps.fmtCoord(lng)}"`) : ''} ${src ? html`data-route-src="${src}"` : ''} data-map-title="${title}" data-leaflet="/static/vendor/leaflet/leaflet.js?v=${ASSET_V}" data-leaflet-css="/static/vendor/leaflet/leaflet.css?v=${ASSET_V}">
    <button type="button" class="btn btn-sm map-show" data-map-show hidden aria-expanded="false">${button}</button>
    <div class="map-canvas" data-map-canvas hidden role="region" aria-label="${title}"></div>
    <p class="hint map-note" data-map-note hidden>O mapa vem do OpenStreetMap e só é carregado quando você toca no botão.</p></div>`;
}
function placeCard(ev) {
  const dirs = maps.directions(ev);
  if (!dirs.length) return '';
  const where = [ev.address, [ev.city, ev.state].filter(Boolean).join('/')].filter(Boolean).join(', ');
  return html`<div class="place-card" id="local">
    <div class="place-head"><span class="place-pin" aria-hidden="true">📍</span><div><h3>${ev.venue || 'Local do evento'}</h3><p>${where}</p></div></div>
    ${maps.hasCoords(ev) ? mapFacade({ kind: 'venue', lat: ev.venue_lat, lng: ev.venue_lng, title: `Mapa do local: ${ev.venue || where}`, button: 'Mostrar mapa' }) : ''}
    <p class="directions-title">Como chegar</p>
    <div class="directions">${dirs.map((d) => html`<a class="btn btn-ghost btn-sm dir-${d.key}" href="${d.href}" target="_blank" rel="noopener" aria-label="Como chegar pelo ${d.label} (abre em outra aba)">${d.label}</a>`)}</div></div>`;
}
function modalityRoute(ev, m, rt) {
  const link = maps.safeHref(m.route_url);
  if (!rt && !link) return '';
  const base = `/e/${ev.slug}/modalidades/${m.id}`;
  return html`<div class="mod-route">
    ${rt ? html`<p class="muted">Percurso de ${maps.fmtKm(rt.distance_m)} km calculado pelo traçado${rt.ascent_m ? `, com ${Math.round(rt.ascent_m)} m de subida acumulada` : ''}.</p>
    ${mapFacade({ kind: 'route', src: `${base}/percurso.json`, title: `Percurso — ${m.name}`, button: 'Ver percurso' })}` : ''}
    <div class="route-links">${rt ? html`<a class="btn btn-ghost btn-sm" href="${base}/percurso.gpx" download aria-label="Baixar o percurso de ${m.name} em GPX">Baixar GPX</a>` : ''}${link ? html`<a class="btn btn-ghost btn-sm" href="${link}" target="_blank" rel="noopener nofollow">${maps.routeLinkLabel(link)}</a>` : ''}</div></div>`;
}

async function loadPublicEvent(req) {
  const ev = await db.one('SELECT * FROM events WHERE slug=?', req.params.slug);
  if (!ev) throw new NotFound('Evento não encontrado.');
  if (ev.status === 'draft') {
    const isMember = req.user && await db.one('SELECT 1 FROM org_members WHERE org_id=? AND user_id=?', ev.org_id, req.user.id);
    if (!isMember) throw new NotFound('Evento não encontrado.');
  }
  return ev;
}

r.get('/e/:slug', async (req, res) => {
  const ev = await loadPublicEvent(req);
  const org = await db.one('SELECT trade_name, legal_name, logo_path, website, support_email, support_phone, bio, status FROM organizations WHERE id=?', ev.org_id);
  const mods = await db.all('SELECT * FROM modalities WHERE event_id=? ORDER BY sort,id', ev.id);
  const lots = await db.all('SELECT l.*, m.name modality_name FROM lots l LEFT JOIN modalities m ON m.id=l.modality_id WHERE l.event_id=? ORDER BY l.sort, l.id', ev.id);
  const kits = await db.all('SELECT * FROM kits WHERE event_id=?', ev.id);
  const cats = await db.all('SELECT * FROM categories WHERE event_id=?', ev.id);
  const products = await db.all('SELECT * FROM products WHERE event_id=? AND active=1', ev.id);
  const st = await publicStatus(ev);
  const fav = req.user && await db.one('SELECT 1 FROM favorites WHERE user_id=? AND event_id=?', req.user.id, ev.id);
  const url = `${config.baseUrl}/e/${ev.slug}`;
  const now = new Date().toISOString();
  const published = await currentPublished(ev.id);
  const banners = await db.all('SELECT * FROM event_banners WHERE event_id=? ORDER BY sort, id', ev.id);
  const yt = require('../lib/youtube');
  const videos = yt.enabled() ? await db.all('SELECT * FROM event_videos WHERE event_id=? ORDER BY sort, id', ev.id) : [];
  const link = ev.status !== 'draft' ? await share.defaultLink(ev, null) : null;
  const shareUrl = link ? share.shortUrl(link) : url;
  const coupon = typeof req.query.cupom === 'string' ? req.query.cupom.slice(0, 40) : '';
  const regHref = `/e/${ev.slug}/inscricao${coupon ? `?cupom=${encodeURIComponent(coupon)}` : ''}`;
  // Evento pago cuja organização ainda não tem conta pronta para receber: avisa antes da inscrição
  const faq = require('../lib/eventFacts').faqOf(ev);
  const payBlocked = st === 'open' && await require('../lib/events').isPaidEvent(ev.id)
    && !(await require('../lib/receiving').checkoutOptions(await db.one('SELECT * FROM organizations WHERE id=?', ev.org_id))).methods.length;
  const routes = new Map((await db.all('SELECT modality_id, point_count, distance_m, ascent_m FROM modality_routes WHERE event_id=?', ev.id)).map((x) => [Number(x.modality_id), x]));
  const hasDirections = maps.directions(ev).length > 0;
  const routeUrl = maps.safeHref(ev.route_url);
  res.page({ title: ev.name, ...share.eventMeta(ev), wide: true, scripts: maps.hasCoords(ev) || routes.size ? ['/static/js/mapa.js'] : [], body: html`
  ${ev.status === 'draft' ? raw('<div class="alert alert-warn">Prévia de rascunho privado — visível apenas para a equipe do organizador.</div>') : ''}
  ${ev.is_demo ? raw('<div class="alert alert-info">Evento fictício de demonstração.</div>') : ''}
  <section class="event-hero" style="${ev.cover_path ? `--cover:url('/media/${ev.cover_path}')` : ''}"><div>
    ${await statusBadge(ev)}${st === 'open' && await hasDonationLot(ev) ? html` ${badge(DONATION_BADGE, 'info')}` : ''}<h1>${ev.name}</h1>
    <p class="lead">${fmtDate(ev.start_utc, ev.timezone)} · largada ${fmtTime(ev.start_utc, ev.timezone)} (horário de ${tzLabel(ev.timezone)})</p>
    <p>${ev.venue ? `${ev.venue} — ` : ''}${ev.address}, ${ev.city}/${ev.state}${hasDirections ? html` · <a class="hero-link" href="#local">${maps.hasCoords(ev) ? 'Ver no mapa e como chegar' : 'Como chegar'}</a>` : ''}</p>
    <div class="actions">${st === 'open' ? html`<a class="btn btn-lg" href="${regHref}">Inscrever-se</a>` : ''}
      ${published ? html`<a class="btn btn-ghost" href="/e/${ev.slug}/resultados">Resultados</a>` : ''}
      ${req.user ? html`<form method="post" action="/e/${ev.slug}/favorito" class="inline">${csrf(req)}<button class="btn btn-ghost" aria-pressed="${fav ? 'true' : 'false'}">${fav ? '★ Favorito' : '☆ Favoritar'}</button></form>` : html`<a class="btn btn-ghost" href="/entrar?volta=/e/${ev.slug}">☆ Favoritar</a>`}
      ${shareMenu(ev, shareUrl)}
      <a class="btn btn-ghost" href="/e/${ev.slug}/calendario.ics">Adicionar à agenda</a></div>
    ${payBlocked ? html`<p class="alert alert-warn" role="status"><strong>${require('../lib/receiving').ATHLETE_BLOCKED}</strong> O organizador está concluindo a configuração do recebimento; volte em breve.</p>` : ''}</div></section>
  ${carousel(banners.map((b) => ({ src: `/media/${b.image_path}`, title: b.title, alt: b.title || `Banner de ${ev.name}` })), { label: `Banners de ${ev.name}`, id: 'banners-evento' })}
  <div class="cols"><div class="col-main">
    <section class="card"><h2>Sobre o evento</h2><div class="prose">${raw(paragraphs(ev.description))}</div></section>
    ${videos.length ? html`<section class="card" id="videos"><h2>Vídeos</h2><div class="video-grid">${videos.map((v, i) => { const label = v.title || `${i + 1} de ${videos.length}, ${ev.name}`; return html`<figure class="video"><a class="yt-facade" href="${yt.watchUrl(v.youtube_id)}" data-yt="${v.youtube_id}" data-yt-title="${v.title || `Vídeo ${i + 1} de ${videos.length}, ${ev.name}`}" rel="noopener" target="_blank" aria-label="Reproduzir vídeo: ${label}"><img src="${yt.thumb(v.youtube_id)}" alt="" loading="lazy" decoding="async" width="480" height="360"><span class="yt-play" aria-hidden="true"></span></a>${v.title ? html`<figcaption>${v.title}</figcaption>` : ''}</figure>`; })}</div></section>` : ''}
    <section class="card" id="percurso"><h2>Modalidades e percurso</h2>${placeCard(ev)}
      ${await Promise.all(mods.map(async (m) => html`<div class="mod-item"><p><strong>${m.name}</strong>${m.distance_km ? ` — ${String(m.distance_km).replace('.', ',')} km` : ''}${m.start_time ? ` · largada ${m.start_time}` : ''}${m.capacity ? ` · ${Math.max(0, m.capacity - await counts.modality(m.id))} vagas restantes de ${m.capacity}` : ''}</p>${modalityRoute(ev, m, routes.get(Number(m.id)))}</div>`))}
      ${ev.route_info ? html`<div class="prose">${raw(paragraphs(ev.route_info))}</div>` : ''}${routeUrl ? html`<p><a href="${routeUrl}" rel="noopener nofollow" target="_blank">Ver mapa do percurso</a></p>` : ''}
      ${cats.length ? html`<h3>Categorias</h3><p>${cats.map((c) => c.name).join(' · ')}</p>` : ''}</section>
    <section class="card"><h2>Lotes e preços</h2>${lots.length ? html`<div class="table-wrap"><table><thead><tr><th>Lote</th><th>Modalidade</th><th>Preço</th><th>Período</th><th>Situação</th></tr></thead><tbody>
      ${await Promise.all(lots.map(async (l) => { const cur = await someAsync(mods, async (m) => (await currentLot(ev.id, m.id))?.id === l.id); const ended = (l.ends_utc && l.ends_utc <= now) || (l.quantity != null && await counts.lot(l.id) >= l.quantity); return html`<tr><td>${l.name}</td><td>${l.modality_name || 'Todas'}</td><td>${lotsLib.priceLabel(l)}</td><td>${l.starts_utc ? fmtDateTime(l.starts_utc, ev.timezone) : 'Imediato'} – ${l.ends_utc ? fmtDateTime(l.ends_utc, ev.timezone) : 'até esgotar'}</td><td>${cur ? badge('Vigente', 'ok') : ended ? badge('Encerrado', 'muted') : badge('Futuro', 'info')}</td></tr>`; }))}</tbody></table></div>
      ${lots.some(lotsLib.isDonation) ? html`<p class="muted">Inscrição por doação: não há pagamento. Leve o item indicado no dia da retirada do kit; ele é conferido pela equipe do evento.</p>` : ''}
      ${ev.fee_percent > 0 && ev.fee_payer === 'athlete' ? html`<p class="muted">Taxa de serviço de ${String(ev.fee_percent).replace('.', ',')}% acrescida no pagamento.</p>` : ''}` : empty('Preços ainda não divulgados.')}</section>
    ${kits.length ? html`<section class="card"><h2>Kits</h2>${await Promise.all(kits.map(async (k) => html`<h3>${k.name}${k.extra_price_cents ? ` (+ ${brl(k.extra_price_cents)})` : ''}${await kitBlockingItem(k.id) ? ' (esgotado)' : ''}</h3><p>${k.description}</p>${await (async () => { const its = await db.all('SELECT name FROM kit_items WHERE kit_id=? ORDER BY sort, id', k.id); return its.length ? html`<p class="muted">Itens: ${its.map((x) => x.name).join(', ')}</p>` : ''; })()}${k.has_shirt ? html`<p class="muted">Camiseta: ${(await db.all('SELECT size FROM kit_sizes WHERE kit_id=? ORDER BY id', k.id)).map((s) => s.size).join(', ')}</p>` : ''}`))}
      ${products.length ? html`<h3>Produtos extras</h3><p>${products.map((p) => `${p.name} (${brl(p.price_cents)})`).join(' · ')}</p>` : ''}</section>` : ''}
    <section class="card"><h2>Retirada do kit</h2><div class="prose">${raw(paragraphs(ev.kit_pickup_info || 'A divulgar.'))}</div></section>
    ${faq.length ? html`<section class="card faq" id="perguntas-frequentes"><h2>Perguntas frequentes</h2>${faq.map((x) => html`<details class="faq-item"><summary>${x.q}</summary><div class="prose">${raw(paragraphs(x.a))}</div></details>`)}</section>` : ''}
    <section class="card"><h2>Regulamento</h2><details><summary>Ler regulamento completo (versão ${ev.regulation_version})</summary><div class="prose">${raw(paragraphs(ev.regulation))}</div></details>
      <h3>Alterações e cancelamento</h3><div class="prose">${raw(paragraphs(ev.change_policy || ''))}${raw(paragraphs(ev.cancel_policy || ''))}</div></section>
  </div><aside class="col-side">
    <section class="card"><h2>Organização</h2>${org.logo_path ? html`<img src="/media/${org.logo_path}" alt="Logomarca de ${org.trade_name}" class="org-logo">` : ''}<p><strong>${org.trade_name || org.legal_name}</strong></p>${org.bio ? html`<p>${org.bio}</p>` : ''}${org.website ? html`<p><a href="${org.website}" rel="noopener" target="_blank">Site oficial</a></p>` : ''}</section>
    <section class="card"><h2>Atendimento</h2><p>E-mail: <a href="mailto:${ev.support_email || org.support_email}">${ev.support_email || org.support_email}</a></p><p>Telefone: ${ev.support_phone || org.support_phone}</p></section>
    ${org?.status === 'active' ? chatWidget(req, ev) : ''}
  </aside></div>` });
});
/** Traçado limpo de uma modalidade (mesma visibilidade da página do evento: rascunho só para a equipe). */
async function routeOf(req) {
  const ev = await loadPublicEvent(req);
  const m = await db.one('SELECT * FROM modalities WHERE id=? AND event_id=?', Number(req.params.mid) || 0, ev.id);
  const rt = m && await db.one('SELECT * FROM modality_routes WHERE modality_id=? AND event_id=?', m.id, ev.id);
  if (!rt) throw new NotFound('Percurso não encontrado.');
  return { ev, m, rt, points: json(rt.points, []), cache: ev.status === 'draft' ? 'private, no-store' : 'public, max-age=300' };
}
r.get('/e/:slug/modalidades/:mid/percurso.json', async (req, res) => {
  const { m, rt, points, cache } = await routeOf(req);
  res.set('Cache-Control', cache).json({ name: m.name, distance_m: rt.distance_m, ascent_m: rt.ascent_m, points: points.map((p) => [p[0], p[1]]) });
});
r.get('/e/:slug/modalidades/:mid/percurso.gpx', async (req, res) => {
  const { ev, m, points, cache } = await routeOf(req);
  res.attachment(`${ev.slug}-${require('../lib/util').slugify(m.name) || 'percurso'}.gpx`).type('application/gpx+xml').set('Cache-Control', cache)
    .send(maps.buildGpx({ name: `${ev.name} — ${m.name}`, points }));
});

/** Botão Compartilhar: nativo do celular quando houver; senão, menu com redes e copiar link. */
function shareMenu(ev, url) {
  const text = share.shortText(ev, 140);
  return html`<details class="share-menu"><summary class="btn btn-ghost">Compartilhar</summary><div class="share-menu-box" role="group" aria-label="Compartilhar evento">
    <button type="button" class="share-opt" data-share="${url}" data-title="${ev.name}" data-text="${text}" hidden>Compartilhar pelo celular</button>
    ${share.shareTargets(url, ev.name, text).filter(([k]) => ['whatsapp', 'facebook', 'x', 'telegram'].includes(k)).map(([k, l, href]) => html`<a class="share-opt share-${k}" href="${href}" rel="noopener" target="_blank">${l}</a>`)}
    <button type="button" class="share-opt" data-copy="${url}">Copiar link</button><input class="share-url" value="${url}" readonly aria-label="Link do evento" onfocus="this.select()"></div></details>`;
}
const paragraphs = (t) => String(t || '').split(/\n{2,}|\r\n\r\n/).map((p) => `<p>${require('../lib/util').esc(p).replace(/\n/g, '<br>')}</p>`).join('');

r.post('/e/:slug/favorito', requireUser, async (req, res) => {
  const ev = await loadPublicEvent(req);
  if (await db.one('SELECT 1 FROM favorites WHERE user_id=? AND event_id=?', req.user.id, ev.id)) await db.run('DELETE FROM favorites WHERE user_id=? AND event_id=?', req.user.id, ev.id);
  else await db.run('INSERT INTO favorites(user_id,event_id) VALUES(?,?)', req.user.id, ev.id);
  res.redirect(303, `/e/${ev.slug}`);
});

const icsDate = (iso) => iso.replace(/[-:]/g, '').replace(/\.\d{3}/, '');
function ics(evs) {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:-//${APP_NAME}//PT-BR`, ...evs.flatMap((e) => ['BEGIN:VEVENT', `UID:evento-${e.id}@${APP_NAME.toLowerCase()}`, `DTSTAMP:${icsDate(new Date().toISOString())}`, `DTSTART:${icsDate(e.start_utc)}`, `DTEND:${icsDate(new Date(new Date(e.start_utc).getTime() + 3 * 3600e3).toISOString())}`, `SUMMARY:${e.name.replace(/[,;]/g, ' ')}`, `LOCATION:${(e.address + ' ' + e.city + '/' + e.state).replace(/[,;]/g, ' ')}`, `URL:${config.baseUrl}/e/${e.slug}`, 'BEGIN:VALARM', 'TRIGGER:-P1D', 'ACTION:DISPLAY', 'DESCRIPTION:Lembrete de prova', 'END:VALARM', 'END:VEVENT']), 'END:VCALENDAR'].join('\r\n');
}
r.get('/e/:slug/calendario.ics', async (req, res) => { const ev = await loadPublicEvent(req); res.type('text/calendar').attachment(`${ev.slug}.ics`).send(ics([ev])); });
r.get('/minha-agenda.ics', requireUser, async (req, res) => {
  const evs = await db.all("SELECT DISTINCT e.* FROM events e WHERE e.status IN ('published','closed') AND (e.id IN (SELECT event_id FROM favorites WHERE user_id=?) OR e.id IN (SELECT event_id FROM registrations WHERE (user_id=? OR buyer_user_id=?) AND status='confirmed'))", req.user.id, req.user.id, req.user.id);
  res.type('text/calendar').attachment('minha-agenda.ics').send(ics(evs));
});

r.get('/e/:slug/resultados', async (req, res) => {
  const ev = await loadPublicEvent(req);
  const v = await currentPublished(ev.id);
  const mods = await db.all('SELECT * FROM modalities WHERE event_id=? ORDER BY sort,id', ev.id);
  const mod = Number(req.query.modalidade) || mods[0]?.id;
  const rows = v ? (await versionRows(v.id)).filter((x) => x.modality_id === mod) : [];
  const tot = v ? await totals(v.id) : null;
  const sexo = ['F', 'M'].includes(req.query.sexo) ? req.query.sexo : '';
  const cats = [...new Map(rows.filter((x) => x.category_id).map((x) => [x.category_id, x.category_name])).entries()];
  const cat = Number(req.query.categoria) || 0;
  const hidden = new Set((await db.all('SELECT g.bib FROM registrations g JOIN users u ON u.id=g.user_id WHERE g.event_id=? AND u.public_results=0', ev.id)).map((x) => x.bib));
  const q = String(req.query.q || '').toLowerCase();
  const list = rows.filter((x) => (!q || x.bib === q || x.name.toLowerCase().includes(q)) && (!sexo || x.gender === sexo) && (!cat || x.category_id === cat));
  const posKey = cat ? 'rank_category' : sexo ? 'rank_gender' : 'rank_overall';
  const pname = (x) => (hidden.has(x.bib) ? 'Atleta (perfil privado)' : x.name);
  const podiumFor = (g) => rows.filter((x) => x.status === 'finished' && (g ? x.gender === g && x.rank_gender <= 3 : x.rank_overall <= 3)).sort((a, b) => (g ? a.rank_gender - b.rank_gender : a.rank_overall - b.rank_overall));
  res.page({ title: `Resultados — ${ev.name}`, ...share.eventMeta(ev, `/e/${ev.slug}/resultados`), wide: true, body: html`<h1>Resultados — ${ev.name}</h1>
  ${!v ? empty('Resultados ainda não publicados.') : html`<p>${badge(v.status === 'official' ? 'Resultado oficial' : 'Resultado preliminar', v.status === 'official' ? 'ok' : 'warn')} Versão ${v.version} publicada em ${fmtDateTime(v.published_at, ev.timezone)}. ${v.status === 'preliminary' ? 'Pode sofrer correções após o prazo de revisão.' : ''}</p>
  <div class="podiums">${[['', 'Geral'], ['F', 'Feminino'], ['M', 'Masculino']].map(([g, label]) => { const pd = podiumFor(g); return pd.length ? html`<section class="card podium"><h2>Pódio ${label}</h2><ol>${pd.map((x) => { const pos = g ? x.rank_gender : x.rank_overall; return html`<li><span class="medal medal-${pos}">${pos}º</span> <strong>${pname(x)}</strong> <span class="muted">${fmtDuration(x.net_s ?? x.gun_s)}</span></li>`; })}</ol></section>` : ''; })}</div>
  <form class="filters inline-filters">${field('modalidade', 'Modalidade', { value: mod, options: mods.map((m) => [m.id, m.name]) })}${field('sexo', 'Sexo', { value: sexo, options: [['', 'Todos'], ['F', 'Feminino'], ['M', 'Masculino']] })}${cats.length ? field('categoria', 'Categoria', { value: cat || '', options: [['', 'Todas'], ...cats] }) : ''}${field('q', 'Nome ou número', { value: req.query.q })}<button class="btn">Filtrar</button></form>
  <p class="muted">${list.length} atleta(s). A coluna "Pos." mostra a posição ${cat ? 'na categoria' : sexo ? 'no sexo escolhido' : 'geral'}.</p>
  <div class="table-wrap"><table><thead><tr><th>Pos.</th><th>Nº</th><th>Atleta</th><th>Geral</th><th>Sexo</th><th>Categoria</th><th>Tempo líquido</th><th>Tempo bruto</th><th>Ritmo</th><th>Situação</th></tr></thead><tbody>
  ${list.sort((a, b) => (a[posKey] ?? 1e9) - (b[posKey] ?? 1e9) || Number(a.bib) - Number(b.bib)).map((x) => { const pl = placings(x, tot); return html`<tr><td><strong>${x[posKey] ? `${x[posKey]}º` : '—'}</strong></td><td>${x.bib}</td><td>${pname(x)}</td><td>${pl.overall}</td><td>${x.gender || '—'} · ${pl.gender}</td><td>${x.category_name || '—'} · ${pl.category}</td><td>${fmtDuration(x.net_s)}</td><td>${fmtDuration(x.gun_s)}</td><td>${fmtPace(x.pace_s_km)}</td><td>${RESULT_STATUS[x.status]}</td></tr>`; })}
  </tbody></table></div>`}` });
});

// Link rápido de divulgação: prévia para os robôs das redes e redirecionamento para a pessoa
r.get('/l/:code', async (req, res) => {
  const link = /^[A-Za-z0-9]{4,12}$/.test(req.params.code) ? await db.one('SELECT * FROM share_links WHERE code=?', req.params.code) : null;
  const ev = link && link.active ? await db.one('SELECT * FROM events WHERE id=?', link.event_id) : null;
  if (!ev || ev.status === 'draft') return res.status(404).send(page(req, { title: 'Link indisponível', body: html`<section class="card"><h1>Link indisponível</h1><p>Este link de divulgação foi desativado ou o evento não está disponível.</p><a class="btn" href="/eventos">Ver eventos</a></section>` }));
  const dest = share.destinationPath(link, ev);
  if (!share.isBot(req.get('user-agent'))) {
    const seen = `sl_${link.id}`;
    if (!req.cookies[seen]) { await db.run('UPDATE share_links SET clicks=clicks+1 WHERE id=?', link.id); res.setCookie(seen, '1', { maxAge: 30 * 60000 }); }
    res.setCookie('share_link', String(link.id), { maxAge: 30 * 864e5 });
  }
  const { esc } = require('../lib/util');
  const meta = share.eventMeta(ev);
  const target = `${config.baseUrl}${dest}`;
  const tags = [['og:site_name', APP_NAME], ['og:locale', 'pt_BR'], ['og:type', 'website'], ['og:title', ev.name], ['og:description', meta.description], ['og:url', share.shortUrl(link)], ['og:image', meta.image],
    ...(meta.imageWidth ? [['og:image:width', meta.imageWidth], ['og:image:height', meta.imageHeight]] : [])].map(([p, v]) => `<meta property="${p}" content="${esc(v)}">`).join('')
    + [['twitter:card', 'summary_large_image'], ['twitter:title', ev.name], ['twitter:description', meta.description], ['twitter:image', meta.image]].map(([n, v]) => `<meta name="${n}" content="${esc(v)}">`).join('');
  res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(ev.name)} · ${esc(APP_NAME)}</title>
<meta name="description" content="${esc(meta.description)}">${tags}<meta name="robots" content="noindex"><link rel="canonical" href="${esc(`${config.baseUrl}/e/${ev.slug}`)}">
<meta http-equiv="refresh" content="0;url=${esc(dest)}"></head><body style="font-family:sans-serif;padding:24px"><p>Abrindo <strong>${esc(ev.name)}</strong>…</p><p><a href="${esc(dest)}">Toque aqui se a página não abrir.</a></p>
<script>location.replace(${JSON.stringify(target).replace(/</g, '\\u003c')});</script></body></html>`);
});

// Página pública para organizadores
r.get('/organizadores', async (req, res) => {
  const s = await settings();
  res.page({ title: 'Para organizadores', description: 'Publique seu evento esportivo, venda inscrições e gerencie kits e resultados.', body: html`
  <section class="hero hero-org"><div><span class="hero-tag">Para organizadores</span><h1>Organize seu evento do cadastro ao resultado — sem depender de ninguém.</h1>
    <p>Crie sua conta, cadastre a empresa, configure recebimentos e publique o primeiro evento por um fluxo guiado. Sem convite e sem contato comercial obrigatório.</p>
    <div class="actions"><a class="btn btn-lg" href="${req.user ? '/organizador/cadastro' : '/cadastro?perfil=organizador'}">Começar cadastro</a><a class="btn btn-ghost btn-lg" href="/entrar?volta=/organizador">Acessar minha conta</a></div></div></section>
  <p class="free-note"><strong>Cadastro gratuito na plataforma.</strong> Você define, em cada evento, se a inscrição é gratuita, por doação de alimento ou com taxa.</p>
  <section><h2>O que você consegue fazer</h2><div class="grid features">
    ${[['Página do evento', 'Descrição, percurso, regulamento, lotes, kits e contatos de atendimento.'], ['Inscrições com controle de vagas', 'Lotes por período ou quantidade, reserva temporária durante o pagamento, cupons e grupos.'], ['Pagamentos pelo Mercado Pago', 'Pix e cartão conforme disponibilidade da integração. Confirmação somente após validação no servidor.'], ['Financeiro', 'Vendas brutas, descontos, taxas, reembolsos, líquido e conciliação.'], ['Entrega de kits por QR Code', 'Conferência por operador autorizado, retirada por terceiros e bloqueio de duplicidade.'], ['Resultados', 'Importação por planilha, prévia com erros, classificação geral e por categoria, versões preliminar e oficial.'], ['Equipe', 'Colaboradores com acesso por evento e função: financeiro, atendimento, cronometragem e kits.'], ['Questionário e produtos extras', 'Perguntas personalizadas e venda de acessórios com estoque.']].map(([t, d]) => html`<div class="card feature"><h3>${t}</h3><p>${d}</p></div>`)}</div></section>
  <section class="card"><h2>Como começar</h2><ol class="howto">
    <li><strong>Criar conta</strong> — nome, e-mail e senha do responsável. Se você já é atleta, use a mesma conta.</li>
    <li><strong>Cadastrar a empresa</strong> — CNPJ (incluindo MEI), logomarca, documento do responsável e comprovação de vínculo.</li>
    <li><strong>Contatos e aceites</strong> — e-mail e telefone de atendimento aos atletas, termos e política de privacidade.</li>
    <li><strong>Revisar e concluir</strong> — o painel abre com a lista de tarefas para publicar o primeiro evento.</li></ol></section>
  <section class="card"><h2>Conta criada, empresa verificada e recebimentos: qual a diferença?</h2>
    <dl class="defs"><dt>Conta criada</dt><dd>Você já acessa o painel e pode preparar eventos em rascunho.</dd>
    <dt>Empresa verificada</dt><dd>Nossa equipe confere os dados da empresa e os documentos enviados. Necessário para publicar eventos.</dd>
    <dt>Habilitado para receber</dt><dd>Recebimento configurado pelo Mercado Pago. Necessário apenas para eventos pagos; eventos gratuitos dispensam integração financeira.</dd></dl>
    <h3>Requisitos do cadastro</h3><ul><li>CNPJ ativo (empresas e MEI). Nesta versão não há cadastro como pessoa física.</li><li>Documento oficial com foto do responsável${s.require_identity_document ? ' (obrigatório)' : ''} e comprovante de vínculo com a empresa (contrato social, certificado MEI ou procuração).</li><li>E-mail e telefone de atendimento aos atletas.</li></ul></section>
  <section class="card"><h2>Condições comerciais</h2><p>${s.commercial_conditions}</p><p class="muted">Taxa de serviço configurada pela administração: ${s.platform_fee_percent ? `${String(s.platform_fee_percent).replace('.', ',')}% por inscrição paga` : 'a definir'}. Você escolhe, por evento, se a taxa é paga pelo atleta ou absorvida pela organização. Eventos gratuitos: ${s.free_events_fee_percent ? `${s.free_events_fee_percent}%` : 'sem taxa'}.</p></section>` });
});
module.exports = r;
module.exports.loadPublicEvent = loadPublicEvent;
module.exports.platformStats = platformStats;
