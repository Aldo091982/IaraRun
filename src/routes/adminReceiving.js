'use strict';
/**
 * Administração › Recebimentos e repasses: regras (comissão padrão, modelos liberados, retenção
 * automática, prazo do repasse), ajustes por organização e repasses das vendas que caíram na conta
 * da plataforma (marcar como repassado com data e comprovante privado, auditado, com e-mail ao organizador).
 * Montado dentro de routes/admin.js (requireAdmin já aplicado).
 */
const fs = require('node:fs');
const express = require('express');
const db = require('../db');
const { html, brl, fmtDateTime, fmtDateShort, UserError, NotFound, toCsv } = require('../lib/util');
const { audit } = require('../lib/core');
const { upload, csrfAfterMultipart, privatePath } = require('../lib/guards');
const R = require('../lib/receiving');
const mpOauth = require('../lib/mpOauth');
const { csrf, field, badge, table, tip } = require('../views/layout');
const { statementTable, statementTotals, periodForm, query } = require('../views/statement');

module.exports = function adminReceiving(nav) {
  const r = express.Router();
  const loadOrg = async (id) => { const o = await db.one('SELECT * FROM organizations WHERE id=?', Number(id)); if (!o) throw new NotFound('Organização não encontrada.'); return o; };
  const orgName = (o) => o.trade_name || o.legal_name || `Organização ${o.id}`;

  r.get('/recebimentos', async (req, res) => {
    const s = await R.settings(); const p = R.period(req.query);
    const orgs = await db.all("SELECT * FROM organizations WHERE status<>'onboarding' ORDER BY COALESCE(trade_name, legal_name)");
    const pending = await R.pendingByOrg(p);
    const pays = await db.all('SELECT x.*, o.trade_name, o.legal_name FROM payouts x JOIN organizations o ON o.id=x.org_id ORDER BY x.id DESC LIMIT 30');
    const accountOf = (o) => {
      const mp = o.mp_oauth_status === 'connected' ? 'Mercado Pago conectado' : o.mp_oauth_status === 'expired' ? 'Mercado Pago expirado' : null;
      const pix = ['test', 'live'].includes(R.orgPixMode(o)) ? 'Pix do banco ativo' : null;
      if (R.effectiveModel(o, s) === 'organizer') return [mp, pix].filter(Boolean).join(' · ') || html`${badge('Sem conta pronta', 'danger')}`;
      if (R.effectiveModel(o, s) === 'platform') return o.payout_account ? 'Dados de repasse cadastrados' : html`${badge('Sem dados de repasse', 'warn')}`;
      return '—';
    };
    res.page({ title: 'Recebimentos e repasses', wide: true, body: html`${nav('/admin/recebimentos')}
    <section class="card"><h2>Regras de recebimento</h2>
      ${tip('A comissão vale para vendas novas (cada pedido guarda o percentual da venda). É separada da taxa de serviço de Parâmetros, que continua sendo cobrada do atleta ou absorvida pelo organizador conforme o evento. Para cobrar só uma das duas, deixe a outra em 0%.')}
      <form method="post" action="/admin/recebimentos">${csrf(req)}
      <div class="row">${field('fee_percent', 'Comissão padrão da plataforma (%)', { type: 'number', value: s.fee_percent, attrs: 'step="0.01" min="0" max="50"', placeholder: '10', required: true, id: 'rv-fee', hint: 'Sobre o valor das inscrições e produtos (sem a taxa de serviço). Pode ser ajustada por organização abaixo.' })}
      ${field('payout_days', 'Repasse previsto: dias após a data do evento', { type: 'number', value: s.payout_days ?? '', attrs: 'min="0" max="120"', id: 'rv-days', hint: 'Vazio = "a combinar". Vale para quem recebe na conta da plataforma.' })}</div>
      <fieldset class="check-group"><legend>Formas de recebimento liberadas aos organizadores</legend>
        ${Object.entries(R.MODELS_ADMIN).map(([k, l]) => html`<label class="inline-check"><input type="checkbox" name="models" value="${k}" ${s.models.includes(k) ? 'checked' : ''}> ${l}${k === 'organizer' ? ' (Mercado Pago conectado ou Pix no banco do organizador; para o organizador aparece como "Na minha conta")' : ' (a plataforma recebe e repassa)'}</label>`)}
        <small class="hint">Organização que ainda não escolheu (ou cuja forma não está liberada) só tem cobranças de teste: as reais ficam bloqueadas até a escolha. Vendas de teste ou demonstração nunca entram nos repasses.</small></fieldset>
      ${field('mp_fee_mode', 'Mercado Pago do organizador: parte da plataforma', { value: s.mp_fee_mode, options: [['inform', 'Só informar (o organizador recebe tudo e acerta depois)'], ['retain', 'Reter automaticamente em cada pagamento (marketplace_fee)']], id: 'rv-mode', hint: 'A retenção automática só é possível no Mercado Pago; no Pix do banco do organizador o valor devido é só informado.' })}
      ${mpOauth.ready() ? '' : html`<p class="muted">Conexão de contas Mercado Pago indisponível: preencha client id, client secret e a chave secreta das notificações em <a href="/admin/integracoes?abrir=mercadopago#int-mercadopago">Integrações › Mercado Pago</a>.</p>`}
      <button class="btn">Salvar regras</button></form></section>
    <section class="card"><h2>Organizações</h2>${table(['Organização', 'Forma escolhida', 'Conta', 'Comissão', 'Mercado Pago', 'Ajustar'], orgs.map((o) => [orgName(o),
      o.receiver_model ? html`${R.MODELS_ADMIN[o.receiver_model]}${s.models.includes(o.receiver_model) ? '' : html` ${badge('não liberada', 'warn')}`}${o.receiver_changed_at ? html`<br><small class="muted">desde ${fmtDateShort(o.receiver_changed_at)}</small>` : ''}` : badge('Não escolhida', 'muted'),
      accountOf(o), o.platform_fee_percent != null ? html`<strong>${R.fmtPct(o.platform_fee_percent)}</strong>` : `${R.fmtPct(s.fee_percent)} (padrão)`, o.mp_fee_mode ? { retain: 'Reter', inform: 'Só informar' }[o.mp_fee_mode] : 'Padrão',
      html`<form method="post" action="/admin/recebimentos/organizacoes/${o.id}" class="inline">${csrf(req)}<label class="sr-only" for="of-${o.id}">Comissão de ${orgName(o)} (%)</label><input id="of-${o.id}" name="fee_percent" type="number" step="0.01" min="0" max="50" value="${o.platform_fee_percent ?? ''}" placeholder="padrão" style="width:6rem">
        <label class="sr-only" for="om-${o.id}">Retenção no Mercado Pago de ${orgName(o)}</label><select id="om-${o.id}" name="mp_fee_mode"><option value="" ${o.mp_fee_mode ? '' : 'selected'}>Padrão</option><option value="retain" ${o.mp_fee_mode === 'retain' ? 'selected' : ''}>Reter</option><option value="inform" ${o.mp_fee_mode === 'inform' ? 'selected' : ''}>Só informar</option></select>
        <button class="btn btn-sm btn-ghost">Salvar</button></form>`]), { emptyMsg: 'Nenhuma organização cadastrada.' })}</section>
    <section class="card" id="repasses"><div class="section-head"><h2>Repasses pendentes (dinheiro na conta da plataforma)</h2></div>
      ${periodForm('/admin/recebimentos', p)}
      ${table(['Organização', 'Pedidos', 'Vendas', 'Plataforma (taxa + comissão)', 'Líquido a repassar', 'Previsto', 'Dados de repasse', ''], pending.map((x) => [orgName(x.org), String(x.count), brl(x.totals.gross), brl(x.totals.platform), html`<strong>${brl(x.totals.net)}</strong>`, x.expected ? fmtDateShort(x.expected) : 'a combinar', x.hasAccount ? (x.accountChanged ? badge('Alterados há menos de 7 dias: confira', 'danger') : 'Cadastrados') : badge('Não cadastrados', 'warn'),
        html`<a href="/admin/recebimentos/repasses/${x.org.id}${query(p)}">Ver e registrar repasse</a>`]), { emptyMsg: 'Nenhum repasse pendente no período.' })}</section>
    <section class="card"><h2>Últimos repasses registrados</h2>${table(['Data', 'Organização', 'Pedidos', 'Líquido', 'Comprovante', 'Registrado em'], pays.map((x) => [x.paid_on.split('-').reverse().join('/'), x.trade_name || x.legal_name, String(x.orders_count), brl(x.net_cents), x.receipt_key ? html`<a href="/admin/recebimentos/comprovantes/${x.id}" target="_blank" rel="noopener">Ver</a>` : '—', fmtDateTime(x.created_at)]), { emptyMsg: 'Nenhum repasse registrado.' })}</section>` });
  });
  r.post('/recebimentos', async (req, res) => {
    await R.saveSettings(req.body, req);
    res.flash('success', 'Regras de recebimento salvas. Valem para as vendas novas.');
    res.redirect(303, '/admin/recebimentos');
  });
  r.post('/recebimentos/organizacoes/:id', async (req, res) => {
    const o = await loadOrg(req.params.id);
    await R.saveOrgTerms(o, req.body, req);
    res.flash('success', `${orgName(o)}: condições salvas. Valem para as vendas novas.`);
    res.redirect(303, '/admin/recebimentos');
  });

  r.get('/recebimentos/repasses/:orgId', async (req, res) => {
    const o = await loadOrg(req.params.orgId); const p = R.period(req.query);
    const st = await R.statement({ orgId: o.id, from: p.from, to: p.to, pendingOnly: true });
    const acc = R.payoutAccount(o);
    if (acc) await audit(req, 'admin.payout_account_viewed', { orgId: o.id, entity: 'organization', entityId: o.id });
    const today = new Date().toISOString().slice(0, 10);
    res.page({ title: `Repasse — ${orgName(o)}`, wide: true, body: html`${nav('/admin/recebimentos')}
    <p><a href="/admin/recebimentos#repasses">← Repasses pendentes</a></p>
    <section class="card"><div class="section-head"><h2>Repasse pendente — ${orgName(o)}</h2><a class="btn btn-ghost" href="/admin/recebimentos/repasses.csv${query(p, { org: o.id })}">Exportar CSV</a></div>
      ${periodForm(`/admin/recebimentos/repasses/${o.id}`, p)}
      <dl class="defs"><dt>Destino do repasse</dt><dd>${acc ? R.describePayout(acc, { masked: false }) : badge('O organizador ainda não cadastrou os dados de repasse', 'danger')}${o.payout_account_at ? html`<br><small class="muted">Atualizado em ${fmtDateTime(o.payout_account_at)}</small>` : ''}</dd></dl>
      ${acc && R.payoutRecentlyChanged(o) ? html`<div class="alert alert-error" role="alert"><strong>Atenção: os dados de repasse foram alterados há menos de 7 dias</strong> (${fmtDateTime(o.payout_account_at)}). Antes de transferir, confirme a troca com o responsável da organização por um canal conhecido (telefone ou e-mail de cadastro).</div>` : ''}
      ${acc && R.orgDoc(o) && acc.holder_doc !== R.orgDoc(o) ? html`<div class="alert alert-error" role="alert"><strong>O titular da conta não é a organização</strong> (documento diferente do cadastro). Não transfira antes de confirmar com o responsável.</div>` : ''}
      <p class="muted">Dados completos exibidos só para a administração; este acesso fica registrado na auditoria. Só entram vendas com dinheiro real: cobranças de teste ou demonstração ficam fora.</p>
      ${statementTotals(st.totals, { admin: true })}${statementTable(st, { emptyMsg: 'Nenhuma venda pendente de repasse no período.' })}</section>
    ${st.rows.length ? html`<section class="card"><h2>Registrar o repasse feito</h2>
      <form method="post" action="/admin/recebimentos/repasses/${o.id}" enctype="multipart/form-data">${csrf(req)}<input type="hidden" name="ids" value="${st.rows.map((x) => x.id).join(',')}">
      <input type="hidden" name="expected_net" value="${st.totals.net}"><input type="hidden" name="expected_count" value="${st.rows.length}">
      <p>${st.rows.length} pedido(s) · líquido a repassar <strong>${brl(st.totals.net)}</strong>. Transfira exatamente este valor: se um reembolso ou uma taxa mudar o líquido antes do registro, o sistema pede para conferir de novo.</p>
      <div class="row">${field('paid_on', 'Data em que o repasse foi feito', { type: 'date', value: today, required: true, id: 'po-date' })}
      <div class="field"><label for="po-file">Comprovante (PDF, PNG ou JPG até 5 MB) <span class="req" aria-hidden="true">*</span></label><input type="file" id="po-file" name="receipt" accept="application/pdf,image/png,image/jpeg" required><small class="hint">Guardado em área privada; o organizador vê o comprovante no extrato dele.</small></div></div>
      ${field('note', 'Observação (opcional)', { id: 'po-note', attrs: 'maxlength="500"' })}
      <button class="btn">Marcar como repassado</button></form></section>` : ''}` });
  });
  r.post('/recebimentos/repasses/:orgId', upload(5).single('receipt'), csrfAfterMultipart, async (req, res) => {
    const o = await loadOrg(req.params.orgId);
    try {
      const x = await R.markPayout({ org: o, ids: req.body.ids, paidOn: req.body.paid_on, file: req.file, note: req.body.note, req, expectedNet: req.body.expected_net, expectedCount: req.body.expected_count });
      res.flash('success', `Repasse de ${brl(x.net_cents)} registrado para ${orgName(o)}. O organizador foi avisado por e-mail.`);
      res.redirect(303, '/admin/recebimentos#repasses');
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      res.flash('error', e.message);
      res.redirect(303, `/admin/recebimentos/repasses/${o.id}`);
    }
  });
  r.get('/recebimentos/repasses.csv', async (req, res) => {
    const o = await loadOrg(req.query.org); const p = R.period(req.query);
    const st = await R.statement({ orgId: o.id, from: p.from, to: p.to, pendingOnly: req.query.todos ? false : true });
    await audit(req, 'export.payouts', { orgId: o.id, detail: { de: p.de, ate: p.ate, rows: st.rows.length } });
    res.type('text/csv').attachment(`repasse-${o.id}.csv`).send(toCsv(st.rows, R.CSV_COLUMNS));
  });
  r.get('/recebimentos/comprovantes/:id', async (req, res) => {
    const x = await db.one('SELECT * FROM payouts WHERE id=?', Number(req.params.id));
    if (!x || !x.receipt_key) throw new NotFound('Comprovante não encontrado.');
    const p = privatePath(x.receipt_key);
    if (!fs.existsSync(p)) throw new NotFound('Arquivo indisponível.');
    await audit(req, 'payout.receipt_viewed', { orgId: x.org_id, entity: 'payout', entityId: x.id });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `inline; filename="comprovante-repasse-${x.id}${p.slice(p.lastIndexOf('.'))}"`);
    res.type(x.receipt_mime).send(fs.readFileSync(p));
  });
  return r;
};
