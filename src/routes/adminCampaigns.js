'use strict';
/**
 * Administração › Campanhas (/admin/campanhas): moderação das campanhas de divulgação dos organizadores
 * (conteúdo, público estimado, aprovar ou recusar com motivo, com e-mail ao organizador) e visão geral dos
 * envios. A exigência de aprovação e o limite diário ficam em Administração › Parâmetros.
 * Montado dentro de routes/admin.js (requireAdmin já aplicado).
 */
const express = require('express');
const db = require('../db');
const config = require('../config');
const { html, fmtDateTime, nowIso, UserError, NotFound } = require('../lib/util');
const { audit, sendMail } = require('../lib/core');
const { csrf, badge, table, tip } = require('../views/layout');
const campaigns = require('../lib/campaigns');

const { CHANNELS, STATUS, EXCLUDED } = campaigns;
const statusBadge = (c) => badge(...(STATUS[c.status] || [c.status, 'muted']));
const SAMPLE = { name: 'Maria' }; // nome de exemplo na prévia

module.exports = function adminCampaigns(nav) {
  const r = express.Router();

  r.get('/campanhas', async (req, res) => {
    const approval = await campaigns.requireApproval(); const limit = await campaigns.dailyLimit();
    const pend = await db.all("SELECT * FROM campaigns WHERE status='pending_approval' ORDER BY submitted_at, id LIMIT 50");
    const items = [];
    for (const c of pend) {
      const ev = await db.one('SELECT * FROM events WHERE id=?', c.event_id);
      const org = await db.one('SELECT * FROM organizations WHERE id=?', c.org_id);
      const who = await db.one('SELECT name, email FROM users WHERE id=?', c.submitted_by || c.created_by);
      const mods = await db.all('SELECT id, name FROM modalities WHERE event_id=?', ev.id);
      const aud = await campaigns.audience(ev, c);
      const msg = campaigns.render(c, await campaigns.context(c, ev, org), SAMPLE, { mode: 'preview' });
      items.push({ c, ev, org, who, aud, msg, audienceText: campaigns.describeAudience(campaigns.audienceOf(c), mods) });
    }
    const recent = await db.all(`SELECT c.*, e.name event_name, e.slug, o.trade_name, o.legal_name,
        (SELECT COUNT(*) FROM campaign_recipients x WHERE x.campaign_id=c.id) recipients,
        (SELECT COUNT(*) FROM campaign_recipients x WHERE x.campaign_id=c.id AND x.status IN ('sent','local')) delivered,
        (SELECT COUNT(*) FROM campaign_recipients x WHERE x.campaign_id=c.id AND x.status='failed') failed,
        (SELECT COUNT(*) FROM campaign_recipients x WHERE x.campaign_id=c.id AND x.unsubscribed_at IS NOT NULL) unsubscribed
      FROM campaigns c JOIN events e ON e.id=c.event_id JOIN organizations o ON o.id=c.org_id WHERE c.status<>'draft' ORDER BY c.id DESC LIMIT 100`);
    res.page({ title: 'Campanhas', wide: true, body: html`${nav('/admin/campanhas')}
    ${campaigns.liveSending() ? '' : html`<div class="alert alert-warn" role="note">Fora de produção (ambiente de ${config.env === 'test' ? 'testes' : 'desenvolvimento'}): nenhuma mensagem de campanha sai de verdade; tudo fica só registrado na caixa de saída local.</div>`}
    <section class="card"><h2>Regras</h2>
      <p>Moderação: ${approval ? badge('Campanhas de organizadores precisam de aprovação', 'ok') : badge('Sem aprovação prévia: organizadores enviam direto', 'warn')} · Limite: <strong>${String(limit)}</strong> mensagem(ns) por organização por dia. <a href="/admin/parametros#campanhas">Alterar em Parâmetros</a></p>
      ${tip('Recebe só quem autorizou divulgação (no WhatsApp/SMS, também a divulgação por esse canal, separada dos avisos sobre inscrições). Toda mensagem leva a identificação do organizador e o descadastro de um clique. Confira se o texto é verdadeiro, se fala do evento indicado e se não pede dados pessoais nem leva a outros sites suspeitos.')}</section>
    <section class="card" id="pendentes"><h2>Aguardando aprovação ${items.length ? badge(`${items.length} pendente(s)`, 'warn') : ''}</h2>
    ${items.length ? items.map(({ c, ev, org, who, aud, msg, audienceText }) => html`<article class="campaign-review" id="campanha-${c.id}" aria-labelledby="cr-h-${c.id}">
      <h3 id="cr-h-${c.id}">${c.name} ${badge(CHANNELS[c.channel] || c.channel, 'muted')} ${c.ai_generated ? badge('Contém texto gerado por IA', 'info') : ''}</h3>
      <p class="muted">${org.trade_name || org.legal_name}${org.status !== 'active' ? ` (organização não ativa: ${org.status})` : ''} · evento <a href="/e/${ev.slug}" target="_blank" rel="noopener">${ev.name}</a> (${ev.status === 'published' ? 'publicado' : `situação: ${ev.status}`}) · enviada em ${fmtDateTime(c.submitted_at)}${who ? ` por ${who.name} (${who.email})` : ''}</p>
      <p><strong>Público:</strong> ${audienceText}. Estimativa de agora: <strong data-estimate="${aud.count}">${String(aud.count)}</strong> pessoa(s) · ${String(aud.unauthorized)} excluída(s) por falta de autorização · ${String(aud.excluded.no_contact)} ${EXCLUDED.no_contact} · ${String(aud.excluded.duplicate)} repetida(s).</p>
      <div class="campaign-preview campaign-preview-${c.channel}">${c.channel === 'email' ? html`<p class="cp-subject"><span class="muted">Assunto:</span> <strong>${msg.subject || '(sem assunto)'}</strong></p>` : ''}<pre class="mail-body">${msg.body}</pre></div>
      <p class="hint">Prévia com o nome de exemplo "${SAMPLE.name}" no lugar de {nome}. O nome e a data do evento ficaram congelados no envio para análise: mudanças posteriores no evento não alteram o texto aprovado.</p>
      <div class="row-actions"><form method="post" action="/admin/campanhas/${c.id}/aprovar" class="inline">${csrf(req)}<input type="hidden" name="v" value="${campaigns.version(c)}"><button class="btn btn-sm" aria-label="Aprovar campanha ${c.name}">Aprovar</button></form>
      <form method="post" action="/admin/campanhas/${c.id}/recusar" class="inline">${csrf(req)}<input type="hidden" name="v" value="${campaigns.version(c)}"><label class="sr-only" for="cr-${c.id}">Motivo da recusa de ${c.name}</label><input id="cr-${c.id}" name="reason" placeholder="Motivo da recusa (vai para o organizador)" maxlength="500" required> <button class="btn btn-ghost btn-sm danger" aria-label="Recusar campanha ${c.name}">Recusar</button></form></div>
    </article>`) : html`<p class="muted">Nenhuma campanha aguardando aprovação.</p>`}</section>
    <section class="card"><h2>Últimas campanhas</h2>${table(['Data', 'Organização', 'Evento', 'Campanha', 'Canal', 'Situação', 'Destinatários', 'Enviadas', 'Falhas', 'Descadastros'], recent.map((c) => [
      fmtDateTime(c.submitted_at || c.created_at), c.trade_name || c.legal_name, c.event_name, c.name, CHANNELS[c.channel] || c.channel,
      html`${statusBadge(c)}${c.status === 'rejected' && c.reject_reason ? html`<br><span class="muted">Motivo: ${c.reject_reason}</span>` : ''}`,
      String(c.recipients), c.live != null && Number(c.live) === 0 ? `${c.delivered} (só registradas)` : String(c.delivered), String(c.failed), String(c.unsubscribed)]), { emptyMsg: 'Nenhuma campanha enviada para análise ou envio ainda.' })}
    <p class="muted">Todas as ações ficam em <a href="/admin/auditoria?acao=campaign">Auditoria</a>.</p></section>` });
  });

  r.post('/campanhas/:id/:acao', async (req, res) => {
    const acao = req.params.acao;
    if (!['aprovar', 'recusar'].includes(acao) || !/^\d{1,15}$/.test(req.params.id)) throw new NotFound();
    const c = await db.one('SELECT c.*, e.name event_name, e.status event_status, o.status org_status FROM campaigns c JOIN events e ON e.id=c.event_id JOIN organizations o ON o.id=c.org_id WHERE c.id=?', Number(req.params.id));
    if (!c) throw new NotFound('Campanha não encontrada.');
    if (c.status !== 'pending_approval') throw new UserError('Esta campanha já foi analisada ou voltou para rascunho.');
    // A decisão vale para a versão que estava na tela: se o organizador mudou algo depois, é preciso rever
    const CHANGED = 'A campanha mudou desde que você abriu a página (o organizador editou e enviou de novo). Revise o conteúdo atualizado antes de decidir.';
    if (String(req.body.v || '') !== campaigns.version(c)) throw new UserError(CHANGED, 409);
    const to = await db.one('SELECT email FROM users WHERE id=?', c.submitted_by || c.created_by);
    const link = `${config.baseUrl}/organizador/eventos/${c.event_id}/campanhas/${c.id}`;
    if (acao === 'aprovar') {
      if (c.event_status !== 'published') throw new UserError('O evento não está publicado com inscrições abertas: recuse a campanha e explique o motivo.');
      if (c.org_status !== 'active') throw new UserError('A organização não está ativa na plataforma: recuse a campanha e explique o motivo.');
      const up = await db.run("UPDATE campaigns SET status='approved', approved_by=?, approved_at=?, decided_by=?, decided_at=?, reject_reason=NULL, updated_at=? WHERE id=? AND status='pending_approval' AND COALESCE(updated_at,'')=?", req.user.id, nowIso(), req.user.id, nowIso(), nowIso(), c.id, c.updated_at || '');
      if (!up.changes) throw new UserError(CHANGED, 409);
      await audit(req, 'admin.campaign.approved', { orgId: c.org_id, entity: 'campaign', entityId: c.id, detail: { event: c.event_id, channel: c.channel } });
      if (to) await sendMail(to.email, `Campanha aprovada — ${c.name}`, `A campanha "${c.name}" (${CHANNELS[c.channel]}) do evento ${c.event_name} foi aprovada pela administração da plataforma.\n\nAbra a campanha para enviar agora ou agendar o envio: ${link}`);
      res.flash('success', 'Campanha aprovada. O organizador foi avisado e escolhe quando enviar.');
    } else {
      const reason = String(req.body.reason || '').replace(/\s+/g, ' ').trim().slice(0, 500);
      if (!reason) throw new UserError('Informe o motivo da recusa.');
      const up = await db.run("UPDATE campaigns SET status='rejected', reject_reason=?, decided_by=?, decided_at=?, approved_by=NULL, approved_at=NULL, updated_at=? WHERE id=? AND status='pending_approval' AND COALESCE(updated_at,'')=?", reason, req.user.id, nowIso(), nowIso(), c.id, c.updated_at || '');
      if (!up.changes) throw new UserError(CHANGED, 409);
      await audit(req, 'admin.campaign.rejected', { orgId: c.org_id, entity: 'campaign', entityId: c.id, detail: { reason } });
      if (to) await sendMail(to.email, `Campanha não aprovada — ${c.name}`, `A campanha "${c.name}" (${CHANNELS[c.channel]}) do evento ${c.event_name} não foi aprovada pela administração da plataforma.\n\nMotivo: ${reason}\n\nVocê pode ajustar e enviar de novo para aprovação: ${link}`);
      res.flash('success', 'Campanha recusada. O organizador foi avisado por e-mail com o motivo.');
    }
    res.redirect(303, '/admin/campanhas#pendentes');
  });

  return r;
};
