'use strict';
/**
 * Organizador › Evento › Campanhas (permissão "Comunicação com inscritos"): campanhas de divulgação por
 * e-mail, WhatsApp e SMS (regras em src/lib/campaigns.js). Também a página pública de descadastro.
 * Montado em /organizador depois de routes/operations.js (de onde vêm as abas e a carga do evento).
 */
const express = require('express');
const db = require('../db');
const config = require('../config');
const { html, raw, fmtDateTime, zonedToUtc, tzLabel, maskEmail, nowIso, UserError, NotFound } = require('../lib/util');
const { audit, sendMail } = require('../lib/core');
const { requireOrg } = require('../lib/guards');
const { csrf, field, badge, table, tip, errorsBox, APP_NAME } = require('../views/layout');
const campaigns = require('../lib/campaigns');
const promoAgent = require('../lib/promoAgent');
const ai = require('../lib/ai');
const share = require('../lib/share');
const ops = require('./operations');

const { CHANNELS, CHANNELS_IN, STATUS, VARS, LIMITS, SEGMENTS, GENDERS, KIT, EXCLUDED, EDITABLE, CANCELLABLE, BACK_TO_DRAFT } = campaigns;
const AI_BADGE = 'Texto gerado por IA — revise antes de enviar';
const STARTERS = {
  email: { subject: 'Inscrições abertas: {evento}', body: 'Olá, {nome}!\n\nAs inscrições para {evento}, em {data}, estão abertas.\n\nGaranta a sua vaga: {link}\n\nNos vemos na largada!' },
  whatsapp: { subject: '', body: 'Olá, {nome}! As inscrições para {evento} ({data}) estão abertas. Garanta a sua vaga: {link}' },
  sms: { subject: '', body: '{evento} ({data}): inscrições abertas! Garanta a sua vaga: {link}' },
};
const ACTIONS = {
  'campaign.created': 'Criada', 'campaign.updated': 'Editada', 'campaign.ai_generated': 'Texto gerado por IA', 'campaign.test_sent': 'Teste enviado',
  'campaign.submitted': 'Enviada para aprovação', 'admin.campaign.approved': 'Aprovada pela administração', 'admin.campaign.rejected': 'Recusada pela administração',
  'campaign.scheduled': 'Envio confirmado', 'campaign.back_to_draft': 'Voltou para rascunho', 'campaign.cancelled': 'Cancelada', 'campaign.interrupted': 'Envio interrompido',
  'campaign.sending_started': 'Envio iniciado', 'campaign.finished': 'Envio concluído',
};

// ---------- promoAgent: "Usar em uma campanha" nos rascunhos de e-mail e WhatsApp da aba Divulgação ----------
promoAgent.setCampaignTarget((ev, d) => (['email', 'whatsapp'].includes(d.kind) ? `/organizador/eventos/${ev.id}/campanhas/nova?rascunho=${d.id}` : null));

const r = express.Router();
r.use((req, res, next) => (/^\/eventos\/\d+\/campanhas(\/|$)/.test(req.path) ? next() : next('router')));
r.use(requireOrg);

const base = (e) => `/organizador/eventos/${e.id}/campanhas`;
const statusBadge = (c) => badge(...(STATUS[c.status] || [c.status, 'muted']));
/** Envio só registrado (fora de produção): pela campanha já iniciada ou, antes disso, pelo ambiente atual. */
const notLive = (c) => (c.live != null ? Number(c.live) === 0 : !campaigns.liveSending());
const modsOf = (e) => db.all('SELECT id, name FROM modalities WHERE event_id=? ORDER BY sort, id', e.id);
async function loadCampaign(req, e) {
  if (!/^\d{1,15}$/.test(String(req.params.cid))) throw new NotFound('Campanha não encontrada.');
  const c = await db.one('SELECT * FROM campaigns WHERE id=? AND event_id=? AND org_id=?', Number(req.params.cid), e.id, req.org.id);
  if (!c) throw new NotFound('Campanha não encontrada.');
  return c;
}
/** Nome do ambiente atual fora de produção (para os avisos de que nada sai de verdade). */
const envName = () => (config.env === 'test' ? 'testes' : 'desenvolvimento');
const envNotice = () => (campaigns.liveSending() ? '' : html`<div class="alert alert-warn" role="note"><strong>Fora de produção (ambiente de ${envName()}): nenhuma mensagem de campanha sai de verdade.</strong> Tudo fica só registrado (e-mails na <a href="/dev/caixa-de-saida">caixa de saída local</a>, WhatsApp e SMS no registro de mensagens) para você conferir. Em produção, o envio usa o e-mail e o WhatsApp/SMS configurados pela administração da plataforma.</div>`);
const channelNotes = (channel) => html`${campaigns.sendBlocker(channel) ? html`<div class="alert alert-warn" role="note">${campaigns.sendBlocker(channel)} Você pode preparar a campanha, mas ela não pode ser enviada.</div>` : ''}
  ${channel === 'whatsapp' ? tip('WhatsApp: mensagens de divulgação iniciadas pela empresa exigem modelo aprovado pela Meta na conta do WhatsApp Business usada pela plataforma; sem isso, o provedor recusa o envio e a mensagem aparece como falha.') : ''}`;

/** Rascunho do agente de divulgação (só da organização e do evento) convertido para campanha. */
async function aiDraft(req, e, id) {
  if (!/^\d{1,15}$/.test(String(id || ''))) return null;
  const d = await db.one('SELECT * FROM ai_drafts WHERE id=? AND event_id=? AND org_id=?', Number(id), e.id, req.org.id);
  if (!d || !['email', 'whatsapp'].includes(d.kind)) return null;
  const url = share.shortUrl(await share.defaultLink(e, req.user.id));
  return { draft: d, channel: d.kind, subject: d.subject || '', body: campaigns.fitText(String(d.text).split(url).join('{link}'), LIMITS[d.kind]) };
}

function editForm(req, e, mods, v, { action, errors = [], fromDraft = null, aiGenerated = false }) {
  const a = campaigns.audienceOf(v);
  const canPast = campaigns.canUsePast(req.member);
  return html`${errorsBox(errors)}<form method="post" action="${action}" class="campaign-form" novalidate>${csrf(req)}
  ${fromDraft ? html`<input type="hidden" name="rascunho" value="${fromDraft}">` : ''}
  <div class="row">${field('name', 'Nome da campanha', { value: v.name, required: true, attrs: `maxlength="${LIMITS.name}"`, id: 'cp-name', hint: 'Só a sua equipe e a administração veem. Ex.: "Último lote — e-mail".' })}
  ${field('channel', 'Canal', { value: v.channel, options: Object.entries(CHANNELS), id: 'cp-channel' })}</div>
  ${field('subject', 'Assunto do e-mail', { value: v.subject, id: 'cp-subject', attrs: `maxlength="${LIMITS.subject}"`, hint: 'Usado só no canal e-mail.' })}
  ${aiGenerated ? html`<p>${badge(AI_BADGE, 'info')}</p>` : ''}
  ${field('body', 'Mensagem', { type: 'textarea', rows: 10, value: v.body, id: 'cp-body', attrs: `maxlength="${LIMITS.email}"`, hint: `Variáveis: {nome} (${VARS.nome}), {evento} (${VARS.evento}), {data} (${VARS.data}) e {link} (${VARS.link}). Limite: e-mail ${LIMITS.email}, WhatsApp ${LIMITS.whatsapp} e SMS ${LIMITS.sms} caracteres. O rodapé com a identificação da organização e o descadastro é colocado automaticamente.` })}
  <div class="chip-row" data-vars-for="cp-body" hidden>${Object.keys(VARS).map((k) => html`<button type="button" class="btn btn-ghost btn-sm" data-insert-var="{${k}}">Inserir {${k}}</button>`)}</div>
  <fieldset class="campaign-audience"><legend>Público</legend>
    <p class="muted">Só entra quem autorizou receber divulgação (no WhatsApp e no SMS, também a divulgação por esse canal). Quem está em mais de um público recebe uma vez só.</p>
    ${field('seg_confirmed', SEGMENTS.confirmed, { type: 'checkbox', value: a.segments.includes('confirmed'), id: 'cp-seg-confirmed' })}
    <div class="campaign-filters">
      ${mods.length ? html`<fieldset class="chip-checks"><legend>Modalidades (nenhuma marcada = todas)</legend>${mods.map((m) => html`<label class="check"><input type="checkbox" name="modalidades" value="${m.id}" ${a.modalities.includes(Number(m.id)) ? 'checked' : ''}> ${m.name}</label>`)}</fieldset>` : ''}
      <div class="row">${field('sexo', 'Sexo', { value: a.gender, options: [['', 'Todos'], ...Object.entries(GENDERS)], id: 'cp-sexo' })}${field('kit', 'Situação do kit', { value: a.kit, options: [['', 'Todos'], ...Object.entries(KIT)], id: 'cp-kit' })}</div>
      <p class="hint">Os filtros valem para os inscritos confirmados.</p>
    </div>
    ${canPast ? field('seg_past', SEGMENTS.past, { type: 'checkbox', value: a.segments.includes('past'), id: 'cp-seg-past' })
    : field('seg_past', SEGMENTS.past, { type: 'checkbox', value: false, id: 'cp-seg-past', attrs: 'disabled', hint: 'Disponível só para quem tem acesso a todos os eventos da organização.' })}
    ${field('seg_favorites', SEGMENTS.favorites, { type: 'checkbox', value: a.segments.includes('favorites'), id: 'cp-seg-fav' })}
  </fieldset>
  <button class="btn">Salvar rascunho</button></form>`;
}

function estimateBlock(c, aud) {
  const x = aud.excluded;
  return html`<section class="card" id="publico"><h2>Público estimado</h2>
  <p class="campaign-estimate" data-estimate="${aud.count}"><strong>${String(aud.count)}</strong> pessoa(s) devem receber por ${CHANNELS_IN[c.channel]}.</p>
  <ul class="campaign-excluded">
    <li data-excluded="unauthorized"><strong>${String(aud.unauthorized)}</strong> excluída(s) por falta de autorização: ${String(x.no_marketing)} ${EXCLUDED.no_marketing}${c.channel !== 'email' ? html` e ${String(x.no_channel)} sem autorização para receber por ${CHANNELS_IN[c.channel]}` : ''}.</li>
    <li><strong>${String(x.no_contact)}</strong> ${EXCLUDED.no_contact}.</li>
    <li><strong>${String(x.duplicate)}</strong> ${EXCLUDED.duplicate}.</li>
  </ul>
  <p class="muted">Contagem de agora. A lista final é montada na hora do envio, só com quem continuar autorizando: quem se descadastrar antes não recebe. Você não vê os contatos, só a contagem.</p></section>`;
}
function previewBlock(c, msg) {
  return html`<section class="card" id="previa"><h2>Prévia</h2><p class="muted">Como a mensagem chega, com o seu nome no lugar de {nome}. O rodapé com a identificação da organização e o descadastro de um clique é obrigatório e colocado automaticamente.</p>
  <div class="campaign-preview campaign-preview-${c.channel}">${c.channel === 'email' ? html`<p class="cp-subject"><span class="muted">Assunto:</span> <strong>${msg.subject || '(sem assunto)'}</strong></p>` : ''}<pre class="mail-body">${msg.body}</pre></div></section>`;
}
const reviewBox = (c) => (c.ai_generated ? field('revisado', 'Revisei o texto gerado por IA e confirmo que as informações estão corretas', { type: 'checkbox', required: true, id: `cp-rev-${c.id}` }) : '');
function sendForm(req, e, c) {
  return html`<form method="post" action="${base(e)}/${c.id}/enviar" class="campaign-send">${csrf(req)}
  <fieldset><legend>Quando enviar</legend>
    <label class="check"><input type="radio" name="quando" value="agora" checked> Agora</label>
    <label class="check"><input type="radio" name="quando" value="agendar"> Agendar</label>
    ${field('agendar_para', `Data e hora do envio agendado (horário de ${tzLabel(e.timezone)})`, { type: 'datetime-local', id: `cp-when-${c.id}` })}</fieldset>
  ${c.status !== 'approved' ? reviewBox(c) : ''}<button class="btn">Confirmar envio</button></form>`;
}
async function actionsBlock(req, e, c, aud) {
  const approval = await campaigns.requireApproval();
  const blocker = e.status !== 'published' ? 'Publique o evento (com inscrições abertas) para enviar campanhas.' : campaigns.sendBlocker(c.channel) || (aud && !aud.count ? 'Nenhuma pessoa autorizada no público escolhido.' : null);
  const parts = [];
  if (EDITABLE.includes(c.status)) {
    if (blocker) parts.push(html`<p class="hint">${blocker}</p>`);
    else if (approval) parts.push(html`<form method="post" action="${base(e)}/${c.id}/enviar-para-aprovacao">${csrf(req)}${reviewBox(c)}<button class="btn">Enviar para aprovação</button>
      <p class="hint">A administração da plataforma analisa o conteúdo e o público. Você recebe a resposta por e-mail e, depois de aprovada, escolhe quando enviar.</p></form>`);
    else parts.push(sendForm(req, e, c));
  }
  if (c.status === 'pending_approval') parts.push(html`<p>Aguardando a análise da administração da plataforma${c.submitted_at ? ` (enviada em ${fmtDateTime(c.submitted_at, e.timezone)})` : ''}.</p>`);
  if (c.status === 'approved') parts.push(blocker ? html`<p class="hint">${blocker}</p>` : sendForm(req, e, c));
  if (c.status === 'scheduled') parts.push(html`<p>Envio ${c.scheduled_at > nowIso() ? html`agendado para <strong>${fmtDateTime(c.scheduled_at, e.timezone)}</strong> (horário de ${tzLabel(e.timezone)})` : 'na fila para começar em instantes'}.</p>`);
  if (BACK_TO_DRAFT.includes(c.status)) parts.push(html`<form method="post" action="${base(e)}/${c.id}/rascunho" class="inline" data-confirm="Voltar para rascunho? ${approval ? 'Depois de editar, a campanha precisa ser aprovada de novo.' : ''}">${csrf(req)}<button class="btn btn-ghost">Voltar para rascunho e editar</button></form>`);
  if (CANCELLABLE.includes(c.status)) parts.push(html`<form method="post" action="${base(e)}/${c.id}/cancelar" class="inline" data-confirm="${c.status === 'sending' ? 'Interromper o envio? Quem ainda não recebeu não recebe mais.' : 'Cancelar a campanha? Ela não poderá ser enviada.'}">${csrf(req)}<button class="btn btn-ghost danger">${c.status === 'sending' ? 'Interromper envio' : 'Cancelar campanha'}</button></form>`);
  if (!parts.length) return '';
  return html`<section class="card" id="acoes"><h2>Envio</h2>${parts}</section>`;
}
function metricsBlock(c, m) {
  const items = [['total', 'Destinatários', m.total],
    ...(notLive(c) ? [['local', 'Registradas sem envio (fora de produção)', m.local]] : [['sent', 'Enviadas', m.sent]]),
    ['queued', 'Na fila de envio', m.queued], ['pending', 'Aguardando a vez (limite diário)', m.pending], ['failed', 'Falhas', m.failed], ['cancelled', 'Canceladas', m.cancelled],
    ['unsubscribed', 'Descadastros', m.unsubscribed], ['clicks', 'Cliques no link', m.clicks], ['registrations', 'Inscrições confirmadas pelo link', m.registrations]];
  return html`<section class="card" id="metricas"><h2>Resultados</h2>
  <section class="kpis">${items.map(([k, l, v]) => html`<div class="kpi" data-metric="${k}"><span>${l}</span><strong>${String(v)}</strong></div>`)}</section>
  <p class="muted">Cliques contam uma vez a cada 30 minutos por pessoa (robôs de prévia não contam). Inscrições contam quando o pedido feito a partir do link da campanha é confirmado.</p></section>`;
}
async function historyBlock(req, c) {
  const logs = await db.all(`SELECT l.action, l.created_at, l.user_id, u.name, u.is_admin, EXISTS (SELECT 1 FROM org_members m WHERE m.org_id=? AND m.user_id=l.user_id) member
    FROM audit_log l LEFT JOIN users u ON u.id=l.user_id WHERE l.entity='campaign' AND l.entity_id=? AND l.action<>'marketing.unsubscribed' ORDER BY l.id DESC LIMIT 40`, req.org.id, String(c.id));
  const who = (l) => (!l.user_id ? 'Sistema' : l.member ? l.name : l.is_admin ? 'Administração da plataforma' : '—');
  return html`<section class="card" id="historico"><h2>Histórico</h2>${table(['Data', 'O quê', 'Quem'], logs.map((l) => [fmtDateTime(l.created_at), ACTIONS[l.action] || l.action, who(l)]), { emptyMsg: 'Sem registros.' })}</section>`;
}

async function campaignPage(req, res, e, c, { form = null, errors = [], status = 200 } = {}) {
  const mods = await modsOf(e);
  const editable = EDITABLE.includes(c.status);
  const v = form ? { ...c, ...form } : c;
  const live = ['sending', 'sent', 'cancelled'].includes(c.status);
  const aud = live ? null : await campaigns.audience(e, v);
  const ctx = await campaigns.context(v, e, req.org);
  const msg = campaigns.render(v, ctx, req.user, { mode: 'preview' });
  const m = await campaigns.metrics(c);
  const promoBlocked = ops.promoBlock(req.org);
  res.status(status).page({ title: c.name, wide: true, body: html`${await ops.tabs(req, e, '/campanhas')}${envNotice()}
  <p><a href="${base(e)}">← Campanhas</a></p>
  <section class="card"><div class="campaign-head"><h2>${c.name}</h2> ${statusBadge(c)} ${badge(CHANNELS[c.channel] || c.channel, 'muted')} ${c.ai_generated ? badge(AI_BADGE, 'info') : ''} ${c.live != null && Number(c.live) === 0 ? badge('Não enviada de verdade (fora de produção)', 'warn') : ''}</div>
    ${c.status === 'rejected' ? html`<div class="alert alert-error" role="alert"><strong>Recusada pela administração da plataforma.</strong> Motivo: ${c.reject_reason || '—'}. Ajuste e envie de novo para aprovação.</div>` : ''}
    ${c.note ? html`<div class="alert alert-warn" role="status">${c.note}</div>` : ''}
    ${!live ? channelNotes(v.channel) : ''}
    ${editable ? editForm(req, e, mods, v, { action: `${base(e)}/${c.id}`, errors, aiGenerated: !!c.ai_generated }) : html`
      <dl class="campaign-summary"><dt>Público</dt><dd>${campaigns.describeAudience(campaigns.audienceOf(c), mods)}</dd>
      ${c.channel === 'email' ? html`<dt>Assunto</dt><dd>${c.subject || '—'}</dd>` : ''}
      ${c.scheduled_at ? html`<dt>Envio</dt><dd>${fmtDateTime(c.scheduled_at, e.timezone)} (horário de ${tzLabel(e.timezone)})</dd>` : ''}
      ${c.share_link_id ? html`<dt>Link da campanha</dt><dd><code>${ctx.url}</code></dd>` : ''}</dl>
      ${c.status !== 'sent' && c.status !== 'cancelled' ? html`<p class="hint">Para alterar o texto ou o público, volte a campanha para rascunho.</p>` : ''}`}</section>
  ${editable ? html`<section class="card" id="ia"><h2>Escrever com IA ${badge('IA', 'info')}</h2>
    ${!promoBlocked ? html`<p>O agente de divulgação escreve o texto com os dados públicos do evento (nunca com dados de atletas). O texto entra aqui como rascunho, marcado como gerado por IA: revise antes de enviar.</p>
    <form method="post" action="${base(e)}/${c.id}/ia" data-busy="${ops.BUSY}" ${c.body ? raw('data-confirm="Substituir o texto atual pelo texto gerado por IA?"') : ''}>${csrf(req)}
      <div class="row">${field('tom', 'Tom', { options: Object.entries(promoAgent.TONES).map(([k, t]) => [k, t.label]), value: 'animado', id: 'cp-tom' })}
      ${field('destaque', 'Destaque (opcional)', { type: 'textarea', rows: 2, id: 'cp-destaque', attrs: 'maxlength="300"', hint: 'Ex.: "últimos dias do 1º lote". Escreva só informações verdadeiras.' })}</div>
      <button class="btn btn-ghost">Escrever com IA</button>${ops.busyHint()}</form>` : html`<p class="muted">Indisponível: ${promoBlocked}</p>`}</section>` : ''}
  ${aud ? estimateBlock(v, aud) : ''}
  ${previewBlock(v, msg)}
  ${!['sent', 'cancelled'].includes(c.status) ? html`<section class="card" id="teste"><h2>Enviar teste para mim</h2>
    <p class="muted">Vai só para você (${c.channel === 'email' ? `${maskEmail(req.user.email)}, e-mail confirmado da sua conta` : 'seu telefone do perfil, confirmado por código em Minha conta › Perfil'}), com "[TESTE]" e com o seu nome em {nome}. Não conta como destinatário, mas entra no limite diário da organização (até ${String(campaigns.MAX_TESTS_PER_DAY)} testes por dia).${editable ? ' Salve as alterações antes de testar.' : ''}</p>
    <form method="post" action="${base(e)}/${c.id}/teste">${csrf(req)}<button class="btn btn-ghost">Enviar teste para mim</button></form></section>` : ''}
  ${await actionsBlock(req, e, c, aud)}
  ${m.total || live ? metricsBlock(c, m) : ''}
  ${await historyBlock(req, c)}` });
}

// ---------- telas ----------
r.get('/eventos/:id/campanhas', async (req, res) => {
  const e = await ops.loadEvent(req, 'communication');
  const list = await db.all(`SELECT c.*, l.clicks,
      (SELECT COUNT(*) FROM campaign_recipients x WHERE x.campaign_id=c.id) recipients,
      (SELECT COUNT(*) FROM campaign_recipients x WHERE x.campaign_id=c.id AND x.status='sent') sent,
      (SELECT COUNT(*) FROM campaign_recipients x WHERE x.campaign_id=c.id AND x.status='local') local,
      (SELECT COUNT(*) FROM registrations g JOIN orders o ON o.id=g.order_id WHERE o.share_link_id=c.share_link_id AND g.status='confirmed') regs
    FROM campaigns c LEFT JOIN share_links l ON l.id=c.share_link_id WHERE c.event_id=? AND c.org_id=? ORDER BY c.id DESC LIMIT 100`, e.id, req.org.id);
  const approval = await campaigns.requireApproval(); const limit = await campaigns.dailyLimit(); const used = await campaigns.usedToday(req.org.id);
  res.page({ title: 'Campanhas', wide: true, body: html`${await ops.tabs(req, e, '/campanhas')}${envNotice()}
  <section class="card"><h2>Campanhas de divulgação</h2>
    <p>Divulgue o evento por e-mail, WhatsApp ou SMS para os inscritos, os atletas dos seus eventos anteriores e quem favoritou o evento. <strong>Só recebe quem autorizou receber divulgação</strong> (no WhatsApp e no SMS, também a divulgação por esse canal). Você não vê a lista de contatos, só a contagem.</p>
    <ul class="ai-facts">
      <li>Toda mensagem leva um rodapé com a identificação da sua organização e um link para a pessoa deixar de receber com um clique.</li>
      <li>${approval ? 'Antes do envio, a administração da plataforma analisa o conteúdo e o público.' : 'No momento a plataforma não exige aprovação prévia; todo envio é registrado e auditado.'}</li>
      <li>Limite da organização: ${String(limit)} mensagem(ns) por dia (hoje: ${String(used)}). O que passar do limite continua no dia seguinte.</li>
      <li>Cada campanha tem um link curto próprio ({link}) que mede cliques e inscrições confirmadas.</li>
    </ul>
    ${e.status !== 'published' ? html`<p class="hint">Para enviar, o evento precisa estar publicado e com inscrições abertas. Você já pode preparar rascunhos.</p>` : ''}
    <div class="chip-row">${Object.entries(CHANNELS).map(([k, l]) => html`<a class="btn ${k === 'email' ? '' : 'btn-ghost'}" href="${base(e)}/nova?canal=${k}">Nova campanha por ${CHANNELS_IN[k] || l}</a>`)}</div></section>
  <section class="card"><h2>Suas campanhas</h2>${table(['Campanha', 'Canal', 'Situação', 'Destinatários', 'Enviadas', 'Cliques', 'Inscrições', 'Criada em'], list.map((c) => [
    html`<a href="${base(e)}/${c.id}">${c.name}</a>${c.ai_generated ? html` ${badge('IA', 'info')}` : ''}`, CHANNELS[c.channel] || c.channel,
    html`${statusBadge(c)}${c.status === 'scheduled' && c.scheduled_at ? html` <span class="muted">${fmtDateTime(c.scheduled_at, e.timezone)}</span>` : ''}`,
    String(c.recipients), c.live != null && Number(c.live) === 0 ? `${c.local} registrada(s), sem envio` : String(c.sent), String(c.clicks || 0), String(c.regs), fmtDateTime(c.created_at, e.timezone)]), { emptyMsg: 'Nenhuma campanha ainda.' })}</section>` });
});

r.get('/eventos/:id/campanhas/nova', async (req, res) => {
  const e = await ops.loadEvent(req, 'communication');
  const mods = await modsOf(e);
  const src = req.query.rascunho ? await aiDraft(req, e, req.query.rascunho) : null;
  const channel = src?.channel || (CHANNELS[req.query.canal] ? String(req.query.canal) : 'email');
  const v = { name: `Divulgação por ${CHANNELS_IN[channel]}`, channel, subject: src ? src.subject : STARTERS[channel].subject, body: src ? src.body : STARTERS[channel].body, audience: { segments: ['confirmed'] } };
  res.page({ title: 'Nova campanha', wide: true, body: html`${await ops.tabs(req, e, '/campanhas')}${envNotice()}
  <p><a href="${base(e)}">← Campanhas</a></p>
  <section class="card"><h2>Nova campanha</h2>${src ? html`<p>${badge(AI_BADGE, 'info')} Texto trazido do rascunho do agente de divulgação. O link curto do evento virou {link}, o link próprio desta campanha.</p>` : ''}
  ${channelNotes(channel)}
  ${editForm(req, e, mods, v, { action: base(e), fromDraft: src?.draft.id, aiGenerated: !!src })}</section>` });
});

r.post('/eventos/:id/campanhas', async (req, res) => {
  const e = await ops.loadEvent(req, 'communication');
  const mods = await modsOf(e);
  const d = campaigns.readForm(req.body, mods.map((m) => m.id));
  const src = req.body.rascunho ? await aiDraft(req, e, req.body.rascunho) : null;
  const errors = campaigns.validate(d);
  if (d.audience.segments.includes('past') && !campaigns.canUsePast(req.member)) errors.push(campaigns.PAST_SCOPE);
  if (errors.length) {
    return res.status(400).page({ title: 'Nova campanha', wide: true, body: html`${await ops.tabs(req, e, '/campanhas')}<p><a href="${base(e)}">← Campanhas</a></p>
    <section class="card"><h2>Nova campanha</h2>${editForm(req, e, mods, d, { action: base(e), errors, fromDraft: src?.draft.id, aiGenerated: !!src })}</section>` });
  }
  const id = await campaigns.create(e, req.org, d, req.user.id, { aiGenerated: !!src });
  await audit(req, 'campaign.created', { orgId: req.org.id, entity: 'campaign', entityId: id, detail: { event: e.id, name: d.name, channel: d.channel, audience: d.audience, ai_draft: src?.draft.id ?? null } });
  res.flash('success', 'Rascunho da campanha salvo. Confira o público estimado e a prévia.');
  res.redirect(303, `${base(e)}/${id}`);
});

r.get('/eventos/:id/campanhas/:cid', async (req, res) => {
  const e = await ops.loadEvent(req, 'communication');
  await campaignPage(req, res, e, await loadCampaign(req, e));
});

r.post('/eventos/:id/campanhas/:cid', async (req, res) => {
  const e = await ops.loadEvent(req, 'communication'); const c = await loadCampaign(req, e);
  if (!EDITABLE.includes(c.status)) throw new UserError('Só é possível editar rascunhos. Volte a campanha para rascunho antes de editar.');
  const mods = await modsOf(e);
  const d = campaigns.readForm(req.body, mods.map((m) => m.id));
  const errors = campaigns.validate(d);
  if (d.audience.segments.includes('past') && !campaigns.canUsePast(req.member)) errors.push(campaigns.PAST_SCOPE);
  if (errors.length) return campaignPage(req, res, e, c, { form: { ...d, audience: JSON.stringify(d.audience) }, errors, status: 400 });
  const up = await db.run("UPDATE campaigns SET name=?, channel=?, subject=?, body=?, audience=?, status='draft', updated_at=? WHERE id=? AND status IN ('draft','rejected')",
    d.name, d.channel, d.channel === 'email' ? d.subject : null, d.body, JSON.stringify(d.audience), nowIso(), c.id);
  if (!up.changes) throw new UserError('A campanha mudou de situação. Recarregue a página.');
  if (c.share_link_id) await db.run('UPDATE share_links SET label=?, utm_medium=? WHERE id=? AND event_id=?', `Campanha: ${d.name}`.slice(0, 60), d.channel, c.share_link_id, e.id);
  await audit(req, 'campaign.updated', { orgId: req.org.id, entity: 'campaign', entityId: c.id, detail: { name: d.name, channel: d.channel, audience: d.audience } });
  res.flash('success', 'Rascunho salvo.');
  res.redirect(303, `${base(e)}/${c.id}`);
});

r.post('/eventos/:id/campanhas/:cid/ia', async (req, res) => {
  const e = await ops.loadEvent(req, 'communication'); const c = await loadCampaign(req, e);
  if (!EDITABLE.includes(c.status)) throw new UserError('Só é possível escrever com IA em rascunhos.');
  const blocked = ops.promoBlock(req.org);
  if (blocked) throw new UserError(blocked);
  try {
    const kind = c.channel === 'email' ? 'email' : 'whatsapp';
    const out = await promoAgent.generate(e, { channels: [kind], tone: req.body.tom, highlight: req.body.destaque, userId: req.user.id, orgId: req.org.id });
    const d = out.drafts[0];
    const body = campaigns.fitText(campaigns.normText(String(d.text).split(out.link).join('{link}')), LIMITS[c.channel]);
    const subject = c.channel === 'email' ? (d.subject || c.subject) : c.subject;
    await db.run("UPDATE campaigns SET body=?, subject=?, ai_generated=1, status='draft', updated_at=? WHERE id=? AND status IN ('draft','rejected')", body, subject, nowIso(), c.id);
    await audit(req, 'campaign.ai_generated', { orgId: req.org.id, entity: 'campaign', entityId: c.id, detail: { draft: d.id, tone: req.body.tom, provider: out.provider, model: out.model } });
    res.flash('success', 'Texto gerado por IA. Revise e ajuste antes de enviar: o envio pede a confirmação de que você revisou.');
  } catch (err) {
    if (!(err instanceof ai.AIError) && !err.userMessage) throw err;
    res.flash('error', err instanceof ai.AIError ? `Não foi possível gerar o texto. ${ai.userMessage(err)}` : err.userMessage);
  }
  res.redirect(303, `${base(e)}/${c.id}#cp-body`);
});

r.post('/eventos/:id/campanhas/:cid/teste', async (req, res) => {
  const e = await ops.loadEvent(req, 'communication'); const c = await loadCampaign(req, e);
  if (['sent', 'cancelled'].includes(c.status)) throw new UserError('Campanha encerrada: não há o que testar.');
  const out = await campaigns.sendTest(c, e, req.org, req.user);
  await audit(req, 'campaign.test_sent', { orgId: req.org.id, entity: 'campaign', entityId: c.id, detail: { channel: c.channel, live: out.live } });
  res.flash('success', out.live ? `Teste enviado para ${out.to}.` : `Teste registrado para ${out.to}. Fora de produção nada sai de verdade: confira na caixa de saída local.`);
  res.redirect(303, `${base(e)}/${c.id}#teste`);
});

/** Conferências comuns antes de pedir aprovação ou confirmar o envio. Devolve o público de agora. */
async function readyToSend(req, e, c, { review }) {
  const errs = campaigns.validate({ ...c, subject: c.subject || '', body: c.body || '' }, { strict: true });
  if (errs.length) throw new UserError(errs.join(' '));
  if (req.org.status !== 'active') throw new UserError(campaigns.ORG_INACTIVE, 403);
  if (campaigns.audienceOf(c).segments.includes('past') && !campaigns.canUsePast(req.member)) throw new UserError(campaigns.PAST_SCOPE, 403);
  if (e.status !== 'published') throw new UserError('Publique o evento (com inscrições abertas) para enviar campanhas.');
  const blocker = campaigns.sendBlocker(c.channel);
  if (blocker) throw new UserError(blocker);
  if (review && c.ai_generated && !req.body.revisado) throw new UserError('Confirme que revisou o texto gerado por IA antes de enviar.');
  const aud = await campaigns.audience(e, c);
  if (!aud.count) throw new UserError('Nenhuma pessoa autorizada no público escolhido: ninguém receberia a campanha.');
  return aud;
}

r.post('/eventos/:id/campanhas/:cid/enviar-para-aprovacao', async (req, res) => {
  const e = await ops.loadEvent(req, 'communication'); const c = await loadCampaign(req, e);
  if (!EDITABLE.includes(c.status)) throw new UserError('Só rascunhos podem ser enviados para aprovação.');
  if (!await campaigns.requireApproval()) throw new UserError('A plataforma não exige aprovação prévia no momento: use "Confirmar envio".');
  const aud = await readyToSend(req, e, c, { review: true });
  // nome e data do evento ficam congelados agora: a administração aprova exatamente o texto que vai sair
  const up = await db.run("UPDATE campaigns SET status='pending_approval', submitted_by=?, submitted_at=?, estimate=?, vars_snapshot=?, reject_reason=NULL, decided_by=NULL, decided_at=NULL, updated_at=? WHERE id=? AND status IN ('draft','rejected')",
    req.user.id, nowIso(), aud.count, campaigns.snapshotVars(e), nowIso(), c.id);
  if (!up.changes) throw new UserError('A campanha mudou de situação. Recarregue a página.');
  await audit(req, 'campaign.submitted', { orgId: req.org.id, entity: 'campaign', entityId: c.id, detail: { estimate: aud.count, excluded: aud.excluded, ai_reviewed: c.ai_generated ? true : undefined } });
  for (const a of await db.all("SELECT email FROM users WHERE is_admin=1 AND status='active'")) {
    await sendMail(a.email, `Campanha aguardando aprovação — ${c.name}`, `${req.org.trade_name || req.org.legal_name} enviou a campanha "${c.name}" (${CHANNELS[c.channel]}, evento ${e.name}) para aprovação. Público estimado: ${aud.count} pessoa(s).\n\nAnalise em ${config.baseUrl}/admin/campanhas`);
  }
  res.flash('success', 'Campanha enviada para aprovação. Você recebe a resposta por e-mail.');
  res.redirect(303, `${base(e)}/${c.id}`);
});

r.post('/eventos/:id/campanhas/:cid/enviar', async (req, res) => {
  const e = await ops.loadEvent(req, 'communication'); const c = await loadCampaign(req, e);
  const approval = await campaigns.requireApproval();
  const fromDraft = EDITABLE.includes(c.status);
  if (!(c.status === 'approved' || (fromDraft && !approval))) throw new UserError(fromDraft ? 'A campanha precisa ser aprovada pela administração da plataforma antes do envio.' : 'Esta campanha não pode ser enviada agora.');
  const aud = await readyToSend(req, e, c, { review: fromDraft });
  let when = nowIso();
  if (req.body.quando === 'agendar') {
    when = zonedToUtc(req.body.agendar_para, e.timezone);
    if (!when) throw new UserError('Informe a data e a hora do envio agendado.');
    if (when <= new Date(Date.now() + 60000).toISOString()) throw new UserError('O horário agendado precisa ser no futuro.');
    if (when > new Date(Date.now() + 90 * 864e5).toISOString()) throw new UserError('Agende para no máximo 90 dias a partir de hoje.');
  }
  const now = nowIso();
  // sem moderação, o nome e a data do evento ficam congelados agora; aprovada, vale o que foi congelado na análise
  const snap = fromDraft || !c.vars_snapshot ? campaigns.snapshotVars(e) : c.vars_snapshot;
  const up = await db.run(`UPDATE campaigns SET status='scheduled', scheduled_at=?, estimate=?, vars_snapshot=?, approved_at=COALESCE(approved_at, ?), submitted_by=COALESCE(submitted_by, ?), submitted_at=COALESCE(submitted_at, ?), updated_at=? WHERE id=? AND status=?`,
    when, aud.count, snap, now, req.user.id, now, now, c.id, c.status);
  if (!up.changes) throw new UserError('A campanha mudou de situação. Recarregue a página.');
  await audit(req, 'campaign.scheduled', { orgId: req.org.id, entity: 'campaign', entityId: c.id, detail: { at: when, estimate: aud.count, without_moderation: fromDraft || undefined, ai_reviewed: fromDraft && c.ai_generated ? true : undefined } });
  campaigns.kick();
  res.flash('success', req.body.quando === 'agendar' ? `Envio agendado para ${fmtDateTime(when, e.timezone)}. Você pode cancelar até lá.` : `Envio iniciado para ${aud.count} pessoa(s). ${campaigns.liveSending() ? 'As mensagens saem em lotes pela fila de envio.' : 'Fora de produção nada sai de verdade: tudo fica registrado na caixa de saída local.'}`);
  res.redirect(303, `${base(e)}/${c.id}`);
});

r.post('/eventos/:id/campanhas/:cid/rascunho', async (req, res) => {
  const e = await ops.loadEvent(req, 'communication'); const c = await loadCampaign(req, e);
  // Se o envio já começou (startSending trava a linha), este UPDATE espera e depois não encontra a campanha agendada
  const up = await db.run(`UPDATE campaigns SET status='draft', scheduled_at=NULL, approved_by=NULL, approved_at=NULL, decided_by=NULL, decided_at=NULL, vars_snapshot=NULL, updated_at=? WHERE id=? AND status IN (${BACK_TO_DRAFT.map(() => '?').join(',')})`, nowIso(), c.id, ...BACK_TO_DRAFT);
  if (!up.changes) throw new UserError('Esta campanha não pode voltar para rascunho.');
  await audit(req, 'campaign.back_to_draft', { orgId: req.org.id, entity: 'campaign', entityId: c.id, detail: { from: c.status } });
  res.flash('success', 'A campanha voltou para rascunho.');
  res.redirect(303, `${base(e)}/${c.id}`);
});

r.post('/eventos/:id/campanhas/:cid/cancelar', async (req, res) => {
  const e = await ops.loadEvent(req, 'communication'); const c = await loadCampaign(req, e);
  if (!CANCELLABLE.includes(c.status)) throw new UserError('Esta campanha não pode mais ser cancelada.');
  await campaigns.cancel(c, req.user.id);
  await audit(req, c.status === 'sending' ? 'campaign.interrupted' : 'campaign.cancelled', { orgId: req.org.id, entity: 'campaign', entityId: c.id, detail: { from: c.status } });
  res.flash('success', c.status === 'sending' ? 'Envio interrompido: quem ainda não recebeu não recebe mais.' : 'Campanha cancelada.');
  res.redirect(303, `${base(e)}/${c.id}`);
});

// ---------- página pública de descadastro (link do rodapé e cabeçalho List-Unsubscribe) ----------
const pub = express.Router();
const invalidPage = () => html`<section class="card narrow"><h1>Link de descadastro inválido</h1><p>O link pode ter sido copiado pela metade ou alterado. Se você tem conta, desligue a divulgação em <a href="/minha-conta/preferencias">Minha conta › Preferências</a>.</p></section>`;
pub.get('/descadastro', async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' });
  if (req.query.teste) return res.page({ title: 'Descadastro', body: html`<section class="card narrow"><h1>Envio de teste</h1><p>Este link veio de um envio de teste ou da prévia de uma campanha. Nos envios reais, ele abre esta página e a pessoa deixa de receber divulgações com um clique.</p></section>` });
  const t = String(req.query.t || '');
  const v = campaigns.verifyToken(t);
  const u = v ? await db.one('SELECT id, email, marketing_opt_in FROM users WHERE id=?', v.userId) : null;
  if (!u) return res.status(400).page({ title: 'Link inválido', body: invalidPage() });
  const c = await db.one('SELECT o.trade_name, o.legal_name FROM campaigns c JOIN organizations o ON o.id=c.org_id WHERE c.id=?', v.campaignId);
  if (!Number(u.marketing_opt_in)) return res.page({ title: 'Descadastro', body: html`<section class="card narrow"><h1>Você já não recebe divulgações</h1><p>A conta ${maskEmail(u.email)} não recebe divulgação de eventos. Avisos sobre suas inscrições continuam chegando. Para voltar a receber, use <a href="/minha-conta/preferencias">Minha conta › Preferências</a>.</p></section>` });
  res.page({ title: 'Deixar de receber divulgações', body: html`<section class="card narrow"><h1>Deixar de receber divulgações</h1>
    <p>Conta <strong>${maskEmail(u.email)}</strong>${c ? html` · mensagem enviada por <strong>${campaigns.orgName(c)}</strong>` : ''}.</p>
    <p>Ao confirmar, você deixa de receber divulgação de eventos (e-mail, WhatsApp e SMS) de todos os organizadores na ${APP_NAME}. Avisos sobre suas inscrições (confirmação, kit e mudanças no evento) continuam chegando.</p>
    <form method="post" action="/descadastro">${csrf(req)}<input type="hidden" name="t" value="${t}"><button class="btn btn-lg">Não quero mais receber divulgações</button></form>
    <p class="muted">Você pode voltar a receber quando quiser em Minha conta › Preferências.</p></section>` });
});
// Sem conferência de CSRF (src/app.js): o token assinado é a autorização, e o próprio programa de e-mail
// pode fazer este POST sozinho (List-Unsubscribe-Post: List-Unsubscribe=One-Click, RFC 8058)
pub.post('/descadastro', async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' });
  const oneClick = req.body?.['List-Unsubscribe'] === 'One-Click';
  const out = await campaigns.unsubscribe(String(req.body?.t || req.query.t || ''), req);
  if (!out) return oneClick ? res.status(400).type('text').send('Link de descadastro inválido.') : res.status(400).page({ title: 'Link inválido', body: invalidPage() });
  if (oneClick) return res.type('text').send('Descadastro concluído: você não receberá mais divulgações.');
  res.page({ title: 'Descadastro concluído', body: html`<section class="card narrow"><h1>Pronto</h1><p role="status">A conta ${maskEmail(out.user.email)} não vai mais receber divulgação de eventos. Avisos sobre suas inscrições continuam chegando.</p>
    <p class="muted">Mudou de ideia? Volte a receber em <a href="/minha-conta/preferencias">Minha conta › Preferências</a>.</p></section>` });
});

module.exports = r;
module.exports.publicRouter = pub;
