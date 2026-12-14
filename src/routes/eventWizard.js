'use strict';
const express = require('express');
const db = require('../db');
const { html, raw, brl, toCents, centsToInput, zonedToUtc, utcToZonedInput, fmtDateTime, TIMEZONES, tzLabel, UF, slugify, UserError, nowIso, json, randomToken } = require('../lib/util');
const { assertCan, eventForOrg, activation } = require('../lib/orgs');
const { publishChecklist, isPaidEvent, counts } = require('../lib/events');
const { audit, settings } = require('../lib/core');
const { requireOrg, upload, checkFile, store, csrfAfterMultipart } = require('../lib/guards');
const { csrf, field, steps, badge, table, tip, errorsBox, empty } = require('../views/layout');
const aiAssist = require('../lib/aiAssist');
const ai = require('../lib/ai');
const kitStock = require('../lib/kitStock');
const youtube = require('../lib/youtube');
const lotsLib = require('../lib/lots');
const kitPickup = require('../lib/kitPickup');
const maps = require('../lib/maps');
const { ASSET_V } = require('../views/layout');

const r = express.Router();
r.use((req, res, next) => (req.path.startsWith('/cadastro') ? next('router') : next()));
r.use(requireOrg);

const STEPS = ['Informações básicas', 'Local, percurso e distâncias', 'Categorias e classificação', 'Lotes, preços e vagas', 'Kits, camisetas e produtos', 'Regulamento, regras e questionário', 'Retirada de kits e atendimento', 'Pagamentos e taxa', 'Revisão e publicação'];
const SPORTS = ['Corrida de rua', 'Trail run', 'Caminhada', 'Ciclismo', 'Mountain bike', 'Triathlon', 'Duathlon', 'Natação', 'Aquathlon', 'Outro'];

async function uniqueSlug(name) { const base = slugify(name); let s = base, i = 2; while (await db.one('SELECT 1 FROM events WHERE slug=?', s)) s = `${base}-${i++}`; return s; }

r.get('/eventos/novo', async (req, res) => {
  assertCan(req.member, 'events');
  res.page({ title: 'Novo evento', body: html`<section class="card wizard"><h1>Criar evento</h1>${steps(STEPS.map((l) => ({ label: l })), 1)}
  ${tip('O evento fica em rascunho privado até você publicar. Salve a qualquer momento e retome depois.')}${await stepForm(req, null, 1)}</section>` });
});
r.post('/eventos/novo', async (req, res) => {
  assertCan(req.member, 'events');
  const b = req.body;
  if (!b.name || b.name.trim().length < 3) throw new UserError('Informe o nome do evento.');
  const s = await settings();
  const tz = TIMEZONES.includes(b.timezone) ? b.timezone : 'America/Sao_Paulo';
  const id = Number((await db.run('INSERT INTO events(org_id,slug,name,description,sport,start_local,timezone,start_utc,capacity,fee_percent,fee_payer,reservation_minutes,support_email,support_phone,wizard_step,regulation_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,2,0)',
    req.org.id, await uniqueSlug(b.name), b.name.trim(), b.description || null, SPORTS.includes(b.sport) ? b.sport : 'Corrida de rua', b.start_local || null, tz, zonedToUtc(b.start_local, tz), b.capacity ? Number(b.capacity) : null,
    s.platform_fee_percent, s.default_fee_payer, s.reservation_minutes, req.org.support_email, req.org.support_phone)).lastInsertRowid);
  await audit(req, 'event.created', { orgId: req.org.id, entity: 'event', entityId: id });
  res.redirect(303, `/organizador/eventos/${id}/editar?etapa=${b.acao === 'salvar' ? 1 : 2}`);
});

/** editHref (opcional): link "Editar" de cada linha; x.label dá o nome lido pelo leitor de tela. */
function itemsTable(req, ev, type, headers, rows, { editHref } = {}) {
  const remove = (x) => html`<form method="post" action="/organizador/eventos/${ev.id}/itens/${type}/${x.id}/remover" class="inline">${csrf(req)}<button class="linklike danger" aria-label="${x.label ? `Remover ${x.label}` : 'Remover'}">Remover</button></form>`;
  return table([...headers, ''], rows.map((x) => [...x.cells, editHref ? html`<div class="row-actions"><a href="${editHref(x)}" aria-label="${x.label ? `Editar ${x.label}` : 'Editar'}">Editar</a>${remove(x)}</div>` : remove(x)]), { emptyMsg: 'Nenhum item cadastrado.' });
}

/** Banners da página do evento (até 5), com título opcional, ordem e remoção. */
const MAX_BANNERS = 5;
async function bannersBlock(req, ev) {
  const list = await db.all('SELECT * FROM event_banners WHERE event_id=? ORDER BY sort, id', ev.id);
  const base = `/organizador/eventos/${ev.id}/banners`;
  return html`<section class="card banners-admin" id="banners"><h2>Banners da página do evento</h2>
  <p class="muted">Aparecem em carrossel na página pública do evento (ex.: patrocinadores, kit, percurso). Até ${MAX_BANNERS} imagens, proporção 16:9 ou 3:1.</p>
  ${list.length ? html`<ul class="banner-list">${list.map((b, i) => html`<li><img src="/media/${b.image_path}" alt="" loading="lazy"><div class="banner-info"><strong>${b.title || 'Sem título'}</strong><span class="muted">Posição ${i + 1} de ${list.length}</span></div>
    <div class="banner-actions"><form method="post" action="${base}/${b.id}/mover" class="inline">${csrf(req)}<button class="btn btn-ghost btn-sm" name="dir" value="up" ${i === 0 ? 'disabled' : ''} aria-label="Subir ${b.title || `banner ${i + 1}`}">↑</button><button class="btn btn-ghost btn-sm" name="dir" value="down" ${i === list.length - 1 ? 'disabled' : ''} aria-label="Descer ${b.title || `banner ${i + 1}`}">↓</button></form>
    <form method="post" action="${base}/${b.id}/remover" class="inline" data-confirm="Remover este banner?">${csrf(req)}<button class="btn btn-ghost btn-sm danger" aria-label="Remover ${b.title || `banner ${i + 1}`}">Remover</button></form></div></li>`)}</ul>` : empty('Nenhum banner cadastrado.')}
  ${list.length < MAX_BANNERS ? html`<form method="post" action="${base}" enctype="multipart/form-data" class="subform">${csrf(req)}<div class="row"><div class="field"><label for="banner-img">Imagem do banner <span class="req" aria-hidden="true">*</span></label><input type="file" id="banner-img" name="image" accept="image/png,image/jpeg,image/webp" required><small class="hint">JPG, PNG ou WEBP até 3 MB.</small></div>${field('title', 'Título (opcional, usado como texto alternativo)', { id: 'banner-title', attrs: 'maxlength="80"' })}</div><button class="btn btn-sm">Adicionar banner</button></form>` : html`<p class="muted">Limite de ${MAX_BANNERS} banners atingido. Remova um para adicionar outro.</p>`}</section>`;
}

/** Vídeos do YouTube na página do evento (até 5), com título opcional, ordem e remoção. */
async function videosBlock(req, ev) {
  const list = await db.all('SELECT * FROM event_videos WHERE event_id=? ORDER BY sort, id', ev.id);
  const base = `/organizador/eventos/${ev.id}/videos`;
  const max = youtube.MAX_VIDEOS;
  return html`<section class="card banners-admin" id="videos"><h2>Vídeos do YouTube</h2>
  <p class="muted">Aparecem na página pública do evento (ex.: chamada da prova, percurso, edição anterior). Até ${max} vídeos públicos ou não listados.</p>
  ${youtube.hasKey() ? '' : html`<p class="hint">Os vídeos são aceitos pelo endereço, sem conferência automática: confira se estão públicos no YouTube.</p>`}
  ${list.length ? html`<ul class="banner-list">${list.map((v, i) => html`<li><img src="${youtube.thumb(v.youtube_id)}" alt="" loading="lazy"><div class="banner-info"><strong>${v.title || 'Sem título'}</strong><span class="muted">Posição ${i + 1} de ${list.length} · <a href="${youtube.watchUrl(v.youtube_id)}" rel="noopener" target="_blank">abrir no YouTube</a>${v.verified ? '' : ' · não conferido'}</span></div>
    <div class="banner-actions"><form method="post" action="${base}/${v.id}/mover" class="inline">${csrf(req)}<button class="btn btn-ghost btn-sm" name="dir" value="up" ${i === 0 ? 'disabled' : ''} aria-label="Subir ${v.title || `vídeo ${i + 1}`}">↑</button><button class="btn btn-ghost btn-sm" name="dir" value="down" ${i === list.length - 1 ? 'disabled' : ''} aria-label="Descer ${v.title || `vídeo ${i + 1}`}">↓</button></form>
    <form method="post" action="${base}/${v.id}/remover" class="inline" data-confirm="Remover este vídeo?">${csrf(req)}<button class="btn btn-ghost btn-sm danger" aria-label="Remover ${v.title || `vídeo ${i + 1}`}">Remover</button></form></div></li>`)}</ul>` : empty('Nenhum vídeo adicionado.')}
  ${list.length < max ? html`<form method="post" action="${base}" class="subform" novalidate>${csrf(req)}<div class="row">${field('url', 'Endereço do vídeo no YouTube', { id: 'video-url', required: true, placeholder: 'https://www.youtube.com/watch?v=…', hint: 'Aceita links youtube.com/watch, youtu.be, Shorts, transmissões ao vivo e de incorporação.', attrs: 'inputmode="url" autocomplete="off"' })}${field('title', 'Título (opcional)', { id: 'video-title', attrs: 'maxlength="100"', hint: youtube.hasKey() ? 'Em branco, usamos o título do YouTube.' : '' })}</div><button class="btn btn-sm">Adicionar vídeo</button></form>` : html`<p class="muted">Limite de ${max} vídeos atingido. Remova um para adicionar outro.</p>`}</section>`;
}

/** Etapa 7: como a entrega do kit fica comprovada (lib/kitPickup.js). Vale para as próximas entregas. */
function kitConfirmField(v) {
  const cur = kitPickup.modeOf(v);
  return html`<fieldset class="choice-list" id="confirmacao-kit"><legend>Confirmação da entrega do kit</legend>
    <p class="hint">Escolha como a entrega fica comprovada. Pode mudar depois, até durante a retirada: a escolha vale para as próximas entregas.</p>
    ${Object.entries(kitPickup.MODES).map(([k, m]) => html`<label class="choice"><input type="radio" name="kit_confirm_mode" value="${k}" ${k === cur ? raw('checked') : ''}><span><strong>${m.label}</strong><small>${m.help}</small></span></label>`)}
    <p class="hint">Com assinatura, a imagem fica em área privada, com registro de cada visualização, e é apagada 2 anos após o evento (Política de Privacidade). A pessoa que retira por outra assina por ela.</p></fieldset>`;
}

/** Etapa 2: ponto do local no mapa. Sem JavaScript: latitude/longitude ou link do Google Maps; com JS: mapa do Leaflet. */
function venuePicker(ev) {
  const has = maps.hasCoords(ev);
  const lv = (n) => (has ? maps.fmtCoord(n) : '');
  return html`<fieldset class="map-picker" id="mapa-local" data-map-picker data-geocode="/organizador/eventos/${ev.id}/localizar" data-leaflet="/static/vendor/leaflet/leaflet.js?v=${ASSET_V}" data-leaflet-css="/static/vendor/leaflet/leaflet.css?v=${ASSET_V}">
    <legend>Local no mapa (recomendado)</legend>
    <p class="hint">Com o ponto marcado, a página do evento mostra o mapa e os botões "Como chegar" (Google Maps, Waze e Apple Mapas). Para localizar, só o endereço do evento é enviado ao OpenStreetMap. Se mudar o endereço, localize de novo.</p>
    <div class="map-picker-actions"><button class="btn btn-ghost" name="acao" value="localizar" data-map-geocode>Localizar o endereço no mapa</button><button type="button" class="btn btn-ghost" data-map-show hidden>${has ? 'Ajustar no mapa' : 'Marcar no mapa'}</button></div>
    <p class="map-status" data-map-status role="status" aria-live="polite">${has ? html`Ponto marcado: ${lv(ev.venue_lat)}, ${lv(ev.venue_lng)}. <a href="${maps.osmLink(ev.venue_lat, ev.venue_lng)}" target="_blank" rel="noopener">Conferir no OpenStreetMap</a>` : 'Nenhum ponto marcado ainda.'}</p>
    <div class="map-canvas" data-map-canvas hidden role="region" aria-label="Mapa para marcar o local do evento"></div>
    <p class="hint" data-map-drag-hint hidden>Arraste o marcador ou toque no mapa para mudar o ponto. Depois, toque em "Salvar rascunho" ou "Salvar e avançar".</p>
    <div class="row">${field('venue_lat', 'Latitude', { value: lv(ev.venue_lat), placeholder: '-1.455833', attrs: 'autocomplete="off" spellcheck="false" data-map-lat' })}${field('venue_lng', 'Longitude', { value: lv(ev.venue_lng), placeholder: '-48.490200', attrs: 'autocomplete="off" spellcheck="false" data-map-lng' })}</div>
    ${field('map_link', 'Ou cole o link do Google Maps (ou as coordenadas)', { placeholder: 'https://www.google.com/maps/place/…/@-1.4558,-48.4902,17z', attrs: 'autocomplete="off" spellcheck="false" maxlength="3000"', hint: 'No Google Maps, abra o local e copie o endereço completo da barra do navegador. Links curtos (maps.app.goo.gl) não trazem as coordenadas: abra o link antes e copie o endereço completo. Para apagar o ponto, deixe latitude e longitude em branco e salve.' })}
  </fieldset>`;
}

/** Etapa 2: percurso de cada modalidade (link https e/ou arquivo GPX; do arquivo fica só o traçado limpo). */
function routeForms(req, ev, mods, rmap) {
  if (!mods.length) return '';
  return html`<section class="route-admin" id="percursos"><h2>Percurso de cada modalidade (opcional)</h2>
  <p class="hint">Envie o arquivo GPX exportado do relógio ou do aplicativo e/ou cole o link do percurso (Google My Maps, Strava, Komoot, Wikiloc, Garmin Connect…; o link precisa começar com https://). Do arquivo guardamos só o traçado (latitude, longitude e altitude), com até ${maps.MAX_POINTS} pontos: horário, frequência cardíaca, nome do aparelho e outros dados do relógio são descartados, e o arquivo enviado não fica guardado.</p>
  ${mods.map((m) => { const rt = rmap.get(Number(m.id)); return html`<form method="post" action="/organizador/eventos/${ev.id}/modalidades/${m.id}/percurso" enctype="multipart/form-data" class="subform card route-form" id="percurso-mod-${m.id}">${csrf(req)}
    <h3>${m.name}</h3>
    <p class="muted">${rt ? html`Traçado salvo: ${maps.fmtKm(rt.distance_m)} km calculados${rt.ascent_m != null ? `, subida acumulada de ${Math.round(rt.ascent_m)} m` : ''} (${String(rt.point_count)} pontos). <a href="/e/${ev.slug}/modalidades/${m.id}/percurso.gpx">Baixar o GPX limpo</a>` : 'Nenhum arquivo GPX enviado.'}</p>
    ${field('route_url', 'Link do percurso (opcional)', { id: `rt-url-${m.id}`, value: m.route_url, placeholder: 'https://www.strava.com/routes/…', attrs: 'inputmode="url" autocomplete="off" spellcheck="false" maxlength="600"' })}
    <div class="field"><label for="rt-gpx-${m.id}">${rt ? 'Trocar o arquivo GPX' : 'Arquivo GPX (opcional)'}</label><input type="file" id="rt-gpx-${m.id}" name="gpx" aria-describedby="rt-gpx-${m.id}-hint"><small class="hint" id="rt-gpx-${m.id}-hint">Arquivo .gpx de até 5 MB.</small></div>
    ${rt ? field('remove_gpx', 'Remover o traçado do arquivo GPX', { type: 'checkbox', id: `rt-rm-${m.id}` }) : ''}
    <button class="btn btn-sm">Salvar percurso</button></form>`; })}
  </section>`;
}

async function stepForm(req, ev, step, extra = {}) {
  const v = ev || {};
  const nav = html`<div class="wizard-nav">${step > 1 && ev ? html`<a class="btn btn-ghost" href="/organizador/eventos/${ev.id}/editar?etapa=${step - 1}">Voltar</a>` : ''}<button class="btn btn-ghost" name="acao" value="salvar">Salvar rascunho</button><button class="btn" name="acao" value="avancar">Salvar e avançar</button></div>`;
  const action = ev ? `/organizador/eventos/${ev.id}/editar?etapa=${step}` : '/organizador/eventos/novo';
  const mods = ev ? await db.all('SELECT * FROM modalities WHERE event_id=? ORDER BY sort,id', ev.id) : [];
  const modOpts = [['', 'Todas as modalidades'], ...mods.map((m) => [m.id, m.name])];
  const sub = (type, inner) => html`<form method="post" action="/organizador/eventos/${ev.id}/itens/${type}" class="subform card">${csrf(req)}${inner}<button class="btn btn-sm">Adicionar</button></form>`;
  // Edição: ?editar=<tipo>:<id> troca o formulário de adicionar pelo do item, já preenchido
  const em = /^([a-z]+):(\d+)$/.exec(String(req.query?.editar || ''));
  const pick = (type, list) => (em && em[1] === type ? list.find((x) => String(x.id) === em[2]) || null : null);
  const editHref = (type) => (x) => `/organizador/eventos/${ev.id}/editar?etapa=${step}&editar=${type}:${x.id}#editar-${type}`;
  const formFor = (type, item, inner, { title, note } = {}) => (item ? html`<form method="post" action="/organizador/eventos/${ev.id}/itens/${type}/${item.id}/editar" class="subform card" id="editar-${type}">${csrf(req)}<h3>${title}</h3>${note || ''}${inner}<button class="btn btn-sm">Salvar alterações</button> <a class="btn btn-ghost btn-sm" href="/organizador/eventos/${ev.id}/editar?etapa=${step}">Cancelar</a></form>` : sub(type, inner));
  const noteBox = (msg) => html`<p class="alert alert-info" role="note">${msg}</p>`;
  const off = (x) => (Number(x.active) === 0 ? html` <small class="muted">(desativado)</small>` : '');
  switch (step) {
    case 1: return html`<form method="post" action="${action}" novalidate ${ev ? raw('enctype="multipart/form-data"') : ''}>${csrf(req)}
      ${field('name', 'Nome do evento', { value: v.name, required: true })}
      ${field('description', 'Descrição', { type: 'textarea', rows: 6, value: v.description, required: true, hint: 'Apresente a prova, público, programação e diferenciais. Mínimo 30 caracteres.' })}
      <div class="row">${field('sport', 'Modalidade esportiva', { value: v.sport, options: SPORTS })}${field('start_local', 'Data e horário da largada', { type: 'datetime-local', value: v.start_local, required: true })}${field('timezone', 'Fuso horário do evento', { value: v.timezone || 'America/Sao_Paulo', options: TIMEZONES.map((t) => [t, tzLabel(t)]) })}</div>
      ${field('capacity', 'Limite total de inscritos (opcional)', { type: 'number', value: v.capacity, attrs: 'min="1"', hint: 'Além dos limites por modalidade e por lote.' })}
      ${ev ? html`<div class="field"><label for="cover">Imagem de capa</label><input type="file" id="cover" name="cover" accept="image/png,image/jpeg,image/webp" data-preview="cp"><small class="hint">JPG, PNG ou WEBP até 3 MB, proporção 16:9 (ex.: 1600×900).</small><img id="cp" alt="Prévia da capa" class="cover-prev" ${v.cover_path ? raw(`src="/media/${v.cover_path}"`) : raw('hidden')}></div>
      <fieldset class="share-fields"><legend>Divulgação nas redes</legend>
        <div class="field"><label for="share_banner">Banner para compartilhamento</label><input type="file" id="share_banner" name="share_banner" accept="image/png,image/jpeg" data-preview="sbp" aria-describedby="share_banner-hint"><small class="hint" id="share_banner-hint">Imagem que aparece quando o link é enviado no WhatsApp, Instagram, Facebook e outras redes. JPG ou PNG até 3 MB, recomendado 1200×630. WebP não é aceito porque o WhatsApp não exibe bem. Sem banner, usamos a capa.</small>
        <img id="sbp" alt="Prévia do banner de compartilhamento" class="cover-prev share-prev" ${v.share_banner_path ? raw(`src="/media/${v.share_banner_path}"`) : raw('hidden')}></div>
        ${v.share_banner_path ? field('remove_share_banner', 'Remover o banner de compartilhamento', { type: 'checkbox' }) : ''}
        ${field('share_text', 'Texto curto de divulgação', { type: 'textarea', rows: 3, value: v.share_text, attrs: 'maxlength="200"', hint: 'Até 200 caracteres. Aparece abaixo do título na prévia do link. Sem texto, usamos o começo da descrição.' })}
      </fieldset>` : ''}
      ${nav}</form>
      ${ev ? await bannersBlock(req, ev) : ''}${ev && youtube.enabled() ? await videosBlock(req, ev) : ''}`;
    case 2: {
      const rmap = new Map((await db.all('SELECT modality_id, point_count, distance_m, ascent_m FROM modality_routes WHERE event_id=?', ev.id)).map((x) => [Number(x.modality_id), x]));
      const routeCell = (m) => { const rt = rmap.get(Number(m.id)); return [rt ? `GPX ${maps.fmtKm(rt.distance_m)} km` : '', m.route_url ? (maps.routeServiceOf(m.route_url) || 'link') : ''].filter(Boolean).join(' + ') || '—'; };
      // O primeiro botão do formulário é o do "Enter": salvar (e não localizar o endereço, que trocaria o ponto digitado)
      return html`<form method="post" action="${action}" novalidate>${csrf(req)}<button class="default-submit" name="acao" value="salvar" tabindex="-1" aria-hidden="true">Salvar rascunho</button>
      ${require('../lib/cepProvider').enabled() ? field('cep_lookup', 'CEP do local (opcional, para preencher o endereço)', { attrs: 'inputmode="numeric" data-mask="cep" data-lookup="cep" autocomplete="off"', hint: 'Digite o CEP para preencher endereço, cidade e UF. Confira e complete com o número.' }) : ''}
      <div class="row">${field('venue', 'Local (nome)', { value: v.venue })}${field('address', 'Endereço', { value: v.address, required: true, attrs: 'data-fill="address"' })}</div>
      <div class="row">${field('city', 'Cidade', { value: v.city, required: true, attrs: 'data-fill="city"' })}${field('state', 'UF', { value: v.state, required: true, attrs: 'data-fill="state"', options: [['', '—'], ...UF] })}</div>
      ${venuePicker(ev)}
      ${field('route_info', 'Descrição do percurso', { type: 'textarea', value: v.route_info })}${field('route_url', 'Link do mapa do percurso geral (opcional)', { type: 'url', value: v.route_url, hint: 'Para o percurso de cada distância (arquivo GPX ou link), use "Percurso de cada modalidade", mais abaixo.' })}${nav}</form>
      <h2>Modalidades e distâncias</h2>${itemsTable(req, ev, 'modality', ['Nome', 'Distância', 'Vagas', 'Largada', 'Percurso'], mods.map((m) => ({ id: m.id, label: `modalidade ${m.name}`, cells: [m.name, m.distance_km ? `${m.distance_km} km` : '—', m.capacity ?? 'Sem limite', m.start_time || '—', routeCell(m)] })), { editHref: editHref('modality') })}
      ${await (async () => { const ed = pick('modality', mods); const x = ed || {}; const used = ed ? await counts.modality(ed.id) : 0;
        return formFor('modality', ed, html`<div class="row">${field('name', 'Nome (ex.: 5 km)', { required: true, id: 'm-name', value: x.name })}${field('distance_km', 'Distância (km)', { type: 'number', attrs: 'step="0.001" min="0"', id: 'm-dist', value: x.distance_km ?? '' })}${field('capacity', 'Vagas', { type: 'number', attrs: `min="${Math.max(1, used)}"`, id: 'm-cap', value: x.capacity ?? '' })}${field('start_time', 'Horário de largada', { type: 'time', id: 'm-time', value: x.start_time })}</div>`,
          { title: `Editar modalidade: ${x.name}`, note: used ? noteBox(`Esta modalidade tem ${used} inscrições reservadas ou confirmadas: as vagas não podem ficar abaixo disso. Nome, distância e horário novos aparecem também para quem já se inscreveu.`) : '' }); })()}
      ${routeForms(req, ev, mods, rmap)}`;
    }
    case 3: {
      const cats = await db.all('SELECT c.*, m.name mn FROM categories c LEFT JOIN modalities m ON m.id=c.modality_id WHERE c.event_id=?', ev.id);
      return html`${tip('A categoria de cada atleta é atribuída automaticamente pela idade na data da prova e pelo sexo informado. Crie ao menos "Geral".')}
      ${itemsTable(req, ev, 'category', ['Categoria', 'Modalidade', 'Sexo', 'Idade'], cats.map((c) => ({ id: c.id, label: `categoria ${c.name}`, cells: [c.name, c.mn || 'Todas', { any: 'Todos', M: 'Masculino', F: 'Feminino' }[c.gender], `${c.min_age ?? '—'} a ${c.max_age ?? '—'}` ] })), { editHref: editHref('category') })}
      ${await (async () => { const ed = pick('category', cats); const x = ed || {}; const used = ed ? !!await db.one('SELECT 1 FROM registrations WHERE category_id=?', ed.id) : false;
        return formFor('category', ed, html`<div class="row">${field('name', 'Nome', { required: true, id: 'c-name', value: x.name })}${field('modality_id', 'Modalidade', { options: modOpts, id: 'c-mod', value: x.modality_id ?? '', attrs: used ? 'disabled' : '' })}${field('gender', 'Sexo', { options: [['any', 'Todos'], ['M', 'Masculino'], ['F', 'Feminino']], id: 'c-g', value: x.gender })}${field('min_age', 'Idade mín.', { type: 'number', id: 'c-min', value: x.min_age ?? '' })}${field('max_age', 'Idade máx.', { type: 'number', id: 'c-max', value: x.max_age ?? '' })}</div>`,
          { title: `Editar categoria: ${x.name}`, note: used ? noteBox('Esta categoria já tem inscrições: a modalidade não pode ser trocada. O nome novo aparece para todos; sexo e faixa de idade novos valem para as próximas inscrições (quem já se inscreveu continua nesta categoria).') : '' }); })()}
      <form method="post" action="/organizador/eventos/${ev.id}/itens/category-preset" class="inline">${csrf(req)}<button class="btn btn-ghost btn-sm">Gerar faixas etárias padrão (M/F, a cada 10 anos)</button></form>
      <form method="post" action="${action}">${csrf(req)}<h2>Critérios de classificação</h2>${field('ranking_basis', 'Classificação por', { value: v.ranking_basis, options: [['net', 'Tempo líquido (chip) — desempate pelo bruto'], ['gun', 'Tempo bruto (tiro) — desempate pelo líquido']] })}
      ${field('review_days', 'Prazo para atletas solicitarem revisão de resultado (dias)', { type: 'number', value: v.review_days, attrs: 'min="0" max="60"' })}${nav}</form>`;
    }
    case 4: {
      const lots = await db.all('SELECT l.*, m.name mn FROM lots l LEFT JOIN modalities m ON m.id=l.modality_id WHERE l.event_id=? ORDER BY sort,id', ev.id);
      const ed = pick('lot', lots);
      const active = ed ? await counts.lot(ed.id) : 0; // inscrições reservadas ou confirmadas no lote
      const lockMod = ed ? !!await db.one('SELECT 1 FROM registrations WHERE lot_id=?', ed.id) : false;
      const l = ed || {}; const kind = ed ? lotsLib.kindOf(ed) : undefined;
      const lotFields = html`<div class="row">${field('name', 'Nome (ex.: 1º lote)', { required: true, id: 'l-name', value: l.name })}${field('modality_id', 'Modalidade', { options: modOpts, id: 'l-mod', value: l.modality_id ?? '', attrs: lockMod ? 'disabled' : '' })}${field('kind', 'Tipo de inscrição', { options: Object.entries(lotsLib.KINDS), id: 'l-kind', attrs: 'data-lot-kind', value: kind })}${field('sort', 'Ordem', { type: 'number', value: ed ? l.sort : lots.length + 1, id: 'l-sort' })}</div>
        <div class="row"><div data-lot-show="paid">${field('price', 'Preço (R$)', { attrs: 'inputmode="decimal"', id: 'l-price', placeholder: '0,00', value: kind === 'paid' ? centsToInput(l.price_cents) : '', hint: 'Só para inscrição paga. Gratuita e doação não têm cobrança.' })}</div><div data-lot-show="donation">${field('donation_item', 'Item da doação', { id: 'l-donation', placeholder: lotsLib.DONATION_EXAMPLE, attrs: 'maxlength="120"', value: l.donation_item, hint: 'Obrigatório na doação. Aparece na página do evento, na inscrição, no ingresso e na lista de inscritos. A pessoa entrega o item na retirada do kit.' })}</div></div>
        <div class="row">${field('starts_local', `Início (${tzLabel(ev.timezone)})`, { type: 'datetime-local', id: 'l-start', value: utcToZonedInput(l.starts_utc, ev.timezone) })}${field('ends_local', `Fim (${tzLabel(ev.timezone)})`, { type: 'datetime-local', id: 'l-end', value: utcToZonedInput(l.ends_utc, ev.timezone) })}${field('quantity', 'Quantidade', { type: 'number', attrs: `min="${Math.max(1, active)}"`, id: 'l-qty', value: l.quantity ?? '' })}</div>`;
      return html`${tip('Os lotes viram automaticamente pelo período ou quando a quantidade esgota, na ordem abaixo. Cada lote pode ser pago, gratuito ou por doação de alimento (a pessoa entrega o item na retirada do kit; não há cobrança nem comissão).')}
      ${itemsTable(req, ev, 'lot', ['Ordem', 'Lote', 'Modalidade', 'Tipo', 'Preço', 'Início', 'Fim', 'Quantidade'], lots.map((x) => ({ id: x.id, label: `lote ${x.name}`, cells: [String(x.sort), x.name, x.mn || 'Todas', lotsLib.KINDS[lotsLib.kindOf(x)], lotsLib.priceLabel(x), fmtDateTime(x.starts_utc, ev.timezone), fmtDateTime(x.ends_utc, ev.timezone), x.quantity ?? 'Sem limite'] })), { editHref: editHref('lot') })}
      ${formFor('lot', ed, lotFields, { title: `Editar lote: ${l.name}`, note: lockMod ? noteBox(`Este lote já tem inscrições: a modalidade não pode ser trocada${active ? ` e a quantidade não pode ficar abaixo de ${active} (inscrições reservadas ou confirmadas)` : ''}. Quem já se inscreveu mantém o valor (ou a doação) da própria inscrição; as mudanças valem para as próximas inscrições.`) : '' })}
      <form method="post" action="${action}">${csrf(req)}${nav}</form>`;
    }
    case 5: {
      const kits = await db.all('SELECT * FROM kits WHERE event_id=?', ev.id);
      const prods = await db.all('SELECT * FROM products WHERE event_id=?', ev.id);
      const edK = pick('kit', kits); const edP = pick('product', prods);
      const edPv = edP ? await db.all('SELECT * FROM product_variants WHERE product_id=? ORDER BY id', edP.id) : [];
      const edPsold = edP ? Number((await db.one("SELECT COALESCE(SUM(i.qty),0) n FROM order_items i JOIN product_variants v ON v.id=i.variant_id WHERE v.product_id=? AND i.status IN ('reserved','paid')", edP.id)).n) : 0;
      return html`<h2>Kits</h2>${itemsTable(req, ev, 'kit', ['Kit', 'Adicional', 'Camisetas (estoque por tamanho)', 'Itens (estoque)'], await Promise.all(kits.map(async (k) => ({ id: k.id, label: `kit ${k.name}`, cells: [k.name, k.extra_price_cents ? brl(k.extra_price_cents) : 'Incluso', k.has_shirt ? (await db.all('SELECT * FROM kit_sizes WHERE kit_id=?', k.id)).map((s) => `${s.size}: ${s.stock}`).join(' · ') : 'Sem camiseta', (await db.all('SELECT * FROM kit_items WHERE kit_id=? ORDER BY sort, id', k.id)).map((x) => `${x.name}: ${x.stock ?? 'sem controle'}`).join(' · ') || '—'] }))), { editHref: editHref('kit') })}
      ${edK ? formFor('kit', edK, html`<div class="row">${field('name', 'Nome do kit', { required: true, id: 'k-name', value: edK.name })}${field('extra_price', 'Valor adicional (R$)', { id: 'k-price', placeholder: '0,00', value: Number(edK.extra_price_cents) ? centsToInput(edK.extra_price_cents) : '' })}</div>${field('description', 'Descrição do kit', { id: 'k-desc', value: edK.description })}`,
        { title: `Editar kit: ${edK.name}`, note: noteBox(html`Camisetas e itens do kit (com estoque) são ajustados na página <a href="/organizador/eventos/${ev.id}/estoque">Estoque do kit</a>, que guarda o histórico das movimentações. Um valor adicional novo vale para as próximas inscrições.`) }) : sub('kit', html`<div class="row">${field('name', 'Nome do kit', { required: true, id: 'k-name' })}${field('extra_price', 'Valor adicional (R$)', { id: 'k-price', placeholder: '0,00' })}</div>${field('description', 'Descrição do kit', { id: 'k-desc' })}${field('sizes', 'Tamanhos da camiseta e estoque', { id: 'k-sizes', placeholder: 'PP:20, P:80, M:120, G:100, GG:40', hint: 'Deixe vazio para kit sem camiseta.' })}
      ${field('items', 'Itens do kit e quantidade em estoque', { id: 'k-items', placeholder: 'Boné:300, Medalha de participação:500, Número de peito', hint: 'Formato Nome:quantidade separado por vírgula. Sem quantidade = sem controle de estoque. Quando um item acaba, o kit fica esgotado.' })}
      <fieldset class="kit-suggest"><legend>Itens comuns (marque para incluir sem controle de estoque)</legend>${kitStock.SUGGESTED_ITEMS.map((n, i) => field(`item_s${i}`, n, { type: 'checkbox', id: `k-s${i}` }))}</fieldset>
      <p class="hint">Tênis não faz parte do kit. Ajuste quantidades depois na aba Estoque do kit.</p>`)}
      <h2>Produtos extras</h2>${tip('Acessórios e camisetas adicionais vendidos no carrinho ou depois da inscrição. Comprar um produto não gera nova inscrição.')}
      ${itemsTable(req, ev, 'product', ['Produto', 'Preço', 'Variações (estoque)'], await Promise.all(prods.map(async (p) => ({ id: p.id, label: `produto ${p.name}`, cells: [html`${p.name}${off(p)}`, brl(p.price_cents), (await db.all('SELECT * FROM product_variants WHERE product_id=? ORDER BY id', p.id)).map((x) => `${x.label}: ${x.stock}`).join(' · ')] }))), { editHref: editHref('product') })}
      ${formFor('product', edP, html`<div class="row">${field('name', 'Produto', { required: true, id: 'p-name', value: edP?.name })}${field('price', 'Preço (R$)', { required: true, id: 'p-price', value: edP ? centsToInput(edP.price_cents) : '' })}${field('variants', 'Variações e estoque', { required: true, id: 'p-var', placeholder: 'Único:50  ou  P:10, M:20', value: edPv.map((x) => `${x.label}:${x.stock}`).join(', ') })}</div>`,
        { title: `Editar produto: ${edP?.name}`, note: noteBox(`O estoque é o total de cada variação, contando o que já foi vendido${edPsold ? ` (${edPsold} unidade(s) reservada(s) ou vendida(s) até agora)` : ''}. Uma variação já vendida não pode sair da lista. Pedidos já feitos mantêm o preço pago.`) })}
      <form method="post" action="${action}">${csrf(req)}${nav}</form>`;
    }
    case 6: {
      const qs = await db.all('SELECT q.*, m.name mn FROM questions q LEFT JOIN modalities m ON m.id=q.modality_id WHERE q.event_id=? AND q.active=1', ev.id);
      return html`<form method="post" action="${action}" novalidate>${csrf(req)}
      ${field('regulation', `Regulamento (versão atual: ${v.regulation_version || 'nenhuma'})`, { type: 'textarea', rows: 10, value: v.regulation, required: true, hint: 'Alterar o texto gera nova versão. O aceite de cada atleta registra a versão vigente.' })}
      ${field('change_policy', 'Regras de alteração (titular, modalidade, camiseta)', { type: 'textarea', value: v.change_policy })}
      ${field('cancel_policy', 'Política de cancelamento e reembolso', { type: 'textarea', value: v.cancel_policy, required: true })}
      <div class="row">${field('change_deadline_local', 'Prazo para alterações e cancelamentos', { type: 'datetime-local', value: utcToZonedInput(v.change_deadline_utc, v.timezone) })}${field('change_fee', 'Taxa por alteração (R$, 0 = grátis)', { value: centsToInput(v.change_fee_cents) })}</div>
      ${field('allow_modality_change', 'Permitir troca de modalidade/distância', { type: 'checkbox', value: v.allow_modality_change })}${field('allow_shirt_change', 'Permitir troca de tamanho de camiseta', { type: 'checkbox', value: v.allow_shirt_change })}${field('allow_transfer', 'Permitir transferência de titularidade', { type: 'checkbox', value: v.allow_transfer })}
      ${nav}</form>
      <section class="card" id="assistente"><h2>Assistente de conteúdo (opcional)</h2><p>Gera sugestões de descrição, perguntas frequentes, retirada de kits e percurso <strong>somente</strong> a partir do regulamento salvo. O que não estiver no regulamento fica em branco para você completar. Nada é publicado sem sua revisão.</p>
      <p class="muted">${ai.featureReady('content') && req.org.status === 'active' ? 'Usa inteligência artificial (configurada pela administração da plataforma): o texto do regulamento é enviado ao provedor de IA para gerar as sugestões.' : ai.featureReady('content') ? 'Sem inteligência artificial por enquanto (ela fica disponível depois que a plataforma verificar e ativar a sua organização): seleciona trechos do próprio regulamento por palavras-chave.' : 'Sem inteligência artificial: seleciona trechos do próprio regulamento por palavras-chave.'}</p>
      <form method="post" action="/organizador/eventos/${ev.id}/assistente" ${ai.featureReady('content') && req.org.status === 'active' ? raw('data-busy="Gerando com IA… pode levar até 2 minutos. Não feche a página."') : ''}>${csrf(req)}<button class="btn btn-ghost btn-sm" ${v.regulation ? '' : 'disabled'}>Sugerir textos a partir do regulamento</button>${ai.featureReady('content') && req.org.status === 'active' ? html`<p class="hint busy-hint" data-busy-status aria-live="polite">Pode levar até 2 minutos.</p>` : ''}</form>${extra.ai || ''}</section>
      <h2>Questionário personalizado</h2>${tip('Pergunte apenas o necessário e informe a finalidade. As respostas ficam restritas à equipe autorizada.')}
      ${itemsTable(req, ev, 'question', ['Pergunta', 'Finalidade', 'Tipo', 'Modalidade', 'Obrigatória'], qs.map((q) => ({ id: q.id, label: `pergunta ${q.label}`, cells: [q.label, q.purpose || '—', { text: 'Texto', select: `Seleção (${json(q.options, []).join(', ')})`, checkbox: 'Confirmação' }[q.type], q.mn || 'Todas', q.required ? 'Sim' : 'Não'] })), { editHref: editHref('question') })}
      ${(() => { const ed = pick('question', qs); const x = ed || {};
        return formFor('question', ed, html`<div class="row">${field('label', 'Pergunta', { required: true, id: 'q-l', value: x.label })}${field('purpose', 'Finalidade (exibida ao atleta)', { required: true, id: 'q-p', value: x.purpose })}</div><div class="row">${field('type', 'Tipo', { options: [['text', 'Texto'], ['select', 'Seleção'], ['checkbox', 'Confirmação (sim)']], id: 'q-t', value: x.type })}${field('options', 'Opções (seleção, separadas por vírgula)', { id: 'q-o', value: ed ? json(x.options, []).join(', ') : '' })}${field('modality_id', 'Modalidade', { options: modOpts, id: 'q-m', value: x.modality_id ?? '' })}</div>${field('required', 'Obrigatória', { type: 'checkbox', id: 'q-r', value: Number(x.required) === 1 })}`,
          { title: 'Editar pergunta', note: noteBox('Respostas já dadas ficam guardadas com o texto da pergunta de quando foram respondidas. A pergunta editada vale para as próximas inscrições.') }); })()}`;
    }
    case 7: {
      const pts = await db.all('SELECT * FROM pickup_points WHERE event_id=?', ev.id);
      return html`<form method="post" action="${action}" novalidate>${csrf(req)}
      ${field('kit_pickup_info', 'Retirada dos kits: locais, datas, horários e documentos exigidos', { type: 'textarea', value: v.kit_pickup_info, required: true })}
      ${field('allow_third_party_pickup', 'Permitir retirada por terceiros (com registro de nome e documento)', { type: 'checkbox', value: v.allow_third_party_pickup })}
      ${kitConfirmField(v)}
      <div class="row">${field('support_email', 'E-mail de atendimento do evento', { type: 'email', value: v.support_email, required: true })}${field('support_phone', 'Telefone de atendimento do evento', { value: v.support_phone, required: true })}</div>
      ${field('faq_text', 'Perguntas frequentes (opcional)', { type: 'textarea', rows: 8, value: aiAssist.formatFaq(aiAssist.faqOf(v)), placeholder: 'P: Qual a idade mínima?\nR: 16 anos, com autorização do responsável.\n\nP: Posso retirar o kit de outra pessoa?\nR: Sim, com o documento do atleta.', hint: `Aparecem na página do evento e ajudam o atendente virtual. Comece a pergunta com "P:" e a resposta com "R:"; separe cada par com uma linha em branco. Até ${aiAssist.FAQ_MAX} perguntas. Para apagar, remova o par.` })}${nav}</form>
      <h2>Pontos de retirada</h2>${itemsTable(req, ev, 'point', ['Ponto'], pts.map((p) => ({ id: p.id, label: `ponto ${p.name}`, cells: [p.name] })), { editHref: editHref('point') })}${(() => { const ed = pick('point', pts); return formFor('point', ed, field('name', 'Nome do ponto (ex.: Loja Centro — Balcão 1)', { required: true, id: 'pt-n', value: ed?.name }), { title: `Editar ponto: ${ed?.name}` }); })()}`;
    }
    case 8: {
      const cps = await db.all('SELECT * FROM coupons WHERE event_id=?', ev.id);
      const paid = await isPaidEvent(ev.id); const act = await activation(req.org);
      return html`<form method="post" action="${action}">${csrf(req)}
      <p>Evento ${paid ? html`<strong>pago</strong> — exige recebimento configurado (${act.items.payments ? badge('configurado', 'ok') : html`${badge('pendente', 'warn')} <a href="/organizador/recebimentos">configurar</a>`}).` : html`<strong>gratuito</strong> — pode ser publicado sem integração financeira.`}</p>
      <p>Taxa de serviço da plataforma para este evento: <strong>${String(v.fee_percent).replace('.', ',')}%</strong> (definida pela administração).</p>
      ${field('fee_payer', 'Quem assume a taxa de serviço?', { value: v.fee_payer, options: [['athlete', 'Atleta (acrescida no pagamento)'], ['organizer', 'Organização (descontada do repasse)']] })}
      ${field('reservation_minutes', 'Tempo de reserva da vaga durante o pagamento (minutos)', { type: 'number', value: v.reservation_minutes, attrs: 'min="5" max="120"' })}
      ${field('allow_duplicate', 'Permitir mais de uma inscrição por CPF neste evento', { type: 'checkbox', value: v.allow_duplicate })}${nav}</form>
      <h2>Cupons e condições para grupos</h2>${itemsTable(req, ev, 'coupon', ['Código', 'Desconto', 'Mín. no pedido', 'Limite de usos'], cps.map((c) => ({ id: c.id, label: `cupom ${c.code}`, cells: [html`${c.code}${off(c)}`, c.percent_off ? `${c.percent_off}%` : brl(c.amount_off_cents), String(c.min_group), c.max_uses ?? 'Sem limite'] })), { editHref: editHref('coupon') })}
      ${await (async () => { const ed = pick('coupon', cps); const x = ed || {}; const used = ed ? Number((await db.one("SELECT COUNT(*) n FROM orders WHERE coupon_id=? AND status IN ('pending','paid','free')", ed.id)).n) : 0;
        return formFor('coupon', ed, html`<div class="row">${field('code', 'Código', { required: true, id: 'cp-c', value: x.code })}${field('percent_off', 'Desconto %', { type: 'number', attrs: 'min="1" max="100" step="any"', id: 'cp-p', value: x.percent_off ?? '' })}${field('amount_off', 'ou valor (R$)', { id: 'cp-a', value: x.amount_off_cents ? centsToInput(x.amount_off_cents) : '' })}${field('min_group', 'Mínimo de inscrições no pedido (grupos)', { type: 'number', value: ed ? x.min_group : 1, id: 'cp-g' })}${field('max_uses', 'Limite de usos', { type: 'number', id: 'cp-m', value: x.max_uses ?? '', attrs: used ? `min="${used}"` : '' })}</div>`,
          { title: `Editar cupom: ${x.code}`, note: used ? noteBox(`Este cupom já foi usado em ${used} pedido(s): o limite de usos não pode ficar abaixo disso. Pedidos já feitos mantêm o desconto aplicado.`) : '' }); })()}`;
    }
    default: {
      const pend = await publishChecklist(ev, req.org);
      return html`<p><a class="btn btn-ghost" href="/e/${ev.slug}" target="_blank">Ver prévia da página pública</a></p>
      ${pend.length ? html`<div class="alert alert-warn"><strong>Pendências para publicar:</strong><ul>${pend.map((p) => html`<li>${p.msg} <a href="${p.href}">Corrigir</a></li>`)}</ul></div>` : html`<div class="alert alert-success">Tudo pronto para publicar.</div>`}
      ${ev.status === 'draft' ? html`<form method="post" action="/organizador/eventos/${ev.id}/publicar">${csrf(req)}<button class="btn btn-lg" ${pend.length ? 'disabled' : ''}>Publicar evento</button></form>` : html`<p>Situação: ${require('../lib/statusLabels').statusBadge('event', ev.status)}. Alterações salvas aparecem imediatamente na página pública.</p>`}`;
    }
  }
}

async function loadEv(req) { const ev = await eventForOrg(Number(req.params.id), req.org.id); assertCan(req.member, 'events', ev.id); return ev; }

r.get('/eventos/:id/editar', async (req, res) => {
  const ev = await loadEv(req);
  const step = Math.min(9, Math.max(1, Number(req.query.etapa) || ev.wizard_step || 1));
  res.page({ title: `Editar — ${ev.name}`, wide: true, scripts: step === 2 ? ['/static/js/mapa.js'] : [], body: html`<section class="card wizard"><p><a href="/organizador/eventos/${ev.id}">← ${ev.name}</a> ${ev.status === 'draft' ? badge('Rascunho', 'muted') : badge('Publicado', 'ok')}</p>
  ${steps(STEPS.map((l, i) => ({ label: l, href: `/organizador/eventos/${ev.id}/editar?etapa=${i + 1}` })), step)}${await stepForm(req, ev, step)}</section>` });
});

r.post('/eventos/:id/editar', upload(3).fields([{ name: 'cover', maxCount: 1 }, { name: 'share_banner', maxCount: 1 }]), (req, res, next) => ((req.headers['content-type'] || '').startsWith('multipart') ? csrfAfterMultipart(req, res, next) : next()), async (req, res) => {
  const ev = await loadEv(req); const b = req.body; const step = Number(req.query.etapa) || 1;
  const set = {};
  if (step === 1) {
    if (!b.name?.trim()) throw new UserError('Informe o nome do evento.');
    const tz = TIMEZONES.includes(b.timezone) ? b.timezone : ev.timezone;
    Object.assign(set, { name: b.name.trim(), description: b.description || null, sport: SPORTS.includes(b.sport) ? b.sport : ev.sport, start_local: b.start_local || null, timezone: tz, start_utc: zonedToUtc(b.start_local, tz), capacity: b.capacity ? Number(b.capacity) : null });
    const cover = checkFile(req.files?.cover?.[0], ['image/png', 'image/jpeg', 'image/webp'], 'Capa');
    const banner = checkFile(req.files?.share_banner?.[0], ['image/png', 'image/jpeg'], 'Banner para compartilhamento');
    if (cover) set.cover_path = store(cover, { isPrivate: false });
    if (banner) set.share_banner_path = store(banner, { isPrivate: false });
    else if (b.remove_share_banner) set.share_banner_path = null;
    if (b.share_text !== undefined) { const t = String(b.share_text).replace(/\s+/g, ' ').trim(); if (t.length > 200) throw new UserError('O texto curto de divulgação deve ter até 200 caracteres.'); set.share_text = t || null; }
  } else if (step === 2) {
    Object.assign(set, { venue: b.venue || null, address: b.address || null, city: b.city || null, state: UF.includes(b.state) ? b.state : null, route_info: b.route_info || null, route_url: maps.parseWebUrl(b.route_url) });
    const c = maps.coordsFromForm(b); // undefined = formulário sem os campos do mapa (não muda o ponto)
    if (c !== undefined) Object.assign(set, { venue_lat: c ? c.lat : null, venue_lng: c ? c.lng : null });
  }
  else if (step === 3) Object.assign(set, { ranking_basis: b.ranking_basis === 'gun' ? 'gun' : 'net', review_days: Math.max(0, Math.min(60, Number(b.review_days) || 0)) });
  else if (step === 6) {
    Object.assign(set, { change_policy: b.change_policy || null, cancel_policy: b.cancel_policy || null, change_deadline_utc: zonedToUtc(b.change_deadline_local, ev.timezone), change_fee_cents: toCents(b.change_fee), allow_modality_change: b.allow_modality_change ? 1 : 0, allow_shirt_change: b.allow_shirt_change ? 1 : 0, allow_transfer: b.allow_transfer ? 1 : 0 });
    if ((b.regulation || '') !== (ev.regulation || '')) { set.regulation = b.regulation || null; set.regulation_version = ev.regulation_version + 1; }
  } else if (step === 7) {
    Object.assign(set, { kit_pickup_info: b.kit_pickup_info || null, allow_third_party_pickup: b.allow_third_party_pickup ? 1 : 0, support_email: b.support_email || null, support_phone: b.support_phone || null });
    if (b.kit_confirm_mode !== undefined) set.kit_confirm_mode = kitPickup.MODES[b.kit_confirm_mode] ? b.kit_confirm_mode : kitPickup.modeOf(ev);
    if (b.faq_text !== undefined) { const list = aiAssist.parseFaq(b.faq_text); set.faq = list.length ? JSON.stringify(list) : null; }
  }
  else if (step === 8) Object.assign(set, { fee_payer: b.fee_payer === 'organizer' ? 'organizer' : 'athlete', reservation_minutes: Math.max(5, Math.min(120, Number(b.reservation_minutes) || 15)), allow_duplicate: b.allow_duplicate ? 1 : 0 });
  const next = b.acao === 'avancar' ? Math.min(9, step + 1) : step;
  set.wizard_step = Math.max(ev.wizard_step, next); set.updated_at = nowIso();
  const keys = Object.keys(set);
  await db.run(`UPDATE events SET ${keys.map((k) => `${k}=?`).join(', ')} WHERE id=? AND org_id=?`, ...keys.map((k) => set[k]), ev.id, req.org.id);
  await audit(req, 'event.updated', { orgId: req.org.id, entity: 'event', entityId: ev.id, detail: { step, regulation_version: set.regulation_version, kit_confirm_mode: set.kit_confirm_mode && set.kit_confirm_mode !== ev.kit_confirm_mode ? set.kit_confirm_mode : undefined } });
  if (step === 2 && b.acao === 'localizar') { // sem JavaScript: salva o endereço e localiza no servidor
    const g = geoAllowed(req.user.id) ? await maps.geocode({ address: set.address, city: set.city, state: set.state }) : { ok: false, error: 'limit', message: GEO_LIMIT_MSG };
    await audit(req, 'event.geocoded', { orgId: req.org.id, entity: 'event', entityId: ev.id, detail: { found: g.ok, error: g.error, cached: g.cached || undefined } });
    if (g.ok) { await db.run('UPDATE events SET venue_lat=?, venue_lng=? WHERE id=? AND org_id=?', g.lat, g.lng, ev.id, req.org.id); res.flash('success', `Endereço salvo e localizado no mapa: ${g.label}. Confira o ponto (latitude ${g.lat}, longitude ${g.lng}) e ajuste se precisar.`); } else res.flash('error', `Endereço salvo. ${g.message}`);
    return res.redirect(303, `/organizador/eventos/${ev.id}/editar?etapa=2#mapa-local`);
  }
  if (b.acao !== 'avancar') res.flash('success', 'Rascunho salvo.');
  res.redirect(303, `/organizador/eventos/${ev.id}/editar?etapa=${next}`);
});

// Localização do endereço (Nominatim, no servidor): no máximo 20 consultas a cada 10 minutos por pessoa, além da
// fila de 1 por segundo para o servidor todo (src/lib/maps.js)
const GEO_LIMIT_MSG = 'Muitas consultas de endereço em pouco tempo. Aguarde alguns minutos ou marque o ponto no mapa, cole o link do Google Maps ou digite as coordenadas.';
/** Limite por pessoa numa janela de tempo (na memória deste processo). */
function windowLimiter(max, ms = 10 * 60000) {
  const hits = new Map();
  return (userId) => {
    const now = Date.now(); const list = (hits.get(userId) || []).filter((t) => now - t < ms);
    if (list.length >= max) { hits.set(userId, list); return false; }
    list.push(now); hits.set(userId, list);
    if (hits.size > 5000) hits.delete(hits.keys().next().value);
    return true;
  };
}
const geoAllowed = windowLimiter(20);
// Arquivo GPX: ler um arquivo de 5 MB ocupa o servidor por até meio segundo; no máximo 10 envios a cada 10 minutos por pessoa
const GPX_LIMIT = 10;
const gpxAllowed = windowLimiter(GPX_LIMIT);
/** Com JavaScript: localiza o endereço digitado (ainda não salvo) e devolve o ponto para o mapa. Não grava nada. */
r.post('/eventos/:id/localizar', async (req, res) => {
  const ev = await loadEv(req); const b = req.body || {};
  if (!geoAllowed(req.user.id)) return res.status(429).json({ ok: false, message: GEO_LIMIT_MSG });
  const pick = (k) => String(b[k] ?? ev[k] ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const g = await maps.geocode({ address: pick('address'), city: pick('city'), state: UF.includes(pick('state')) ? pick('state') : '' });
  await audit(req, 'event.geocoded', { orgId: req.org.id, entity: 'event', entityId: ev.id, detail: { found: g.ok, error: g.error, cached: g.cached || undefined } });
  res.set('Cache-Control', 'no-store').json(g.ok ? { ok: true, lat: g.lat, lng: g.lng, label: g.label } : { ok: false, message: g.message });
});

/** Percurso de uma modalidade: link https e/ou arquivo GPX (até 5 MB). Do GPX fica só o traçado limpo. */
r.post('/eventos/:id/modalidades/:mid/percurso', upload(maps.MAX_GPX_BYTES / 1048576).single('gpx'), (req, res, next) => ((req.headers['content-type'] || '').startsWith('multipart') ? csrfAfterMultipart(req, res, next) : next()), async (req, res) => {
  const ev = await loadEv(req); const mid = Number(req.params.mid); const b = req.body || {};
  const m = await db.one('SELECT * FROM modalities WHERE id=? AND event_id=?', mid, ev.id);
  if (!m) throw new UserError('Modalidade não encontrada.', 404);
  const url = maps.parseRouteUrl(b.route_url);
  if (req.file && req.file.size && !gpxAllowed(req.user.id)) throw new UserError(`Muitos arquivos GPX enviados em pouco tempo (até ${GPX_LIMIT} a cada 10 minutos). Aguarde alguns minutos e envie de novo.`, 429);
  const gpx = req.file && req.file.size ? maps.parseGpx(req.file.buffer) : null;
  await db.tx(async () => {
    await db.run('UPDATE modalities SET route_url=? WHERE id=? AND event_id=?', url, mid, ev.id);
    if (gpx) {
      await db.run(`INSERT INTO modality_routes(modality_id,event_id,points,point_count,distance_m,ascent_m,descent_m,updated_by,updated_at) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT (modality_id) DO UPDATE SET points=EXCLUDED.points, point_count=EXCLUDED.point_count, distance_m=EXCLUDED.distance_m, ascent_m=EXCLUDED.ascent_m, descent_m=EXCLUDED.descent_m, updated_by=EXCLUDED.updated_by, updated_at=EXCLUDED.updated_at`,
      mid, ev.id, JSON.stringify(gpx.points), gpx.points.length, gpx.distance_m, gpx.ascent_m, gpx.descent_m, req.user.id, nowIso());
    } else if (b.remove_gpx) await db.run('DELETE FROM modality_routes WHERE modality_id=? AND event_id=?', mid, ev.id);
  });
  await audit(req, 'event.route_updated', { orgId: req.org.id, entity: 'event', entityId: ev.id, detail: { modality: mid, link: url ? new URL(url).hostname : null, gpx: gpx ? { points: gpx.points.length, raw_points: gpx.raw_points, distance_m: gpx.distance_m } : b.remove_gpx ? 'removed' : undefined } });
  res.flash('success', gpx ? `Percurso de ${m.name} salvo: ${maps.fmtKm(gpx.distance_m)} km calculados pelo arquivo${gpx.ascent_m != null ? `, subida acumulada de ${gpx.ascent_m} m` : ''}. Guardamos só o traçado (${gpx.points.length} pontos).` : b.remove_gpx ? `Traçado de ${m.name} removido.` : `Percurso de ${m.name} salvo.`);
  res.redirect(303, `/organizador/eventos/${ev.id}/editar?etapa=2#percurso-mod-${mid}`);
});

const videosOff = () => new UserError('Os vídeos do YouTube estão desativados pela administração da plataforma.');
r.post('/eventos/:id/videos', async (req, res) => {
  const ev = await loadEv(req);
  if (!youtube.enabled()) throw videosOff();
  const yid = youtube.parseId(req.body.url);
  if (!yid) throw new UserError('Endereço do YouTube inválido. Use um link como https://www.youtube.com/watch?v=… ou https://youtu.be/…');
  if (await db.one('SELECT 1 FROM event_videos WHERE event_id=? AND youtube_id=?', ev.id, yid)) throw new UserError('Este vídeo já está no evento.');
  if ((await db.one('SELECT COUNT(*) n FROM event_videos WHERE event_id=?', ev.id)).n >= youtube.MAX_VIDEOS) throw new UserError(`Limite de ${youtube.MAX_VIDEOS} vídeos por evento.`);
  const chk = await youtube.verify(yid);
  if (!chk.ok) throw new UserError(chk.message);
  const title = String(req.body.title || '').replace(/\s+/g, ' ').trim().slice(0, 100) || chk.title || null;
  const id = await db.tx(async () => {
    const n = await db.one('SELECT COUNT(*) n, COALESCE(MAX(sort),0) m FROM event_videos WHERE event_id=?', ev.id);
    if (n.n >= youtube.MAX_VIDEOS) throw new UserError(`Limite de ${youtube.MAX_VIDEOS} vídeos por evento.`);
    return Number((await db.run('INSERT INTO event_videos(event_id,youtube_id,title,verified,sort,created_by) VALUES(?,?,?,?,?,?)', ev.id, yid, title, chk.verified ? 1 : 0, n.m + 1, req.user.id)).lastInsertRowid);
  });
  await audit(req, 'event.video_added', { orgId: req.org.id, entity: 'event', entityId: ev.id, detail: { video: id, youtube_id: yid, verified: !!chk.verified, reason: chk.reason || null } });
  res.flash(chk.verified ? 'success' : 'info', chk.verified ? 'Vídeo adicionado e conferido no YouTube.' : `Vídeo adicionado. ${chk.warning}`);
  res.redirect(303, `/organizador/eventos/${ev.id}/editar?etapa=1#videos`);
});
r.post('/eventos/:id/videos/:vid/:acao', async (req, res) => {
  const ev = await loadEv(req); const vid = Number(req.params.vid);
  if (!await db.one('SELECT 1 FROM event_videos WHERE id=? AND event_id=?', vid, ev.id)) throw new UserError('Vídeo não encontrado.', 404);
  if (req.params.acao === 'remover') await db.run('DELETE FROM event_videos WHERE id=? AND event_id=?', vid, ev.id);
  else if (req.params.acao === 'mover') await db.tx(async () => {
    const list = await db.all('SELECT id FROM event_videos WHERE event_id=? ORDER BY sort, id', ev.id);
    const i = list.findIndex((x) => Number(x.id) === vid); const j = req.body.dir === 'up' ? i - 1 : i + 1;
    if (j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
    for (const [k, x] of list.entries()) await db.run('UPDATE event_videos SET sort=? WHERE id=?', k + 1, x.id);
  });
  else throw new UserError('Ação inválida.');
  await audit(req, `event.video_${req.params.acao === 'remover' ? 'removed' : 'moved'}`, { orgId: req.org.id, entity: 'event', entityId: ev.id, detail: { video: vid } });
  res.redirect(303, `/organizador/eventos/${ev.id}/editar?etapa=1#videos`);
});

const multipartCsrf = (req, res, next) => ((req.headers['content-type'] || '').startsWith('multipart') ? csrfAfterMultipart(req, res, next) : next());
r.post('/eventos/:id/banners', upload(3).single('image'), multipartCsrf, async (req, res) => {
  const ev = await loadEv(req);
  const img = checkFile(req.file, ['image/png', 'image/jpeg', 'image/webp'], 'Banner');
  if (!img) throw new UserError('Escolha a imagem do banner.');
  const id = await db.tx(async () => {
    const n = (await db.one('SELECT COUNT(*) n, COALESCE(MAX(sort),0) m FROM event_banners WHERE event_id=?', ev.id));
    if (n.n >= MAX_BANNERS) throw new UserError(`Limite de ${MAX_BANNERS} banners por evento.`);
    return Number((await db.run('INSERT INTO event_banners(event_id,image_path,title,sort) VALUES(?,?,?,?)', ev.id, store(img, { isPrivate: false }), String(req.body.title || '').trim().slice(0, 80) || null, n.m + 1)).lastInsertRowid);
  });
  await audit(req, 'event.banner_added', { orgId: req.org.id, entity: 'event', entityId: ev.id, detail: { banner: id } });
  res.flash('success', 'Banner adicionado.');
  res.redirect(303, `/organizador/eventos/${ev.id}/editar?etapa=1#banners`);
});
r.post('/eventos/:id/banners/:bid/:acao', async (req, res) => {
  const ev = await loadEv(req); const bid = Number(req.params.bid);
  if (!await db.one('SELECT 1 FROM event_banners WHERE id=? AND event_id=?', bid, ev.id)) throw new UserError('Banner não encontrado.', 404);
  if (req.params.acao === 'remover') await db.run('DELETE FROM event_banners WHERE id=? AND event_id=?', bid, ev.id);
  else if (req.params.acao === 'mover') await db.tx(async () => {
    const list = await db.all('SELECT id FROM event_banners WHERE event_id=? ORDER BY sort, id', ev.id);
    const i = list.findIndex((x) => Number(x.id) === bid); const j = req.body.dir === 'up' ? i - 1 : i + 1;
    if (j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
    for (const [k, x] of list.entries()) await db.run('UPDATE event_banners SET sort=? WHERE id=?', k + 1, x.id);
  });
  else throw new UserError('Ação inválida.');
  await audit(req, `event.banner_${req.params.acao === 'remover' ? 'removed' : 'moved'}`, { orgId: req.org.id, entity: 'event', entityId: ev.id, detail: { banner: bid } });
  res.redirect(303, `/organizador/eventos/${ev.id}/editar?etapa=1#banners`);
});

const parsePairs = (s) => kitStock.parsePairs(s);
const optMod = async (ev, id) => { if (!id) return null; if (!await db.one('SELECT 1 FROM modalities WHERE id=? AND event_id=?', Number(id), ev.id)) throw new UserError('Modalidade inválida.'); return Number(id); };

r.post('/eventos/:id/itens/:type', async (req, res) => {
  const ev = await loadEv(req); const b = req.body; const t = req.params.type;
  const step = { modality: 2, category: 3, 'category-preset': 3, lot: 4, kit: 5, product: 5, question: 6, point: 7, coupon: 8 }[t];
  if (!step) throw new UserError('Tipo inválido.');
  await db.tx(async () => {
    if (t === 'modality') { if (!b.name) throw new UserError('Informe o nome.'); await db.run('INSERT INTO modalities(event_id,name,distance_km,capacity,start_time,sort) VALUES(?,?,?,?,?,?)', ev.id, b.name.trim(), b.distance_km ? Number(b.distance_km) : null, b.capacity ? Number(b.capacity) : null, b.start_time || null, (await db.one('SELECT COUNT(*) n FROM modalities WHERE event_id=?', ev.id)).n); }
    if (t === 'category') { if (!b.name) throw new UserError('Informe o nome.'); await db.run('INSERT INTO categories(event_id,modality_id,name,gender,min_age,max_age) VALUES(?,?,?,?,?,?)', ev.id, await optMod(ev, b.modality_id), b.name.trim(), ['M', 'F'].includes(b.gender) ? b.gender : 'any', b.min_age !== '' && b.min_age != null ? Number(b.min_age) : null, b.max_age !== '' && b.max_age != null ? Number(b.max_age) : null); }
    if (t === 'category-preset') {
      for (const g of ['F', 'M']) for (const [a, z] of [[0, 19], [20, 29], [30, 39], [40, 49], [50, 59], [60, 69], [70, null]]) await db.run('INSERT INTO categories(event_id,name,gender,min_age,max_age) VALUES(?,?,?,?,?)', ev.id, `${g === 'F' ? 'Feminino' : 'Masculino'} ${z == null ? `${a}+` : `${a}-${z}`}`, g, a, z);
    }
    if (t === 'lot') { if (!b.name) throw new UserError('Informe o nome do lote.'); const s = zonedToUtc(b.starts_local, ev.timezone), e = zonedToUtc(b.ends_local, ev.timezone); if (s && e && e <= s) throw new UserError('O fim do lote deve ser depois do início.'); const lk = lotsLib.parseLotForm(b); await db.run('INSERT INTO lots(event_id,modality_id,name,price_cents,kind,donation_item,starts_utc,ends_utc,quantity,sort) VALUES(?,?,?,?,?,?,?,?,?,?)', ev.id, await optMod(ev, b.modality_id), b.name.trim(), lk.price_cents, lk.kind, lk.donation_item, s, e, b.quantity ? Number(b.quantity) : null, Number(b.sort) || 0); }
    if (t === 'kit') { if (!b.name) throw new UserError('Informe o nome do kit.'); const sizes = parsePairs(b.sizes); const items = kitStock.parseKitItems(b); const id = Number((await db.run('INSERT INTO kits(event_id,name,description,extra_price_cents,has_shirt) VALUES(?,?,?,?,?)', ev.id, b.name.trim(), b.description || null, toCents(b.extra_price), sizes.length ? 1 : 0)).lastInsertRowid); for (const [s, n] of sizes) await db.run('INSERT INTO kit_sizes(kit_id,size,stock) VALUES(?,?,?)', id, s, n); for (const [i, [n, q]] of items.entries()) await db.run('INSERT INTO kit_items(kit_id,name,stock,sort) VALUES(?,?,?,?)', id, n, q, i); }
    if (t === 'product') { if (!b.name) throw new UserError('Informe o produto.'); const vs = parsePairs(b.variants); if (!vs.length) throw new UserError('Informe ao menos uma variação com estoque.'); const id = Number((await db.run('INSERT INTO products(event_id,name,price_cents) VALUES(?,?,?)', ev.id, b.name.trim(), toCents(b.price))).lastInsertRowid); for (const [l, n] of vs) await db.run('INSERT INTO product_variants(product_id,label,stock) VALUES(?,?,?)', id, l, n); }
    if (t === 'question') { if (!b.label || !b.purpose) throw new UserError('Informe pergunta e finalidade.'); const opts = b.type === 'select' ? String(b.options || '').split(',').map((x) => x.trim()).filter(Boolean) : []; if (b.type === 'select' && opts.length < 2) throw new UserError('Informe ao menos duas opções.'); await db.run('INSERT INTO questions(event_id,modality_id,label,purpose,type,options,required) VALUES(?,?,?,?,?,?,?)', ev.id, await optMod(ev, b.modality_id), b.label.trim(), b.purpose.trim(), ['text', 'select', 'checkbox'].includes(b.type) ? b.type : 'text', JSON.stringify(opts), b.required ? 1 : 0); }
    if (t === 'point') { if (!b.name) throw new UserError('Informe o nome.'); await db.run('INSERT INTO pickup_points(event_id,name) VALUES(?,?)', ev.id, b.name.trim()); }
    if (t === 'coupon') { if (!b.code || (!b.percent_off && !b.amount_off)) throw new UserError('Informe código e desconto.'); await db.run('INSERT INTO coupons(event_id,code,percent_off,amount_off_cents,min_group,max_uses) VALUES(?,?,?,?,?,?)', ev.id, b.code.trim().toUpperCase(), b.percent_off ? Number(b.percent_off) : null, b.amount_off ? toCents(b.amount_off) : null, Math.max(1, Number(b.min_group) || 1), b.max_uses ? Number(b.max_uses) : null); }
  });
  await audit(req, `event.item_added.${t}`, { orgId: req.org.id, entity: 'event', entityId: ev.id });
  res.redirect(303, `/organizador/eventos/${ev.id}/editar?etapa=${step}`);
});

// ---------- Edição dos itens do assistente (botão "Editar" de cada tabela) ----------
// Inscrições e pedidos guardam o próprio valor, o item da doação e as respostas (com o texto da pergunta),
// então editar vale para as próximas inscrições. O que já foi usado não pode ficar inconsistente: modalidade
// travada em lote e categoria com inscrições; vagas, quantidade, estoque e limite de usos não ficam abaixo do usado.
const EDIT = { modality: ['modalities', 2], category: ['categories', 3], lot: ['lots', 4], kit: ['kits', 5], product: ['products', 5], question: ['questions', 6], point: ['pickup_points', 7], coupon: ['coupons', 8] };
const reqText = (v, msg, max = 200) => { const t = String(v ?? '').replace(/\s+/g, ' ').trim(); if (!t) throw new UserError(msg); return t.slice(0, max); };
const optInt = (v, msg, min = 1) => { if (v === '' || v == null) return null; const n = Number(v); if (!Number.isSafeInteger(n) || n < min) throw new UserError(msg); return n; };
const sameId = (a, b) => String(a ?? '') === String(b ?? '');
/** Modalidade do formulário. Campo desabilitado (item com inscrições) não é enviado: mantém a atual. */
async function keptModality(ev, cur, b, usedSql, what) {
  if (b.modality_id === undefined) return cur.modality_id ?? null;
  const m = await optMod(ev, b.modality_id);
  if (!sameId(m, cur.modality_id) && await db.one(usedSql, cur.id)) throw new UserError(`${what} já tem inscrições: a modalidade não pode ser trocada. Para outra modalidade, crie um item novo.`);
  return m;
}
const EDITORS = {
  async modality(ev, cur, b) {
    const name = reqText(b.name, 'Informe o nome.', 80);
    const distance_km = b.distance_km === '' || b.distance_km == null ? null : Number(String(b.distance_km).replace(',', '.'));
    if (distance_km != null && !(distance_km >= 0)) throw new UserError('Distância inválida.');
    const capacity = optInt(b.capacity, 'Vagas: use um número inteiro a partir de 1, ou deixe em branco para sem limite.');
    const used = await counts.modality(cur.id);
    if (capacity != null && capacity < used) throw new UserError(`As vagas não podem ficar abaixo das ${used} inscrições já feitas nesta modalidade.`);
    const after = { name, distance_km, capacity, start_time: String(b.start_time || '').trim() || null };
    await db.run('UPDATE modalities SET name=?, distance_km=?, capacity=?, start_time=? WHERE id=?', after.name, after.distance_km, after.capacity, after.start_time, cur.id);
    return after;
  },
  async category(ev, cur, b) {
    const name = reqText(b.name, 'Informe o nome.', 80);
    const min_age = optInt(b.min_age, 'Idade mínima inválida.', 0), max_age = optInt(b.max_age, 'Idade máxima inválida.', 0);
    if (min_age != null && max_age != null && max_age < min_age) throw new UserError('A idade máxima deve ser maior ou igual à mínima.');
    const after = { name, modality_id: await keptModality(ev, cur, b, 'SELECT 1 FROM registrations WHERE category_id=?', 'Esta categoria'), gender: ['M', 'F'].includes(b.gender) ? b.gender : 'any', min_age, max_age };
    await db.run('UPDATE categories SET name=?, modality_id=?, gender=?, min_age=?, max_age=? WHERE id=?', after.name, after.modality_id, after.gender, after.min_age, after.max_age, cur.id);
    return after;
  },
  async lot(ev, cur, b) {
    const name = reqText(b.name, 'Informe o nome do lote.', 120);
    const s = zonedToUtc(b.starts_local, ev.timezone), e = zonedToUtc(b.ends_local, ev.timezone);
    if (s && e && e <= s) throw new UserError('O fim do lote deve ser depois do início.');
    const lk = lotsLib.parseLotForm(b);
    const modality_id = await keptModality(ev, cur, b, 'SELECT 1 FROM registrations WHERE lot_id=?', 'Este lote');
    const quantity = optInt(b.quantity, 'Quantidade inválida: use um número inteiro a partir de 1, ou deixe em branco para sem limite.');
    const used = await counts.lot(cur.id);
    if (quantity != null && quantity < used) throw new UserError(`A quantidade não pode ficar abaixo das ${used} inscrições já feitas neste lote.`);
    const after = { modality_id, name, price_cents: lk.price_cents, kind: lk.kind, donation_item: lk.donation_item, starts_utc: s, ends_utc: e, quantity, sort: Number(b.sort) || 0 };
    await db.run('UPDATE lots SET modality_id=?, name=?, price_cents=?, kind=?, donation_item=?, starts_utc=?, ends_utc=?, quantity=?, sort=? WHERE id=?',
      after.modality_id, after.name, after.price_cents, after.kind, after.donation_item, after.starts_utc, after.ends_utc, after.quantity, after.sort, cur.id);
    return after;
  },
  async kit(ev, cur, b) { // camisetas e itens: página Estoque do kit (com histórico de movimentações)
    const after = { name: reqText(b.name, 'Informe o nome do kit.', 120), description: String(b.description || '').trim() || null, extra_price_cents: toCents(b.extra_price) };
    await db.run('UPDATE kits SET name=?, description=?, extra_price_cents=? WHERE id=?', after.name, after.description, after.extra_price_cents, cur.id);
    return after;
  },
  async product(ev, cur, b) {
    const name = reqText(b.name, 'Informe o produto.', 120);
    const price_cents = toCents(b.price);
    const wanted = parsePairs(b.variants);
    if (!wanted.length) throw new UserError('Informe ao menos uma variação com estoque.');
    const key = (l) => kitStock.norm(l);
    if (new Set(wanted.map(([l]) => key(l))).size !== wanted.length) throw new UserError('Há variações repetidas.');
    const old = await db.all('SELECT * FROM product_variants WHERE product_id=? ORDER BY id', cur.id);
    cur.variants = old.map((v) => `${v.label}:${v.stock}`).join(', '); // para a auditoria (antes)
    for (const v of old) {
      const w = wanted.find(([l]) => key(l) === key(v.label)); const sold = Number(await counts.variant(v.id));
      if (!w) {
        if (await db.one('SELECT 1 FROM order_items WHERE variant_id=?', v.id)) throw new UserError(`A variação "${v.label}" já foi vendida e não pode sair da lista. Para parar de vender, deixe o estoque igual ao vendido (${sold}).`);
        await db.run('DELETE FROM product_variants WHERE id=?', v.id);
      } else {
        if (w[1] < sold) throw new UserError(`O estoque de "${v.label}" não pode ficar abaixo do já reservado ou vendido (${sold}).`);
        await db.run('UPDATE product_variants SET label=?, stock=? WHERE id=?', w[0], w[1], v.id);
      }
    }
    for (const [l, n] of wanted) if (!old.some((v) => key(v.label) === key(l))) await db.run('INSERT INTO product_variants(product_id,label,stock) VALUES(?,?,?)', cur.id, l, n);
    await db.run('UPDATE products SET name=?, price_cents=? WHERE id=?', name, price_cents, cur.id);
    return { name, price_cents, variants: wanted.map(([l, n]) => `${l}:${n}`).join(', ') };
  },
  async question(ev, cur, b) {
    const label = reqText(b.label, 'Informe pergunta e finalidade.', 300); const purpose = reqText(b.purpose, 'Informe pergunta e finalidade.', 300);
    const type = ['text', 'select', 'checkbox'].includes(b.type) ? b.type : 'text';
    const opts = type === 'select' ? String(b.options || '').split(',').map((x) => x.trim()).filter(Boolean) : [];
    if (type === 'select' && opts.length < 2) throw new UserError('Informe ao menos duas opções.');
    const options = JSON.stringify(opts);
    // texto, tipo ou opções mudaram: nova versão (as respostas antigas guardam o texto e a versão da época)
    const version = Number(cur.version || 1) + (label !== cur.label || type !== cur.type || options !== (cur.options || '[]') ? 1 : 0);
    const after = { label, purpose, type, options, modality_id: await optMod(ev, b.modality_id), required: b.required ? 1 : 0, version };
    await db.run('UPDATE questions SET label=?, purpose=?, type=?, options=?, modality_id=?, required=?, version=? WHERE id=?', after.label, after.purpose, after.type, after.options, after.modality_id, after.required, after.version, cur.id);
    return after;
  },
  async point(ev, cur, b) {
    const after = { name: reqText(b.name, 'Informe o nome.', 120) };
    await db.run('UPDATE pickup_points SET name=? WHERE id=?', after.name, cur.id);
    return after;
  },
  async coupon(ev, cur, b) {
    const code = reqText(b.code, 'Informe código e desconto.', 40).replace(/\s+/g, '').toUpperCase();
    const percent_off = b.percent_off === '' || b.percent_off == null ? null : Number(String(b.percent_off).replace(',', '.'));
    if (percent_off != null && !(percent_off > 0 && percent_off <= 100)) throw new UserError('Desconto % deve ficar entre 1 e 100.');
    const amount_off_cents = b.amount_off ? toCents(b.amount_off) : null;
    if (!percent_off && !amount_off_cents) throw new UserError('Informe código e desconto.');
    if (percent_off && amount_off_cents) throw new UserError('Informe o desconto em % ou em valor (R$), não os dois.');
    if (await db.one('SELECT 1 FROM coupons WHERE event_id=? AND code=? AND id<>?', ev.id, code, cur.id)) throw new UserError(`Já existe o cupom ${code} neste evento.`);
    const min_group = Math.max(1, optInt(b.min_group, 'Mínimo de inscrições inválido.') || 1);
    const max_uses = optInt(b.max_uses, 'Limite de usos inválido: use um número inteiro a partir de 1, ou deixe em branco para sem limite.');
    const used = Number((await db.one("SELECT COUNT(*) n FROM orders WHERE coupon_id=? AND status IN ('pending','paid','free')", cur.id)).n);
    if (max_uses != null && max_uses < used) throw new UserError(`O limite de usos não pode ficar abaixo dos ${used} pedido(s) que já usaram este cupom.`);
    const after = { code, percent_off, amount_off_cents, min_group, max_uses };
    await db.run('UPDATE coupons SET code=?, percent_off=?, amount_off_cents=?, min_group=?, max_uses=? WHERE id=?', after.code, after.percent_off, after.amount_off_cents, after.min_group, after.max_uses, cur.id);
    return after;
  },
};

r.post('/eventos/:id/itens/:type/:itemId/editar', async (req, res) => {
  const ev = await loadEv(req); const t = req.params.type; const id = Number(req.params.itemId);
  if (!EDIT[t]) throw new UserError('Tipo inválido.');
  const [tbl, step] = EDIT[t];
  const after = await db.tx(async () => {
    const cur = await db.one(`SELECT * FROM ${tbl} WHERE id=? AND event_id=? FOR UPDATE`, id, ev.id);
    if (!cur) throw new UserError('Item não encontrado.', 404);
    const a = await EDITORS[t](ev, cur, req.body);
    return { a, before: Object.fromEntries(Object.keys(a).map((k) => [k, cur[k] ?? null])) };
  });
  await audit(req, `event.item_updated.${t}`, { orgId: req.org.id, entity: 'event', entityId: ev.id, detail: { id, antes: after.before, depois: after.a } });
  const nome = after.a.name || after.a.label || after.a.code;
  res.flash('success', nome ? `"${nome}" atualizado.` : 'Alterações salvas.');
  res.redirect(303, `/organizador/eventos/${ev.id}/editar?etapa=${step}`);
});

r.post('/eventos/:id/itens/:type/:itemId/remover', async (req, res) => {
  const ev = await loadEv(req); const t = req.params.type; const id = Number(req.params.itemId);
  const map = { modality: ['modalities', 'modality_id', 2], category: ['categories', 'category_id', 3], lot: ['lots', 'lot_id', 4], kit: ['kits', 'kit_id', 5], product: ['products', null, 5], question: ['questions', null, 6], point: ['pickup_points', null, 7], coupon: ['coupons', 'coupon_id', 8] }[t];
  if (!map) throw new UserError('Tipo inválido.');
  const [tbl, fk, step] = map;
  if (!await db.one(`SELECT 1 FROM ${tbl} WHERE id=? AND event_id=?`, id, ev.id)) throw new UserError('Item não encontrado.', 404);
  const used = fk === 'coupon_id' ? await db.one('SELECT 1 FROM orders WHERE coupon_id=?', id) : fk ? await db.one(`SELECT 1 FROM registrations WHERE ${fk}=?`, id) : t === 'product' ? await db.one('SELECT 1 FROM order_items i JOIN product_variants v ON v.id=i.variant_id WHERE v.product_id=?', id) : null;
  if (t === 'question') { await db.run('UPDATE questions SET active=0 WHERE id=?', id); } // preserva respostas e versão
  else if (used) { if (t === 'product') await db.run('UPDATE products SET active=0 WHERE id=?', id); else if (t === 'coupon') await db.run('UPDATE coupons SET active=0 WHERE id=?', id); else throw new UserError('Item já utilizado em inscrições: não pode ser removido. Ajuste vagas ou período.'); }
  else await db.tx(async () => { if (t === 'kit') { await db.run('DELETE FROM kit_sizes WHERE kit_id=?', id); await db.run('DELETE FROM kit_items WHERE kit_id=?', id); await db.run('DELETE FROM kit_stock_moves WHERE kit_id=?', id); } if (t === 'product') await db.run('DELETE FROM product_variants WHERE product_id=?', id); if (t === 'modality') { await db.run('DELETE FROM categories WHERE modality_id=?', id); await db.run('DELETE FROM lots WHERE modality_id=?', id); await db.run('DELETE FROM modality_routes WHERE modality_id=?', id); } await db.run(`DELETE FROM ${tbl} WHERE id=?`, id); });
  await audit(req, `event.item_removed.${t}`, { orgId: req.org.id, entity: 'event', entityId: ev.id, detail: { id } });
  res.redirect(303, `/organizador/eventos/${ev.id}/editar?etapa=${step}`);
});

r.post('/eventos/:id/publicar', async (req, res) => {
  const ev = await loadEv(req);
  const pend = await publishChecklist(ev, req.org);
  if (pend.length) throw new UserError(`Não foi possível publicar: ${pend.map((p) => p.msg).join(' ')}`);
  await db.run("UPDATE events SET status='published', published_at=?, regulation_version=GREATEST(regulation_version,1) WHERE id=? AND status='draft'", nowIso(), ev.id);
  await audit(req, 'event.published', { orgId: req.org.id, entity: 'event', entityId: ev.id });
  res.flash('success', 'Evento publicado!');
  res.redirect(303, `/organizador/eventos/${ev.id}`);
});
r.post('/eventos/:id/status', async (req, res) => {
  const ev = await loadEv(req); const to = req.body.status;
  const allowed = { closed: ['published'], published: ['closed'], cancelled: ['published', 'closed', 'draft'], completed: ['published', 'closed'] }[to];
  if (!allowed || !allowed.includes(ev.status)) throw new UserError('Mudança de situação não permitida.');
  if (to === 'published' && (await publishChecklist(ev, req.org)).length) throw new UserError('Há pendências para reabrir as inscrições.');
  await db.run('UPDATE events SET status=?, updated_at=? WHERE id=?', to, nowIso(), ev.id);
  if (to === 'cancelled') {
    const emails = await db.all("SELECT DISTINCT u.email FROM registrations g JOIN users u ON u.id=g.buyer_user_id WHERE g.event_id=? AND g.status='confirmed'", ev.id);
    for (const e of emails) await require('../lib/core').sendMail(e.email, `Evento cancelado — ${ev.name}`, `O organizador cancelou o evento ${ev.name}. Acompanhe em Minhas inscrições as orientações de reembolso conforme a política do evento.`, 'event_updates');
  }
  await audit(req, 'event.status', { orgId: req.org.id, entity: 'event', entityId: ev.id, detail: { from: ev.status, to } });
  res.redirect(303, `/organizador/eventos/${ev.id}`);
});
r.post('/eventos/:id/duplicar', async (req, res) => {
  const ev = await loadEv(req);
  const id = await db.tx(async () => {
    const cols = ['name', 'description', 'sport', 'timezone', 'venue', 'address', 'city', 'state', 'route_info', 'route_url', 'cover_path', 'share_banner_path', 'share_text', 'regulation', 'change_policy', 'cancel_policy', 'allow_transfer', 'allow_modality_change', 'allow_shirt_change', 'change_fee_cents', 'kit_pickup_info', 'faq', 'support_phone', 'support_email', 'fee_percent', 'fee_payer', 'reservation_minutes', 'allow_duplicate', 'capacity', 'ranking_basis', 'review_days', 'allow_third_party_pickup', 'kit_confirm_mode', 'venue_lat', 'venue_lng'];
    const vals = cols.map((c) => (c === 'name' ? `${ev.name} (cópia)` : ev[c]));
    const nid = Number((await db.run(`INSERT INTO events(org_id,slug,status,wizard_step,regulation_version,${cols.join(',')}) VALUES(?,?,'draft',1,0,${cols.map(() => '?').join(',')})`, req.org.id, await uniqueSlug(`${ev.name} copia`), ...vals)).lastInsertRowid);
    const modMap = {};
    for (const m of await db.all('SELECT * FROM modalities WHERE event_id=?', ev.id)) modMap[m.id] = Number((await db.run('INSERT INTO modalities(event_id,name,distance_km,capacity,start_time,sort,route_url) VALUES(?,?,?,?,?,?,?)', nid, m.name, m.distance_km, m.capacity, m.start_time, m.sort, m.route_url)).lastInsertRowid);
    for (const rt of await db.all('SELECT * FROM modality_routes WHERE event_id=?', ev.id)) if (modMap[rt.modality_id]) await db.run('INSERT INTO modality_routes(modality_id,event_id,points,point_count,distance_m,ascent_m,descent_m,updated_by,updated_at) VALUES(?,?,?,?,?,?,?,?,?)', modMap[rt.modality_id], nid, rt.points, rt.point_count, rt.distance_m, rt.ascent_m, rt.descent_m, req.user.id, nowIso());
    for (const c of await db.all('SELECT * FROM categories WHERE event_id=?', ev.id)) await db.run('INSERT INTO categories(event_id,modality_id,name,gender,min_age,max_age) VALUES(?,?,?,?,?,?)', nid, modMap[c.modality_id] ?? null, c.name, c.gender, c.min_age, c.max_age);
    for (const l of await db.all('SELECT * FROM lots WHERE event_id=?', ev.id)) await db.run('INSERT INTO lots(event_id,modality_id,name,price_cents,kind,donation_item,quantity,sort) VALUES(?,?,?,?,?,?,?,?)', nid, modMap[l.modality_id] ?? null, l.name, l.price_cents, l.kind, l.donation_item, l.quantity, l.sort); // períodos precisam ser redefinidos
    for (const k of await db.all('SELECT * FROM kits WHERE event_id=?', ev.id)) { const kid = Number((await db.run('INSERT INTO kits(event_id,name,description,extra_price_cents,has_shirt) VALUES(?,?,?,?,?)', nid, k.name, k.description, k.extra_price_cents, k.has_shirt)).lastInsertRowid); for (const s of await db.all('SELECT * FROM kit_sizes WHERE kit_id=?', k.id)) await db.run('INSERT INTO kit_sizes(kit_id,size,stock) VALUES(?,?,?)', kid, s.size, s.stock); for (const x of await db.all('SELECT * FROM kit_items WHERE kit_id=?', k.id)) await db.run('INSERT INTO kit_items(kit_id,name,stock,limits_sales,sort) VALUES(?,?,?,?,?)', kid, x.name, x.stock, x.limits_sales, x.sort); }
    for (const p of await db.all('SELECT * FROM products WHERE event_id=? AND active=1', ev.id)) { const pid = Number((await db.run('INSERT INTO products(event_id,name,description,price_cents) VALUES(?,?,?,?)', nid, p.name, p.description, p.price_cents)).lastInsertRowid); for (const v of await db.all('SELECT * FROM product_variants WHERE product_id=?', p.id)) await db.run('INSERT INTO product_variants(product_id,label,stock) VALUES(?,?,?)', pid, v.label, v.stock); }
    for (const q of await db.all('SELECT * FROM questions WHERE event_id=? AND active=1', ev.id)) await db.run('INSERT INTO questions(event_id,modality_id,label,purpose,type,options,required) VALUES(?,?,?,?,?,?,?)', nid, modMap[q.modality_id] ?? null, q.label, q.purpose, q.type, q.options, q.required);
    for (const p of await db.all('SELECT * FROM pickup_points WHERE event_id=?', ev.id)) await db.run('INSERT INTO pickup_points(event_id,name) VALUES(?,?)', nid, p.name);
    for (const bn of await db.all('SELECT * FROM event_banners WHERE event_id=? ORDER BY sort, id', ev.id)) await db.run('INSERT INTO event_banners(event_id,image_path,title,sort) VALUES(?,?,?,?)', nid, bn.image_path, bn.title, bn.sort);
    for (const v of await db.all('SELECT * FROM event_videos WHERE event_id=? ORDER BY sort, id', ev.id)) await db.run('INSERT INTO event_videos(event_id,youtube_id,title,verified,sort,created_by) VALUES(?,?,?,?,?,?)', nid, v.youtube_id, v.title, v.verified, v.sort, req.user.id);
    return nid;
  });
  await audit(req, 'event.duplicated', { orgId: req.org.id, entity: 'event', entityId: id, detail: { from: ev.id } });
  res.flash('success', 'Evento duplicado como rascunho, sem inscrições, transações ou resultados. Redefina data e períodos dos lotes.');
  res.redirect(303, `/organizador/eventos/${id}/editar?etapa=1`);
});

// Assistente de conteúdo: sugestões ficam em rascunho até aprovação explícita
// Com a função "Assistente de conteúdo" ativa na Central de IA, a IA lê só o regulamento salvo; sem ela, extração por regras.
const MISSING_HINT = 'Não encontrado no regulamento — complete manualmente.';
r.post('/eventos/:id/assistente', async (req, res) => {
  const ev = await loadEv(req);
  if (!String(ev.regulation || '').trim()) throw new UserError('Salve o regulamento antes de pedir sugestões.');
  const sug = await aiAssist.suggestContent(ev, { orgId: req.org.id, allowAi: req.org.status === 'active' });
  const llm = sug.source === 'llm';
  if (llm) await audit(req, 'event.ai_content_suggested', { orgId: req.org.id, entity: 'event', entityId: ev.id, detail: { provider: sug.provider, model: sug.model, regulation_version: ev.regulation_version, missing: sug.missing } });
  const miss = (label) => sug.missing.includes(label);
  const block = html`<div class="ai-box" role="region" aria-label="Sugestões do assistente"><p>${badge(llm ? 'Sugestão gerada por IA — revise' : 'Extração automática do regulamento — revise', 'info')}${llm ? html` <span class="muted">${sug.providerLabel} · feita só a partir do regulamento salvo (versão ${String(ev.regulation_version || 0)})</span>` : ''}</p>
    ${sug.aiError ? html`<div class="alert alert-warn">Não foi possível usar a inteligência artificial agora. ${sug.aiError} Abaixo, a extração automática de trechos do regulamento.</div>` : ''}
    ${sug.truncated ? html`<div class="alert alert-info">O regulamento é muito longo: só o começo foi lido pela IA. Confira as informações do restante.</div>` : ''}
    ${sug.missing.length ? html`<div class="alert alert-warn"><strong>Não encontrado no regulamento — complete manualmente:</strong> ${sug.missing.join(', ')}. O assistente não inventa informações.</div>` : ''}
    ${sug.warnings?.length ? html`<div class="alert alert-warn"><strong>Confira antes de aplicar:</strong> estas sugestões citam números que não aparecem no regulamento — ${sug.warnings.map((w) => `${w.field}: ${w.numbers.join(', ')}`).join(' · ')}. Corrija ou apague o trecho.</div>` : ''}
    <form method="post" action="/organizador/eventos/${ev.id}/assistente/aplicar">${csrf(req)}
    ${field('description', 'Descrição sugerida', { type: 'textarea', value: sug.description, rows: 5, id: 'ai-desc', hint: miss(llm ? 'descrição do evento' : 'descrição geral') ? MISSING_HINT : '' })}
    ${llm ? field('faq_text', 'Perguntas frequentes sugeridas', { type: 'textarea', value: aiAssist.formatFaq(sug.faq), rows: 8, id: 'ai-faq', hint: miss('perguntas frequentes') ? MISSING_HINT : 'Formato "P: pergunta" e "R: resposta", com linha em branco entre os pares. Ao aplicar, entram junto das perguntas já publicadas (sem repetir); edite ou apague as que não quiser.' }) : ''}
    ${field('route_info', 'Percurso sugerido', { type: 'textarea', value: sug.route_info, id: 'ai-route', hint: miss('percurso') ? MISSING_HINT : '' })}
    ${field('kit_pickup_info', 'Retirada de kits sugerida', { type: 'textarea', value: sug.kit_pickup_info, id: 'ai-kit', hint: miss('retirada de kits') ? MISSING_HINT : '' })}
    ${llm ? '' : html`<p class="muted">Programação e premiação identificadas: ${sug.schedule || '—'} / ${sug.awards || '—'}</p>`}
    <p class="hint">Campos deixados em branco não alteram o evento.</p>
    <button class="btn btn-sm">Aprovar e aplicar ao rascunho</button> <a href="/organizador/eventos/${ev.id}/editar?etapa=6">Descartar</a></form></div>`;
  res.page({ title: 'Assistente de conteúdo', wide: true, body: html`<section class="card wizard"><p><a href="/organizador/eventos/${ev.id}/editar?etapa=6">← Voltar ao regulamento</a></p>${await stepForm(req, ev, 6, { ai: block })}</section>` });
});
r.post('/eventos/:id/assistente/aplicar', async (req, res) => {
  const ev = await loadEv(req); const b = req.body;
  const faqAdd = aiAssist.parseFaq(b.faq_text);
  const faq = faqAdd.length ? JSON.stringify(aiAssist.mergeFaq(aiAssist.faqOf(ev), faqAdd)) : '';
  await db.run('UPDATE events SET description=COALESCE(NULLIF(?,\'\'),description), route_info=COALESCE(NULLIF(?,\'\'),route_info), kit_pickup_info=COALESCE(NULLIF(?,\'\'),kit_pickup_info), faq=COALESCE(NULLIF(?,\'\'),faq), updated_at=? WHERE id=?', b.description || '', b.route_info || '', b.kit_pickup_info || '', faq, nowIso(), ev.id);
  const fields = ['description', 'route_info', 'kit_pickup_info'].filter((k) => String(b[k] || '').trim());
  await audit(req, 'event.ai_content_approved', { orgId: req.org.id, entity: 'event', entityId: ev.id, detail: { fields, faq: faqAdd.length } });
  res.flash('success', `Textos aprovados aplicados ao evento. Revise as etapas 1, 2 e 7${faqAdd.length ? ' (perguntas frequentes na etapa 7)' : ''}.`);
  res.redirect(303, `/organizador/eventos/${ev.id}/editar?etapa=1`);
});

module.exports = r;
