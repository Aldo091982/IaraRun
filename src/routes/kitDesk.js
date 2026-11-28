'use strict';
/**
 * Retirada do kit (equipe do evento): consulta do leitor de QR Code, entrega com assinatura na hora,
 * lista de retiradas, comprovante, imagem da assinatura, CSV, lembrete do aceite, correção e doação recebida.
 * A tela "Kits e check-in" e o registro da entrega ficam em routes/operations.js; as regras em lib/kitPickup.js.
 *
 * Permissões: consulta, entrega, lembrete, correção e doação exigem a função 'kits'; ver a lista, o comprovante,
 * a assinatura e exportar aceitam 'kits' ou 'registrations' (equipe de inscritos/atendimento). Sempre no escopo do
 * evento e da organização ativa (evento de outra organização = 404).
 */
const express = require('express');
const db = require('../db');
const kp = require('../lib/kitPickup');
const { html, maskCpf, fmtDateTime, toCsv, UserError, NotFound, Forbidden } = require('../lib/util');
const { can, eventForOrg } = require('../lib/orgs');
const { audit } = require('../lib/core');
const { requireOrg } = require('../lib/guards');
const { csrf, field, badge, table } = require('../views/layout');
const { receiptView } = require('../views/kitReceipt');
const { tabs, loadEvent: ev } = require('./operations');

const r = express.Router();
const PATHS = /^\/eventos\/\d+\/(checkin\/consulta|checkin\/\d+\/entrega|retiradas)(\/|\.csv|$)/;
r.use((req, res, next) => (PATHS.test(req.path) ? next() : next('router')));
r.use(requireOrg);

/** Evento da organização ativa em que a pessoa tem 'kits' ou 'registrations'. */
async function evView(req) {
  const e = await eventForOrg(Number(req.params.id), req.org.id);
  if (!can(req.member, 'kits', e.id) && !can(req.member, 'registrations', e.id)) throw new Forbidden('Seu perfil não tem permissão para esta função neste evento.');
  return e;
}
async function regOf(e, req) {
  const g = await kp.regForEvent(e.id, Number(req.params.gid));
  if (!g) throw new NotFound('Inscrição não encontrada.');
  return g;
}

// ---------- leitor de QR Code ----------
const JSON_ERR = { 401: 'Sessão expirada', 403: 'Sem permissão', 404: 'Evento não encontrado' };
r.get('/eventos/:id/checkin/consulta', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const e = await ev(req, 'kits');
    const key = `u:${req.user.id}`;
    const wait = kp.limitWait(key);
    if (wait) {
      return res.status(429).json({ status: 'limit', tone: 'danger', title: 'Muitas leituras em pouco tempo', message: `Aguarde ${wait} minuto(s) e tente de novo. O limite protege os ingressos contra varredura de códigos. Enquanto isso, use a busca por nome, número ou CPF.` });
    }
    res.json(await kp.lookup(e, req.query.q, key));
  } catch (err) {
    if (!err.expose) throw err;
    res.status(err.status || 400).json({ status: 'error', tone: 'danger', title: JSON_ERR[err.status] || 'Não foi possível consultar', message: err.message });
  }
});

// ---------- entrega com assinatura na hora ----------
r.get('/eventos/:id/checkin/:gid/entrega', async (req, res) => {
  const e = await ev(req, 'kits');
  const g = await regOf(e, req);
  const leitor = req.query.leitor === '1';
  const back = `/organizador/eventos/${e.id}/checkin${leitor ? '?leitor=1' : ''}`;
  const k = await kp.pickupOf(g.id);
  if (k) { res.flash('info', kp.alreadyText(k, e.timezone)); return res.redirect(303, `/organizador/eventos/${e.id}/retiradas/${g.id}`); }
  if (g.status !== 'confirmed') throw new UserError('Inscrição não confirmada: kit não pode ser entregue.');
  if (!kp.needsSignature(kp.modeOf(e))) return res.redirect(303, `/organizador/eventos/${e.id}/checkin?q=${encodeURIComponent(g.bib || g.name)}`);
  const items = await kp.itemsSnapshot(g);
  const pts = await db.all('SELECT * FROM pickup_points WHERE event_id=? ORDER BY id', e.id);
  const point = String(req.query.ponto || req.cookies.ponto || '');
  const action = `/organizador/eventos/${e.id}/checkin/${g.id}/kit`;
  res.page({ title: 'Entregar kit com assinatura', scripts: ['/static/js/assinatura.js'], body: html`${await tabs(req, e, '/checkin')}
  <section class="card mobile-op kit-handover" aria-labelledby="ho-title">
  <p><a href="${back}">← Voltar para Kits e check-in</a></p>
  <h2 id="ho-title">Entregar kit com assinatura</h2>
  <div class="handover-summary"><h3>${g.name} <small>nº ${g.bib || '—'}</small></h3>
    <p>CPF ${maskCpf(g.cpf)} · ${g.modality}${g.category ? ` · ${g.category}` : ''}${g.guardian_name ? ` · responsável: ${g.guardian_name}` : ''}</p>
    <h4>O que está sendo entregue</h4><ul class="handover-items">${kp.itemLines(items).map((l) => html`<li>${l}</li>`)}</ul>
    ${g.donation_item ? html`<p class="donation-tag"><span aria-hidden="true">🥫</span> Doação a receber: ${g.donation_item}</p>` : ''}</div>
  <form method="post" action="${action}" class="stack" data-signature-form>${csrf(req)}<input type="hidden" name="leitor" value="${leitor ? '1' : ''}">
    ${pts.length ? field('ponto', 'Ponto de retirada', { value: point, options: pts.map((p) => [p.id, p.name]), id: 'ho-point' }) : html`<input type="hidden" name="ponto" value="">`}
    ${g.donation_item ? field('donation_received', `Doação: ${g.donation_item} — recebida?`, { type: 'checkbox', id: 'ho-donation', hint: 'Marque se a pessoa entregou a doação agora.' }) : ''}
    ${e.allow_third_party_pickup ? html`<fieldset class="third-box"><legend>Quem está retirando?</legend><input type="hidden" name="third_mode" value="checkbox">
      ${field('third', 'Retirado por outra pessoa', { type: 'checkbox', id: 'ho-third', attrs: 'data-third-toggle aria-controls="ho-third-fields"', hint: 'Nome e documento são obrigatórios. Quem assina é a pessoa que está retirando.' })}
      <div id="ho-third-fields" class="third-fields" data-third-fields>${field('third_name', 'Nome de quem retira', { id: 'ho-tn', attrs: 'autocomplete="off" maxlength="120"' })}${field('third_doc', 'Documento de quem retira (RG ou CPF)', { id: 'ho-td', attrs: 'autocomplete="off" maxlength="40"' })}</div></fieldset>`
      : html`<p class="hint">Este evento não permite retirada por outra pessoa: quem assina é o próprio atleta.</p>`}
    <div class="signature-block"><p id="sig-label"><strong>Assinatura de quem retira</strong>: peça para a pessoa assinar o nome com o dedo no quadro.</p>
      <div class="signature-pad" data-signature-pad hidden><canvas data-signature-canvas role="img" aria-labelledby="sig-label"></canvas>
        <div class="signature-tools"><span class="hint" data-signature-hint>Assine dentro do quadro</span><button type="button" class="btn btn-ghost" data-signature-clear>Limpar</button></div></div>
      <noscript><p class="alert alert-warn">A assinatura na tela precisa do JavaScript ativado neste navegador. Sem ele, use “Atleta não pode assinar”, logo abaixo, e informe o motivo.</p></noscript>
      <input type="hidden" name="signature" value="" data-signature-value>
      <p class="err" data-signature-msg role="alert"></p></div>
    ${field('confirm_received', 'Confirmo que recebi os itens acima', { type: 'checkbox', required: true, id: 'ho-confirm' })}
    ${(() => {
      // As frases são as mesmas que ficam guardadas (lib/kitPickup.js termText); assinatura.js escolhe a certa conforme
      // a doação e a retirada por outra pessoa marcadas e preenche o nome e o documento (mascarado) digitados
      const tp = kp.termPreview(e, g, items);
      return html`<div class="term-preview" data-term-preview="${JSON.stringify(tp)}"><p class="hint"><strong>Texto que fica guardado com a assinatura:</strong></p>
      <blockquote class="term-text" data-term-text aria-live="polite">${tp.self.no}</blockquote>
      <noscript><p class="hint">${g.donation_item ? 'Com a doação marcada como recebida, o texto diz “recebida”. ' : ''}${e.allow_third_party_pickup ? 'Se outra pessoa retirar, o texto leva o nome e o documento (mascarado) dela.' : ''}</p></noscript></div>`;
    })()}
    <button class="btn btn-lg btn-block btn-xl" name="acao" value="assinar" data-signature-submit>Confirmar entrega com assinatura</button>
    <details class="unable-box"><summary>Atleta não pode assinar</summary>
      ${field('unable_reason', 'Motivo (obrigatório)', { type: 'textarea', rows: 3, id: 'ho-unable', attrs: 'maxlength="500"', hint: 'Ex.: braço imobilizado, criança pequena, sem condições de assinar. A entrega fica registrada sem assinatura, com este motivo.' })}
      <button class="btn btn-ghost btn-block" name="unable" value="1" formnovalidate data-signature-skip>Registrar entrega sem assinatura</button></details>
  </form></section>` });
});

// ---------- lista de retiradas, CSV e comprovante ----------
const ACK_FILTER = { pending: 'Pendentes', contested: 'Com problema informado', confirmed: 'Confirmadas' };
r.get('/eventos/:id/retiradas', async (req, res) => {
  const e = await evView(req);
  const ack = ACK_FILTER[req.query.aceite] ? req.query.aceite : '';
  const rows = await kp.pickupRows(e.id, { ack, limit: kp.limits.list });
  const t = await kp.totals(e.id);
  const all = ack ? t[`ack_${ack}`] : t.given;
  const cut = rows.length >= kp.limits.list && all > rows.length;
  const canKits = can(req.member, 'kits', e.id);
  const mode = kp.modeOf(e);
  const showAck = kp.needsAck(mode) || t.ack_pending || t.ack_confirmed || t.ack_contested;
  const nextReminder = (x) => (x.ack_last_sent ? new Date(new Date(x.ack_last_sent).getTime() + 864e5).toISOString() : null);
  const ackCell = (x) => {
    if (!x.ack_status) return '—';
    const b = badge(...kp.ackLabel(x.ack_status, x.ack_role));
    if (x.ack_status !== 'pending') return x.ack_answered_name ? html`${b}<br><small class="muted">por ${kp.ackAnswerer(x.ack_answered_name, x.ack_role)}</small>` : b;
    if (!canKits) return b;
    const nx = nextReminder(x);
    return nx && nx > new Date().toISOString() ? html`${b}<br><small class="muted">novo lembrete a partir de ${fmtDateTime(nx, e.timezone)}</small>`
      : html`${b}<form method="post" action="/organizador/eventos/${e.id}/retiradas/${x.gid}/lembrete" class="inline">${csrf(req)}<input type="hidden" name="volta" value="lista"><button class="btn btn-ghost btn-sm">Reenviar lembrete</button></form>`;
  };
  const receiptLink = (x) => `/organizador/eventos/${e.id}/retiradas/${x.gid}`;
  res.page({ title: 'Retiradas do kit', wide: true, body: html`${await tabs(req, e, '/checkin')}
  <section class="card"><h2>Retiradas e comprovantes</h2>
  <p class="muted">Confirmação da entrega neste evento: <strong>${kp.MODES[mode].label}</strong>.${canKits ? html` <a href="/organizador/eventos/${e.id}/checkin">Ir para Kits e check-in</a>` : ''}</p>
  <section class="kpis"><div class="kpi"><span>Kits entregues</span><strong>${t.given} de ${t.total}</strong></div>
    ${t.donations ? html`<div class="kpi"><span>Doações recebidas</span><strong>${t.donations_received} de ${t.donations}</strong></div>` : ''}
    ${showAck ? html`<div class="kpi"><span>Aceites pendentes</span><strong>${t.ack_pending}</strong></div><div class="kpi"><span>Problemas informados</span><strong>${t.ack_contested}</strong></div><div class="kpi"><span>Recebimento confirmado</span><strong>${t.ack_confirmed}</strong></div>` : ''}</section>
  <form class="filters inline-filters">${showAck ? html`${field('aceite', 'Confirmação do atleta', { value: ack, options: [['', 'Todas'], ...Object.entries(ACK_FILTER)] })}<button class="btn">Filtrar</button>` : ''}
    <a class="btn btn-ghost" href="/organizador/eventos/${e.id}/retiradas.csv">Exportar CSV</a></form>
  <p class="muted">${cut ? `Mostrando as ${rows.length} retiradas mais recentes de ${all}. Use o filtro ou o CSV (que traz todas).` : `${rows.length} retirada(s).`} Toque no nome para abrir o comprovante. Documentos de quem retirou por outra pessoa aparecem mascarados. A exportação fica registrada na auditoria.</p>
  ${table(['Nome (comprovante)', 'Nº', 'Data/hora', 'Confirmação do atleta', 'Doação', 'Modalidade', 'Kit', 'Entregue por', 'Como'], rows.map((x) => [
    html`<a class="row-main" href="${receiptLink(x)}" aria-label="Comprovante da retirada do kit de ${x.name}">${x.name}</a>${x.third_party_name ? html`<br><small class="muted">retirado por ${x.third_party_name}</small>` : ''}`,
    x.bib || '—', fmtDateTime(x.picked_at, e.timezone), ackCell(x), x.donation_item ? (x.donation_received === 1 ? badge('Recebida', 'ok') : badge('Não recebida', 'warn')) : '—',
    x.modality, `${x.kit || '—'} ${x.kit_size || ''}`, `${x.operator_name}${x.point_name ? ` (${x.point_name})` : ''}`, kp.METHOD[x.method] || kp.METHOD.staff]), { emptyMsg: ack ? 'Nenhuma retirada com esse filtro.' : 'Nenhuma retirada registrada ainda.' })}</section>` });
});
r.get('/eventos/:id/retiradas.csv', async (req, res) => {
  const e = await evView(req);
  const rows = await kp.pickupRows(e.id, { limit: null }); // todas as retiradas, sem o limite da lista
  await audit(req, 'kit_pickups.exported', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { count: rows.length } });
  res.set('Cache-Control', 'no-store').type('text/csv').attachment(`retiradas-${e.slug}.csv`).send(toCsv(rows, kp.CSV_COLUMNS(e.timezone)));
});
r.get('/eventos/:id/retiradas/:gid', async (req, res) => {
  const e = await evView(req);
  const g = await regOf(e, req);
  const rc = await kp.receiptFor(g.id);
  if (!rc) throw new NotFound('Esta inscrição ainda não tem retirada de kit registrada.');
  const base = `/organizador/eventos/${e.id}/retiradas/${g.id}`;
  const canKits = can(req.member, 'kits', e.id);
  const sentRecently = rc.ack?.last_sent_at && rc.ack.last_sent_at > new Date(Date.now() - 864e5).toISOString();
  const actions = canKits ? html`<section class="receipt-actions no-print" aria-labelledby="rc-act"><h2 id="rc-act">Ações da equipe</h2>
    ${rc.ack?.status === 'pending' ? (sentRecently ? html`<p class="hint">Pedido de confirmação enviado em ${kp.fullDateTime(rc.ack.last_sent_at, e.timezone)}. Um novo lembrete pode ser enviado 24 horas depois do último.</p>`
      : html`<form method="post" action="${base}/lembrete" class="inline">${csrf(req)}<button class="btn btn-ghost">Reenviar lembrete ao atleta</button></form>`) : ''}
    ${rc.pickup.donation_item && rc.pickup.donation_received !== 1 ? html`<form method="post" action="${base}/doacao" class="inline">${csrf(req)}<button class="btn btn-ghost">Doação recebida agora (${rc.pickup.donation_item})</button></form>` : ''}
    <form method="post" action="${base}/correcao" class="stack">${csrf(req)}${field('text', 'Registrar correção', { type: 'textarea', rows: 3, required: true, id: 'rc-fix', attrs: 'maxlength="1000"', hint: 'Ex.: camiseta trocada de M para G na hora. A correção entra no histórico; a entrega e a assinatura originais não mudam.' })}<button class="btn btn-ghost">Registrar correção</button></form>
  </section>` : '';
  res.page({ title: 'Comprovante de retirada', body: html`${await tabs(req, e, '/checkin')}<div class="receipt-page"><p class="no-print"><a href="/organizador/eventos/${e.id}/retiradas">← Retiradas e comprovantes</a></p>
  ${receiptView({ e, g, rc, imgUrl: `${base}/assinatura.png`, forStaff: true, actions })}</div>` });
});
r.get('/eventos/:id/retiradas/:gid/assinatura.png', async (req, res) => {
  const e = await evView(req);
  const sig = await db.one("SELECT * FROM kit_signatures WHERE registration_id=? AND event_id=? AND kind='drawn'", Number(req.params.gid) || 0, e.id);
  const buf = sig && kp.readSignature(sig);
  if (!buf) throw new NotFound('Assinatura não encontrada.');
  await audit(req, 'kit_signature.viewed', { orgId: req.org.id, entity: 'kit_signature', entityId: sig.id, detail: { registration: sig.registration_id, event: e.id, by: 'staff' } });
  res.set({ 'Cache-Control': 'private, no-store', 'Content-Disposition': 'inline; filename="assinatura.png"' }).type('image/png').send(buf);
});

// ---------- ações (função 'kits'): sempre novos registros no histórico ----------
r.post('/eventos/:id/retiradas/:gid/lembrete', async (req, res) => {
  const e = await ev(req, 'kits'); const g = await regOf(e, req);
  const a = await kp.remindAck(req, e, g);
  await audit(req, 'kit_ack.reminded', { orgId: req.org.id, entity: 'registration', entityId: g.id, detail: { sends: a.sends } });
  res.flash('success', `Lembrete enviado para ${g.name}.`);
  res.redirect(303, req.body.volta === 'lista' ? `/organizador/eventos/${e.id}/retiradas` : `/organizador/eventos/${e.id}/retiradas/${g.id}`);
});
r.post('/eventos/:id/retiradas/:gid/correcao', async (req, res) => {
  const e = await ev(req, 'kits'); const g = await regOf(e, req);
  await kp.addCorrection(req, e, g, req.body.text);
  await audit(req, 'kit_pickup.corrected', { orgId: req.org.id, entity: 'registration', entityId: g.id });
  res.flash('success', 'Correção registrada no histórico.');
  res.redirect(303, `/organizador/eventos/${e.id}/retiradas/${g.id}`);
});
r.post('/eventos/:id/retiradas/:gid/doacao', async (req, res) => {
  const e = await ev(req, 'kits'); const g = await regOf(e, req);
  const changed = await kp.markDonation(req, e, g);
  if (changed) await audit(req, 'kit_pickup.donation_received', { orgId: req.org.id, entity: 'registration', entityId: g.id });
  res.flash(changed ? 'success' : 'info', changed ? 'Doação registrada como recebida.' : 'A doação já estava registrada como recebida.');
  res.redirect(303, `/organizador/eventos/${e.id}/retiradas/${g.id}`);
});

module.exports = r;
