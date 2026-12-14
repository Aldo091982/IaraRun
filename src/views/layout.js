'use strict';
const config = require('../config');
const { html, raw, esc } = require('../lib/util');
const { MODE_LABEL } = require('../lib/payments');

const APP_NAME = process.env.APP_NAME || 'Largada';
// Nome no topo: a parte final "Run" (ex.: IaraRun) fica em amarelo-tucupi
const brandName = () => { const m = /^(.+?)(Run)$/i.exec(APP_NAME); return m ? `${esc(m[1])}<span class="brand-run">${esc(m[2])}</span>` : esc(APP_NAME); };
// Versão dos arquivos estáticos: muda a cada versão publicada/reinício, forçando o navegador a baixar CSS e JS novos
const ASSET_V = `${require('../../package.json').version}-${Date.now().toString(36)}`;

function nav(req) {
  const u = req.user;
  const ctx = req.session?.context || 'athlete';
  const orgs = req.memberships || [];
  const links = [html`<a href="/eventos">Eventos</a>`, html`<a href="/organizadores">Para organizadores</a>`];
  if (!u) return html`${links}<a href="/entrar">Entrar</a><a class="btn btn-sm" href="/cadastro">Criar conta</a>`;
  const ctxOptions = [html`<option value="athlete" ${ctx === 'athlete' ? 'selected' : ''}>Atleta</option>`,
    ...orgs.map((m) => html`<option value="org:${m.org_id}" ${ctx === `org:${m.org_id}` ? 'selected' : ''}>Organizador · ${m.trade_name || m.legal_name || 'Empresa em cadastro'}</option>`),
    u.is_admin ? html`<option value="admin" ${ctx === 'admin' ? 'selected' : ''}>Administração</option>` : ''];
  const home = ctx === 'admin' ? '/admin' : ctx.startsWith('org:') ? '/organizador' : '/minha-conta';
  return html`${links}<a href="${home}">Meu painel</a>
    <form method="post" action="/contexto" class="ctx-switch">${csrf(req)}
      <label class="sr-only" for="ctx">Perfil em uso</label>
      <select id="ctx" name="context" onchange="this.form.submit()">${ctxOptions}</select>
      <noscript><button class="btn btn-sm">Trocar</button></noscript>
    </form>
    <a class="nav-user" href="/minha-conta/perfil" title="Meu perfil">${avatar(u, 'sm')}<span class="nav-user-name">${String(u.name || '').trim().split(/\s+/).find((p) => !/^\[?demo\]?$/i.test(p)) || ''}</span></a>
    <form method="post" action="/sair" class="logout-form">${csrf(req)}<button class="btn-logout"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></svg>Sair</button></form>`;
}

/** Foto de perfil ou, sem foto, as iniciais do nome. */
function avatar(u, size = 'md') {
  const initials = String(u?.name || '?').trim().split(/\s+/).filter((p) => !/^\[?demo\]?$/i.test(p)).slice(0, 2).map((p) => p[0]).join('').toUpperCase() || '?';
  return u?.avatar_path
    ? html`<img class="avatar avatar-${size}" src="/media/${u.avatar_path}" alt="" loading="lazy">`
    : html`<span class="avatar avatar-${size} avatar-initials" aria-hidden="true">${initials}</span>`;
}

/**
 * Marca opaca da conta (não identifica a pessoa): o navegador compara com a dona dos ingressos guardados para uso
 * sem internet e apaga a cópia ao sair ou ao entrar com outra conta. Também enviada no cabeçalho X-Ticket-Owner.
 */
const accountTag = (userId) => require('node:crypto').createHmac('sha256', String(config.sessionSecret || '')).update(`ingressos:${userId}`).digest('base64url').slice(0, 22);

const csrf = (req) => html`<input type="hidden" name="_csrf" value="${req.csrfToken || ''}">`;

/** Metatags de prévia (Open Graph e Twitter Card), sempre com URLs absolutas. */
function shareMeta(req, { title, description, image, imageWidth, imageHeight, url, ogType }) {
  const abs = (u) => (/^https?:\/\//.test(u) ? u : `${config.baseUrl}${u.startsWith('/') ? '' : '/'}${u}`);
  const img = image ? abs(image) : `${config.baseUrl}/static/img/og-default.png`;
  const dims = image ? { w: imageWidth, h: imageHeight } : { w: 1200, h: 630 };
  const canonical = abs(url || String(req.originalUrl || '/').split('?')[0]);
  const t = title || APP_NAME;
  const d = description || 'Inscrições em corridas e eventos esportivos, kits e resultados.';
  return [['property', 'og:site_name', APP_NAME], ['property', 'og:locale', 'pt_BR'], ['property', 'og:type', ogType || 'website'], ['property', 'og:title', t], ['property', 'og:description', d], ['property', 'og:url', canonical],
    ['property', 'og:image', img], ...(dims.w ? [['property', 'og:image:width', dims.w], ['property', 'og:image:height', dims.h]] : []), ['property', 'og:image:alt', t],
    ['name', 'twitter:card', 'summary_large_image'], ['name', 'twitter:title', t], ['name', 'twitter:description', d], ['name', 'twitter:image', img]]
    .map(([k, n, v]) => `<meta ${k}="${n}" content="${esc(v)}">`).join('') + `<link rel="canonical" href="${esc(canonical)}">`;
}

// Ícone do WhatsApp (Simple Icons, CC0)
const WA_ICON = '<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true" focusable="false"><path fill="currentColor" d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z"/></svg>';

/**
 * Convite do rodapé: abre o WhatsApp da plataforma com a mensagem de patrocínio já escrita.
 * O desenho é um número de peito com o espaço do patrocinador vazio ("Sua marca aqui"); o painel inteiro é clicável
 * (o link é o botão, esticado por CSS), e o leitor de tela ouve título, texto e um único link.
 */
function sponsorCta() {
  const { whatsapp, message } = config.sponsor;
  if (!whatsapp) return '';
  const text = message || `Olá! Vim pelo site do ${APP_NAME} e quero ser patrocinador. Podem me passar mais informações?`;
  const href = `https://wa.me/${whatsapp}?text=${encodeURIComponent(text)}`;
  return `<section class="patrocinio" aria-labelledby="patrocinio-titulo">
<div class="patrocinio-bib" aria-hidden="true"><span class="patrocinio-bib-slot">Sua marca aqui</span><span class="patrocinio-bib-num">001</span></div>
<div class="patrocinio-text"><h2 class="patrocinio-title" id="patrocinio-titulo">Quer ver sua marca na largada?</h2><p>Seja patrocinador das corridas e eventos esportivos do Pará e divulgue sua marca para atletas e público.</p></div>
<div class="patrocinio-acao"><a class="patrocinio-btn" href="${esc(href)}" target="_blank" rel="noopener"><span class="patrocinio-btn-ico">${WA_ICON}</span>Chamar no WhatsApp</a><p class="patrocinio-nota">Abre o WhatsApp com a mensagem pronta.</p></div>
</section>`;
}

/**
 * Trilha oficial no rodapé de todas as páginas: "Chegando na Amazônia", de Renato Rosas, com os direitos autorais
 * e, logo abaixo, o portfólio do artista em PDF. Sem JS, aparece o tocador do navegador; com JS (public/js/app.js),
 * um botão Ouvir/Pausar e a música continua de onde estava ao trocar de página.
 * Começa sozinha (data-trilha-auto) nas páginas do público e do atleta: tenta tocar ao abrir e, se o navegador
 * bloquear som automático, toca no primeiro toque, clique ou tecla. Quem pausa não ouve de novo sozinho.
 * Nas áreas da equipe (administração, organizador, retirada do kit e leitura do QR do kit em /k/) não começa sozinha.
 */
const NO_AUTO = /^\/(admin|organizador|k)(\/|$)/;
const TRILHA = {
  title: 'Chegando na Amazônia', artist: 'Renato Rosas',
  audio: '/static/audio/chegando-na-amazonia-renato-rosas.mp3', pdf: '/static/docs/portfolio-renato-rosas.pdf', pdfSize: '7 MB',
};
function trilha(req) {
  const t = TRILHA;
  const auto = !NO_AUTO.test(String(req?.originalUrl || '').split('?')[0]); // originalUrl: req.path é relativo ao router
  return `<section class="trilha" data-trilha${auto ? ' data-trilha-auto="1"' : ''} aria-labelledby="trilha-titulo">
<div class="trilha-head"><button type="button" class="trilha-btn" data-trilha-btn aria-pressed="false" hidden><span class="trilha-ico" aria-hidden="true">▶</span><span data-trilha-label>Ouvir</span></button>
<div><p class="trilha-kicker">♪ Trilha oficial da ${esc(APP_NAME)}</p><h2 class="trilha-title" id="trilha-titulo">“${esc(t.title)}” — ${esc(t.artist)}</h2></div></div>
<audio class="trilha-audio" data-trilha-audio src="${t.audio}" preload="none" controls loop>Seu navegador não toca áudio. <a href="${t.audio}">Baixar a música</a>.</audio>
<p class="trilha-rights">Música “${esc(t.title)}” © ${esc(t.artist)}. Todos os direitos autorais reservados ao autor. Proibida a reprodução, cópia ou uso sem autorização.</p>
<p class="trilha-pdf"><a href="${t.pdf}" target="_blank" rel="noopener"><span aria-hidden="true">📄</span> Conheça o artista: abrir o portfólio do ${esc(t.artist)}</a> <span>(PDF, ${t.pdfSize})</span></p>
</section>`;
}

/** scripts/styles: arquivos extras (caminhos locais em /static) carregados só na página que usa. */
function page(req, { title, body, wide = false, description, image, imageWidth, imageHeight, url, ogType, scripts = [], styles = [] }) {
  const flash = req.flash || [];
  const demoBanner = config.isProd ? '' : html`<div class="env-banner" role="note">Ambiente de ${config.env === 'test' ? 'testes' : 'desenvolvimento'} · Pagamentos: ${MODE_LABEL[config.mp.mode]} · E-mails vão para a <a href="/dev/caixa-de-saida">caixa de saída local</a></div>`;
  const consent = req.cookies?.cookie_consent;
  const analytics = consent === 'all' && (config.analytics.ga || config.analytics.metaPixel)
    ? raw(`${config.analytics.ga ? `<script async src="https://www.googletagmanager.com/gtag/js?id=${esc(config.analytics.ga)}"></script><script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments)}gtag('js',new Date());gtag('config','${esc(config.analytics.ga)}');</script>` : ''}`)
    : '';
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title ? `${title} · ${APP_NAME}` : APP_NAME)}</title>${description ? `<meta name="description" content="${esc(description)}">` : ''}
${shareMeta(req, { title, description, image, imageWidth, imageHeight, url, ogType })}
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Montserrat:wght@400;500;600;700;800&display=swap"><link rel="stylesheet" href="/static/css/app.css?v=${ASSET_V}"><script src="/static/js/app.js?v=${ASSET_V}" defer></script>${styles.map((f) => `<link rel="stylesheet" href="${esc(f)}?v=${ASSET_V}">`).join('')}${scripts.map((f) => `<script src="${esc(f)}?v=${ASSET_V}" defer></script>`).join('')}
<link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="#0b0b0b"><meta name="color-scheme" content="light">
<link rel="icon" href="/static/img/favicon.ico?v=4" sizes="32x32"><link rel="icon" type="image/svg+xml" href="/static/img/icon.svg?v=4">
<link rel="apple-touch-icon" href="/static/img/apple-touch-icon.png?v=3"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><meta name="apple-mobile-web-app-title" content="${esc(APP_NAME)}"><meta name="format-detection" content="telephone=no">${analytics}</head>
<body${req.user ? ` data-account="${accountTag(req.user.id)}"` : ''}><a class="skip" href="#conteudo">Pular para o conteúdo</a>${demoBanner}
<header class="topbar"><div class="wrap topbar-in"><a class="brand" href="/"><img class="brand-logo" src="/static/img/logo-mark.svg?v=${ASSET_V}" alt="" width="52" height="52">${brandName()}</a>
<button class="menu-toggle" aria-expanded="false" aria-controls="menu">Menu</button><nav id="menu" class="nav" aria-label="Principal">${nav(req)}</nav></div></header>
<main id="conteudo" class="${wide ? 'wrap wide' : 'wrap'}">${flash.map((f) => `<div class="alert alert-${esc(f.type)}" role="${f.type === 'error' ? 'alert' : 'status'}" data-flash>${esc(f.msg)}</div>`).join('')}${body}</main>
<footer class="footer"><div class="wrap">${sponsorCta()}${trilha(req)}<p><strong>${APP_NAME}</strong> — plataforma de eventos esportivos.</p>
<p><a class="install-link" href="/instalar">📲 Instalar o app no celular</a></p>
<p><a href="/legal/terms">Termos de Uso</a> · <a href="/legal/privacy">Política de Privacidade</a> · <a href="/legal/organizer">Termos do Organizador</a> · <a href="/api/docs">API</a></p><p class="footer-credit">Desenvolvido por <a href="https://sabertecnologia.tech/" target="_blank" rel="noopener">Saber Tecnologia</a></p></div></footer>
${consent ? '' : `<div class="cookie" role="dialog" aria-label="Preferências de privacidade"><p>Usamos cookies essenciais para login e segurança. Cookies de medição (Google Analytics/Meta Pixel) só são ativados com sua autorização.</p><form method="post" action="/privacidade/cookies"><input type="hidden" name="_csrf" value="${esc(req.csrfToken || '')}"><button name="choice" value="essential" class="btn btn-ghost btn-sm">Somente essenciais</button> <button name="choice" value="all" class="btn btn-sm">Aceitar medição</button></form></div>`}
<div class="install-banner" data-install-banner hidden role="dialog" aria-label="Instalar o app">
  <img src="/static/img/icon-192.png?v=3" alt="" width="48" height="48">
  <div class="install-text"><strong>Instale o ${esc(APP_NAME)}</strong><span data-install-hint>Acesso rápido às suas inscrições, kit e resultados, direto da tela inicial.</span></div>
  <div class="install-actions"><button type="button" class="btn btn-sm" data-install>Instalar</button><button type="button" class="install-close" data-install-close aria-label="Agora não">✕</button></div>
</div>
<div class="ios-sheet" data-install-sheet hidden role="dialog" aria-modal="true" aria-labelledby="install-sheet-title">
  <div class="ios-sheet-box">
    <h2 id="install-sheet-title">Instalar o app</h2>
    <div data-install-sheet-body></div>
    <button type="button" class="btn btn-block" data-install-sheet-close>Entendi</button>
    <p class="center"><a href="/instalar">Ver todas as opções</a></p>
  </div>
  <div class="ios-arrow" data-ios-arrow hidden aria-hidden="true">▼</div>
</div>
</body></html>`;
}

// ---------- componentes ----------
const badge = (label, tone = 'muted') => html`<span class="badge badge-${tone}">${label}</span>`;
function field(name, label, { value = '', type = 'text', required, hint, error, attrs = '', options, rows, placeholder, id } = {}) {
  const fid = id || `f-${name.replace(/[^a-z0-9_-]/gi, '-')}`;
  const describedBy = [hint ? `${fid}-hint` : '', error ? `${fid}-err` : ''].filter(Boolean).join(' ');
  const common = `id="${esc(fid)}" name="${esc(name)}" ${required ? 'required' : ''} ${describedBy ? `aria-describedby="${describedBy}"` : ''} ${error ? 'aria-invalid="true"' : ''} ${placeholder ? `placeholder="${esc(placeholder)}"` : ''} ${attrs}`;
  let input;
  if (options) input = `<select ${common}>${options.map((o) => { const [v, l] = Array.isArray(o) ? o : [o, o]; return `<option value="${esc(v)}" ${String(v) === String(value ?? '') ? 'selected' : ''}>${esc(l)}</option>`; }).join('')}</select>`;
  else if (type === 'textarea') input = `<textarea ${common} rows="${rows || 4}">${esc(value)}</textarea>`;
  else if (type === 'checkbox') return raw(`<div class="field field-check"><input type="checkbox" ${common} value="1" ${value ? 'checked' : ''}><label for="${esc(fid)}">${label instanceof require('../lib/util').Raw ? label : esc(label)}</label>${hint ? `<small id="${fid}-hint" class="hint">${esc(hint)}</small>` : ''}${error ? `<small id="${fid}-err" class="err">${esc(error)}</small>` : ''}</div>`);
  else input = `<input type="${type}" ${common} value="${esc(value)}">`;
  return raw(`<div class="field${error ? ' has-error' : ''}"><label for="${esc(fid)}">${esc(label)}${required ? ' <span class="req" aria-hidden="true">*</span>' : ''}</label>${input}${hint ? `<small id="${fid}-hint" class="hint">${esc(hint)}</small>` : ''}${error ? `<small id="${fid}-err" class="err">${esc(error)}</small>` : ''}</div>`);
}
const empty = (msg, action) => html`<div class="empty"><p>${msg}</p>${action || ''}</div>`;
const tip = (msg) => html`<p class="tip" role="note"><span aria-hidden="true">💡</span> ${msg}</p>`;
function steps(list, current) {
  return html`<ol class="steps" aria-label="Etapas">${list.map((s, i) => html`<li class="${i + 1 === current ? 'current' : i + 1 < current ? 'done' : ''}" ${i + 1 === current ? raw('aria-current="step"') : ''}>${s.href && i + 1 !== current ? html`<a href="${s.href}">${s.label}</a>` : s.label}</li>`)}</ol>
    <p class="steps-label">Etapa ${current} de ${list.length}: <strong>${list[current - 1].label}</strong></p>`;
}
function table(headers, rows, { emptyMsg = 'Nenhum registro.' } = {}) {
  if (!rows.length) return empty(emptyMsg);
  return html`<div class="table-wrap"><table><thead><tr>${headers.map((h) => html`<th scope="col">${h}</th>`)}</tr></thead><tbody>${rows.map((r) => html`<tr>${r.map((c) => html`<td>${c}</td>`)}</tr>`)}</tbody></table></div>`;
}
/** Carrossel leve: rolagem com scroll-snap (funciona sem JS); botões e pontos ganham comportamento com JS. */
const ext = (href) => (/^https:/.test(href) ? raw('rel="noopener" target="_blank"') : '');
const dup = (it) => Boolean(it.href && it.button); // o botão da legenda já é o link: a imagem vira decorativa
function carousel(items, { label = 'Destaques', id = 'carrossel' } = {}) {
  if (!items.length) return '';
  const n = items.length;
  return html`<section class="carousel" aria-roledescription="carrossel" aria-label="${label}" data-carousel>
  <div class="carousel-track" id="${id}" tabindex="0">${items.map((it, i) => html`<div class="carousel-slide" id="${id}-${i + 1}" role="group" aria-roledescription="slide" aria-label="${i + 1} de ${n}${it.title ? `: ${it.title}` : ''}">
    ${it.href ? html`<a class="carousel-media" href="${it.href}" ${ext(it.href)}${dup(it) ? raw(' tabindex="-1" aria-hidden="true"') : ''}>` : raw('<div class="carousel-media">')}<img src="${it.src}" alt="${dup(it) || it.title ? '' : (it.alt || '')}" loading="${i ? 'lazy' : 'eager'}" decoding="async">${it.href ? raw('</a>') : raw('</div>')}
    ${it.title || it.subtitle || it.button ? html`<div class="carousel-caption">${it.title ? html`<strong>${it.title}</strong>` : ''}${it.subtitle ? html`<span>${it.subtitle}</span>` : ''}${it.button && it.href ? html`<a class="btn btn-sm" href="${it.href}" ${ext(it.href)}>${it.button}</a>` : ''}</div>` : ''}</div>`)}</div>
  ${n > 1 ? html`<div class="carousel-nav"><button type="button" class="carousel-btn" data-carousel-prev aria-controls="${id}" aria-label="Anterior" hidden>‹</button>
    <div class="carousel-dots">${items.map((it, i) => html`<a href="#${id}-${i + 1}" aria-label="Ir para ${i + 1} de ${n}">${i + 1}</a>`)}</div>
    <button type="button" class="carousel-btn" data-carousel-next aria-controls="${id}" aria-label="Próximo" hidden>›</button></div><p class="sr-only" aria-live="polite" data-carousel-status></p>` : ''}</section>`;
}
const errorsBox = (errs) => (errs && errs.length ? html`<div class="alert alert-error" role="alert"><strong>Corrija os itens abaixo para continuar:</strong><ul>${errs.map((e) => html`<li>${e}</li>`)}</ul></div>` : '');

module.exports = { accountTag, carousel, page, csrf, badge, field, empty, tip, steps, table, errorsBox, avatar, APP_NAME, ASSET_V };
