'use strict';
/**
 * "Meus ingressos" (/minha-conta/ingressos): um ingresso por participante, com QR Code grande para a retirada do kit.
 * - Acesso: participante, comprador (vê quem inscreveu) — demais contas recebem 404. Regras em src/lib/tickets.js.
 * - Sem internet: só estas páginas levam o cabeçalho X-Ticket-Offline e podem ser guardadas pelo service worker
 *   (public/sw.js, cache "ingressos-v1"). O cabeçalho X-Ticket-Owner (marca opaca da conta) faz a cópia ser apagada
 *   ao sair ou ao entrar com outra conta. Nenhuma outra página privada vai para esse cache.
 */
const express = require('express');
const tickets = require('../lib/tickets');
const { html, raw, esc, fmtDate, fmtTime, tzLabel, maskCpf, maskEmail, nowIso, slugify, NotFound, UserError } = require('../lib/util');
const { requireUser } = require('../lib/guards');
const { csrf, field, badge, empty, accountTag, APP_NAME } = require('../views/layout');
const db = require('../db');
const kitPickup = require('../lib/kitPickup');
const { audit } = require('../lib/core');
const { receiptView } = require('../views/kitReceipt');
const { accountNav } = require('./athlete');

const r = express.Router();
r.use(requireUser);

const SAVED_TZ = 'America/Sao_Paulo'; // sem JavaScript; com JavaScript, o horário é mostrado no fuso do aparelho
const dayMonth = (iso, tz) => new Intl.DateTimeFormat('pt-BR', { timeZone: tz, day: '2-digit', month: '2-digit' }).format(new Date(iso));
const savedAt = (iso, tz = SAVED_TZ) => `${dayMonth(iso, tz)} às ${fmtTime(iso, tz)}`;
const paragraphs = (t) => String(t || '').split(/\n{2,}|\r\n\r\n/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');

/** Cabeçalhos das páginas que podem ficar salvas no aparelho (e só elas). */
function offlineHeaders(req, res) {
  res.set({ 'X-Ticket-Offline': '1', 'X-Ticket-Owner': accountTag(req.user.id), 'Cache-Control': 'private, no-store', Vary: 'Cookie' });
}
/** Aviso escondido: o service worker o mostra na cópia salva (aberta quando não há internet). */
const offlineNote = (iso) => html`<div class="alert alert-warn offline-note" role="status" data-offline-note="1" hidden>Sem internet (ou conexão lenta) — mostrando a versão salva em <span data-saved-at="${iso}">${savedAt(iso)}</span>.</div>`;
const when = (g) => (g.start_utc ? `${fmtDate(g.start_utc, g.timezone)} · ${fmtTime(g.start_utc, g.timezone)} (horário de ${tzLabel(g.timezone)})` : 'Data a definir');
const placeOf = (g) => [g.venue, g.address, g.city && g.state ? `${g.city}/${g.state}` : g.city].filter(Boolean).join(' — ');

function card(req, g, past) {
  const forOther = tickets.roleOf(req.user, g) === 'buyer' && g.user_id !== req.user.id;
  return html`<article class="card ticket-card${past ? ' is-past' : ''}">
    <h3>${g.event_name}</h3><p class="muted">${when(g)}</p>
    <p><strong>${g.name}</strong>${g.bib ? html` · nº <strong>${g.bib}</strong>` : ''} · ${g.modality}</p>
    ${forOther ? html`<p>${badge('Inscrito por você', 'info')}</p>` : ''}
    ${g.donation_item ? html`<p class="donation-tag"><span aria-hidden="true">🥫</span> Doação: ${g.donation_item}</p>` : ''}
    <p><a class="btn btn-block" href="/minha-conta/ingressos/${g.id}">Abrir ingresso</a></p></article>`;
}

r.get('/', async (req, res) => {
  const { upcoming, past } = await tickets.listFor(req.user);
  const now = nowIso();
  offlineHeaders(req, res);
  res.page({ title: 'Meus ingressos', wide: true, scripts: ['/static/js/ingressos.js'], body: html`<h1>Meus ingressos</h1>${accountNav('/minha-conta/ingressos')}
  ${offlineNote(now)}
  <p class="muted">Um ingresso por participante, com o QR Code para a retirada do kit. Os ingressos das próximas provas ficam salvos neste aparelho para abrir mesmo sem internet (no app instalado ou no navegador). Ao sair da conta, a cópia salva é apagada.</p>
  <section aria-labelledby="t-next"><h2 id="t-next">Próximos</h2>${upcoming.length ? html`<div class="grid">${upcoming.map((g) => card(req, g, false))}</div>` : empty('Nenhum ingresso para as próximas provas.', html`<a class="btn" href="/eventos">Encontrar eventos</a>`)}</section>
  ${past.length ? html`<section aria-labelledby="t-past"><h2 id="t-past">Anteriores</h2><div class="grid">${past.map((g) => card(req, g, true))}</div></section>` : ''}
  <div hidden data-ticket-cache="${JSON.stringify(upcoming.map((g) => `/minha-conta/ingressos/${g.id}`))}"></div>` });
});

async function load(req) {
  const g = await tickets.loadFor(req.user, Number(req.params.id));
  if (!g) throw new NotFound('Ingresso não encontrado.');
  return g;
}

/**
 * Retirada do kit no ingresso: situação, link do comprovante (itens, assinatura, histórico) e, quando o evento pede
 * o aceite no app, o pedido "Confirme o recebimento do seu kit" com os dois botões (routes abaixo e lib/kitPickup.js).
 */
function pickupBlock(req, g, pickup, points, ackRole) {
  const receipt = `/minha-conta/ingressos/${g.id}/retirada`;
  return html`<section class="ticket-pickup" aria-labelledby="t-pickup"><h2 id="t-pickup">Retirada do kit</h2>
    <p>${pickup ? badge(`Kit retirado em ${savedAt(pickup.picked_at, g.timezone)}`, 'ok') : badge('Kit ainda não retirado', 'warn')}${pickup?.point ? html` <span class="muted">${pickup.point}</span>` : ''}${pickup?.third_party_name ? html` <span class="muted">· retirado por ${pickup.third_party_name}</span>` : ''}${pickup ? html`<span data-online-only> — <a href="${receipt}">ver comprovante</a></span>` : ''}</p>
    ${pickup?.ack_status === 'pending' ? (ackRole ? html`<div class="ack-box no-print" role="region" aria-labelledby="t-ack"><h3 id="t-ack">Confirme o recebimento ${ackRole === 'buyer' ? `do kit de ${g.name}` : 'do seu kit'}</h3>
      <p>A equipe do evento registrou a entrega. Confira os itens no comprovante e responda (leva um toque).${ackRole === 'buyer' ? ' Você responde como quem fez a inscrição, e o comprovante mostra isso.' : ''}</p>
      <div data-online-only><form method="post" action="${receipt}/confirmar">${csrf(req)}<button class="btn btn-lg btn-block">${ackRole === 'buyer' ? 'Confirmo que o kit foi recebido' : 'Confirmo que recebi meu kit'}</button></form>
      <p><a class="btn btn-ghost btn-block" href="${receipt}#contestar">Não recebi / veio errado</a></p></div>
      <p class="offline-only">Para responder, abra o ingresso com internet.</p></div>`
      : html`<p class="muted">Aguardando ${g.name} confirmar o recebimento do kit pela conta dele(a).</p>`) : ''}
    ${pickup?.ack_status === 'confirmed' ? html`<p>${badge('Recebimento do kit confirmado', 'ok')}</p>` : pickup?.ack_status === 'contested' ? html`<p>${badge('Problema informado à organização do evento', 'danger')}</p>` : ''}
    ${g.kit_pickup_info ? html`<div class="prose">${raw(paragraphs(g.kit_pickup_info))}</div>` : html`<p class="muted">Local e horário de retirada a divulgar pelo organizador.</p>`}
    ${points.length ? html`<p><strong>Pontos de retirada:</strong> ${points.map((p) => p.name).join(' · ')}</p>` : ''}
  </section>`;
}

r.get('/:id', async (req, res) => {
  const g = await load(req);
  const now = nowIso();
  offlineHeaders(req, res); // também quando não vale mais: a cópia salva no aparelho é atualizada
  const back = html`<p class="no-print"><a href="/minha-conta/ingressos">← Meus ingressos</a></p>`;
  if (g.status !== 'confirmed') {
    const isBuyer = g.buyer_user_id === req.user.id;
    return res.page({ title: 'Ingresso indisponível', body: html`<div class="ticket-page">${back}${offlineNote(now)}<section class="card narrow"><h1>Ingresso indisponível</h1>
      <p><strong>${g.event_name}</strong> · ${g.name}</p>
      ${g.status === 'reserved' ? html`<p>A inscrição está aguardando pagamento. O ingresso aparece assim que o pagamento for confirmado.</p>${isBuyer ? html`<p><a class="btn" href="/pedido/${g.code}">Ver pedido e pagar</a></p>` : ''}`
        : html`<p>${g.status === 'expired' ? 'A reserva expirou sem pagamento.' : g.status === 'refunded' ? 'A inscrição foi reembolsada.' : 'A inscrição foi cancelada.'} Este ingresso não vale para a retirada do kit.</p>`}</section></div>` });
  }
  const [svg, extras, pickup, points] = [await tickets.qrSvg(g), await tickets.extrasOf(g), await tickets.pickupOf(g), await tickets.pickupPoints(g.event_id)];
  const ackRole = pickup?.ack_status === 'pending' ? await kitPickup.ackRole(req.user, g) : null;
  const isBuyer = g.buyer_user_id === req.user.id;
  const place = placeOf(g);
  const kitText = g.kit ? `${g.kit}${g.kit_size ? ` · camiseta ${g.kit_size}` : ''}` : 'Sem kit';
  const fileName = `ingresso-${slugify(g.event_name).slice(0, 40)}-${g.bib || g.id}`;
  res.page({ title: `Ingresso — ${g.event_name}`, scripts: ['/static/js/ingressos.js'], body: html`<div class="ticket-page">${back}${offlineNote(now)}
  <article class="ticket" id="ingresso" aria-labelledby="t-event" data-ticket data-file="${fileName}" data-brand="${APP_NAME}" data-event="${g.event_name}" data-when="${when(g)}" data-where="${place}"
    data-name="${g.name}" data-bib="${g.bib || 'a definir'}" data-modality="${`${g.modality}${g.category ? ` · ${g.category}` : ''}`}" data-kit="${kitText}" data-donation="${g.donation_item || ''}" data-code="${g.code}">
    <header class="ticket-head"><span class="ticket-brand">${APP_NAME} · Ingresso</span><h1 id="t-event">${g.event_name}</h1><p>${when(g)}</p>${place ? html`<p>${place}</p>` : ''}</header>
    <div class="ticket-qr" role="img" aria-label="QR Code de retirada do kit de ${g.name}">${raw(svg)}</div>
    <p class="ticket-qr-hint">Apresente este QR Code na retirada do kit. Ele não contém seus dados pessoais.</p>
    <dl class="ticket-data">
      <div><dt>Participante</dt><dd><strong>${g.name}</strong></dd></div>
      <div><dt>CPF</dt><dd>${maskCpf(g.cpf)}</dd></div>
      <div><dt>Número de peito</dt><dd class="ticket-bib">${g.bib || 'a definir'}</dd></div>
      <div><dt>Modalidade</dt><dd>${g.modality}</dd></div>
      <div><dt>Categoria</dt><dd>${g.category || 'a definir'}</dd></div>
      <div><dt>Kit</dt><dd>${kitText}</dd></div>
      ${extras.length ? html`<div><dt>Produtos extras</dt><dd>${extras.map((i) => `${i.qty}× ${i.name} (${i.label})${i.registration_id ? '' : ' — do pedido'}${i.picked_up_at ? ' — entregue' : ''}`).join('; ')}</dd></div>` : ''}
      ${g.donation_item ? html`<div class="ticket-donation"><dt>Doação</dt><dd>Leve <strong>${g.donation_item}</strong> na retirada do kit</dd></div>` : ''}
      <div><dt>Pedido</dt><dd>${isBuyer ? html`<a href="/pedido/${g.code}">${g.code}</a>` : g.code}</dd></div>
    </dl>
    ${pickupBlock(req, g, pickup, points, ackRole)}
  </article>
  <section class="card ticket-actions no-print" aria-label="Salvar ou enviar o ingresso">
    <div class="ticket-buttons"><button type="button" class="btn" data-ticket-png hidden>Salvar imagem do ingresso</button>
    <button type="button" class="btn btn-ghost" data-print>Imprimir / salvar PDF</button>
    <a class="btn btn-ghost" href="/minha-conta/ingressos/${g.id}/qr.png" download="${fileName}-qr.png" data-online-only>Baixar só o QR Code</a></div>
    <p class="hint" data-ticket-png-status aria-live="polite"></p><div data-ticket-png-out></div>
    ${tickets.canSend(req.user, g) ? html`<form method="post" action="/minha-conta/ingressos/${g.id}/enviar" class="ticket-send" data-online-only>${csrf(req)}
      <p>Você fez esta inscrição para <strong>${g.name}</strong>. Envie o ingresso para o e-mail informado (${maskEmail(g.email)}), com o resumo e o link. Para abrir o QR Code, a pessoa entra no site com esse e-mail.</p>
      <button class="btn btn-ghost">Enviar ingresso ao participante</button><small class="hint">Até ${String(tickets.SEND_LIMIT.perTicket)} envios por ingresso a cada 24 horas.</small></form>`
      : tickets.canSend({ ...req.user, email_verified_at: req.user.email_verified_at || 'x' }, g) ? html`<p class="hint ticket-send" data-online-only>Para enviar este ingresso a ${g.name}, confirme antes o e-mail da sua conta (o link está em <a href="/minha-conta">Minha conta</a>).</p>` : ''}
    <p class="offline-only hint">Sem internet: o QR Code acima vale normalmente na retirada do kit. Enviar o ingresso e baixar o QR Code separado precisam de internet.</p>
  </section></div>` });
});

r.get('/:id/qr.png', async (req, res) => {
  const g = await load(req);
  if (g.status !== 'confirmed') throw new NotFound('Ingresso não encontrado.');
  res.set({ 'Cache-Control': 'private, no-store', 'Content-Disposition': 'inline; filename="qr-ingresso.png"' }).type('image/png').send(await tickets.qrPng(g));
});

r.post('/:id/enviar', async (req, res) => {
  const g = await load(req);
  if (!tickets.canSend(req.user, g)) throw new UserError('Este ingresso não pode ser enviado por você.', 403);
  await tickets.sendToParticipant(req, g);
  res.flash('success', `Ingresso enviado para ${maskEmail(g.email)}.`);
  res.redirect(303, `/minha-conta/ingressos/${g.id}`);
});

// ---------- Comprovante de retirada do kit e aceite do atleta (regras em lib/kitPickup.js) ----------
// Só o participante e quem fez a inscrição (load → 404 para as demais contas). Não vai para a cópia sem internet.
async function loadReceipt(req) {
  const g = await load(req);
  const rc = await kitPickup.receiptFor(g.id);
  if (!rc) throw new NotFound('Comprovante não encontrado: o kit ainda não foi retirado.');
  return { g, rc, e: await db.one('SELECT * FROM events WHERE id=?', g.event_id) };
}
r.get('/:id/retirada', async (req, res) => {
  const { g, rc, e } = await loadReceipt(req);
  const base = `/minha-conta/ingressos/${g.id}/retirada`;
  const role = rc.ack?.status === 'pending' ? await kitPickup.ackRole(req.user, g) : null;
  const actions = rc.ack?.status !== 'pending' ? '' : !role ? html`<p class="alert alert-info no-print" role="note">Aguardando ${g.name} confirmar o recebimento do kit pela conta dele(a). Quem confirma é o próprio participante.</p>`
    : html`<section class="ack-box no-print" aria-labelledby="ack-title"><h2 id="ack-title">Confirme o recebimento ${role === 'buyer' ? `do kit de ${g.name}` : 'do seu kit'}</h2>
    <p>Confira os itens acima. Se estiver tudo certo, confirme. Se algo faltou ou veio errado, conte o que aconteceu: a organização do evento recebe o seu aviso e responde pelo seu e-mail.${role === 'buyer' ? ` ${g.name} não tem conta própria no site: você responde como quem fez a inscrição, e o comprovante mostra isso.` : ''}</p>
    <form method="post" action="${base}/confirmar" id="confirmar">${csrf(req)}<button class="btn btn-lg btn-block">${role === 'buyer' ? 'Confirmo que o kit foi recebido' : 'Confirmo que recebi meu kit'}</button></form>
    <form method="post" action="${base}/contestar" id="contestar" class="stack">${csrf(req)}${field('description', 'Não recebi / veio errado: o que aconteceu?', { type: 'textarea', rows: 4, required: true, id: 'ack-desc', attrs: 'maxlength="2000" minlength="10"', hint: 'Ex.: faltou a camiseta, veio o tamanho errado, não recebi o kit.' })}<button class="btn btn-ghost btn-block">Não recebi / veio errado</button></form></section>`;
  res.set('Cache-Control', 'private, no-store');
  res.page({ title: 'Comprovante de retirada do kit', body: html`<div class="receipt-page"><p class="no-print"><a href="/minha-conta/ingressos/${g.id}">← Ingresso</a></p>
  ${receiptView({ e, g, rc, imgUrl: `${base}/assinatura.png`, forStaff: false, actions })}</div>` });
});
r.get('/:id/retirada/assinatura.png', async (req, res) => {
  const g = await load(req);
  const sig = await db.one("SELECT * FROM kit_signatures WHERE registration_id=? AND kind='drawn'", g.id);
  const buf = sig && kitPickup.readSignature(sig);
  if (!buf) throw new NotFound('Assinatura não encontrada.');
  const ev = await db.one('SELECT org_id FROM events WHERE id=?', g.event_id);
  await audit(req, 'kit_signature.viewed', { orgId: ev.org_id, entity: 'kit_signature', entityId: sig.id, detail: { registration: g.id, event: g.event_id, by: 'athlete' } });
  res.set({ 'Cache-Control': 'private, no-store', 'Content-Disposition': 'inline; filename="assinatura.png"' }).type('image/png').send(buf);
});
r.post('/:id/retirada/confirmar', async (req, res) => {
  const g = await load(req);
  const out = await kitPickup.confirmAck(req, g);
  if (out.changed) await audit(req, 'kit_ack.confirmed', { entity: 'registration', entityId: g.id, detail: { event: g.event_id, role: out.role } });
  res.flash(out.changed ? 'success' : 'info', out.changed ? 'Obrigado! Recebimento do kit confirmado.' : out.status === 'confirmed' ? 'O recebimento deste kit já estava confirmado.' : 'Você já informou um problema com este kit. A organização do evento vai responder pelo seu e-mail.');
  res.redirect(303, `/minha-conta/ingressos/${g.id}/retirada`);
});
r.post('/:id/retirada/contestar', async (req, res) => {
  const g = await load(req);
  const out = await kitPickup.contestAck(req, g, req.body.description);
  if (out.changed) await audit(req, 'kit_ack.contested', { entity: 'registration', entityId: g.id, detail: { event: g.event_id, ticket: out.ticketId, role: out.role } });
  res.flash(out.changed ? 'success' : 'info', out.changed ? 'Recebemos o seu aviso. A organização do evento foi avisada e vai responder pelo seu e-mail.' : out.status === 'contested' ? 'Você já informou um problema com este kit. A organização do evento vai responder pelo seu e-mail.' : 'O recebimento deste kit já foi confirmado. Se precisar, fale com a organização pelos contatos da página do evento.');
  res.redirect(303, `/minha-conta/ingressos/${g.id}/retirada`);
});

module.exports = r;
