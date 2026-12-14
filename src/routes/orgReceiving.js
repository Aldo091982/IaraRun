'use strict';
/**
 * Organizador › Recebimentos: escolha "Na minha conta" × "Na conta da plataforma", contas próprias
 * (Mercado Pago por OAuth, Pix no banco), dados de repasse e extrato. Montado dentro de routes/organizer.js
 * (requireOrg já aplicado). Alterações só pelo responsável; extrato exige a função Financeiro.
 */
const fs = require('node:fs');
const express = require('express');
const db = require('../db');
const config = require('../config');
const { html, brl, fmtDateTime, fmtDateShort, UserError, NotFound, nowIso, toCsv } = require('../lib/util');
const { audit, sendMail } = require('../lib/core');
const { perm, upload, csrfAfterMultipart, privatePath } = require('../lib/guards');
const { can } = require('../lib/orgs');
const { MODE_LABEL } = require('../lib/payments');
const R = require('../lib/receiving');
const mpOauth = require('../lib/mpOauth');
const pixBank = require('../lib/pixBank');
const { fmtCnpj, fmtCpf } = require('../lib/docs');
const { csrf, field, badge, table, tip } = require('../views/layout');
const { integrationField, copyField } = require('../views/integrationField');
const { statementTable, statementTotals, periodForm, query } = require('../views/statement');

module.exports = function orgReceiving(orgHeader) {
  const r = express.Router();
  const owner = (req, res, next) => (req.member.role === 'owner' ? next() : next(new UserError('Somente o responsável pela organização altera a forma de recebimento.', 403)));
  const back = (res, anchor = '') => res.redirect(303, `/organizador/recebimentos${anchor}`);
  const fresh = async (req) => await db.one('SELECT * FROM organizations WHERE id=?', req.org.id);

  // Membro com Financeiro limitado a alguns eventos: vê só esses eventos e não vê os repasses
  // (cada repasse soma vendas de toda a organização e pode trazer dados bancários).
  const visibleIds = async (req) => {
    const evs = await db.all('SELECT id FROM events WHERE org_id=?', req.org.id);
    return evs.map((e) => e.id).filter((id) => can(req.member, 'finance', id));
  };
  const allEvents = (m) => m.role === 'owner' || !m.eventIds;

  r.get('/recebimentos', async (req, res) => {
    const o = await fresh(req); const s = await R.settings();
    const model = R.effectiveModel(o, s); const pct = R.feePercent(o, s); const mode = R.feeMode(o, s);
    const opt = await R.checkoutOptions(o);
    const isOwner = req.member.role === 'owner';
    const mp = mpOauth.status(o); const pb = R.orgPixConfig(o); const pixMode = R.orgPixMode(o, pb);
    const preset = pb ? pixBank.preset(pb) : null;
    const payout = R.payoutAccount(o);
    const verified = o.pix_bank_verified ? JSON.parse(o.pix_bank_verified) : null;
    const pctText = `${R.fmtPct(pct)} sobre o valor das inscrições e produtos (sem a taxa de serviço)${o.platform_fee_percent != null ? ' — percentual definido para a sua organização' : ' — percentual padrão da plataforma'}`;
    const chosenNotAllowed = o.receiver_model && !s.models.includes(o.receiver_model);
    const optionText = {
      organizer: html`O dinheiro cai direto na <strong>sua conta</strong> (Mercado Pago conectado ou Pix no seu banco). A plataforma apenas informa o valor devido: taxa de serviço + comissão de <strong>${R.fmtPct(pct)}</strong>${mode === 'retain' ? html` — no Mercado Pago, esse valor é <strong>retido automaticamente</strong> em cada pagamento` : html` — o acerto com a plataforma é feito conforme o contrato`}.
        <strong>Antes de vender:</strong> você precisará conectar sua conta Mercado Pago ou configurar a API Pix do seu banco (conta PJ e certificado digital). Até lá, as inscrições pagas ficam indisponíveis para os atletas.`,
      platform: html`O dinheiro cai na <strong>conta da plataforma</strong>, que repassa a você o valor líquido (vendas − reembolsos − taxas do meio de pagamento − taxa de serviço − comissão de <strong>${R.fmtPct(pct)}</strong>) nos dados de repasse que você cadastrar. Repasse previsto: ${s.payout_days != null ? `${s.payout_days} dia(s) após a data do evento` : 'a combinar com a plataforma'}.`,
    };
    const st = can(req.member, 'finance') ? await R.statement({ orgId: o.id, eventIds: await visibleIds(req) }) : null;
    // Já vende hoje: trocar de forma pode bloquear as vendas até a conta nova ficar pronta
    const confirmChange = opt.model && !opt.blocked ? 'As vendas novas passam a seguir a forma escolhida. Se escolher "Na minha conta", as inscrições pagas ficam indisponíveis até você conectar o Mercado Pago ou ativar o Pix do seu banco. Continuar?' : null;
    const pt = payout?.kind === 'pix' ? payout : null; const bk = payout?.kind === 'bank' ? payout : null;
    const docNow = R.orgDoc(o);
    res.page({ title: 'Recebimentos', wide: true, body: html`${orgHeader(req, '/organizador/recebimentos')}
    ${opt.blocked && opt.blocked !== 'none' ? html`<div class="alert alert-warn" role="status"><strong>Inscrições pagas indisponíveis no momento para os atletas.</strong> ${chosenNotAllowed && isOwner ? 'Escolha outra forma de recebimento abaixo.' : R.blockText(opt.blocked, { models: s.models, isOwner })}</div>` : ''}
    ${chosenNotAllowed ? html`<div class="alert alert-warn">A forma escolhida (${R.MODELS[o.receiver_model]}) não está mais liberada pela plataforma. ${isOwner ? 'Escolha outra para novas vendas.' : 'Peça ao responsável pela organização para escolher outra.'}</div>` : ''}
    <section class="card" id="forma"><h2>Como você recebe as inscrições pagas</h2>
      <dl class="defs"><dt>Forma escolhida</dt><dd>${model ? html`${badge(R.MODELS[model], 'ok')}${o.receiver_changed_at ? ` desde ${fmtDateTime(o.receiver_changed_at)}` : ''}` : chosenNotAllowed ? badge('Forma não liberada — escolha outra', 'warn') : badge('Ainda não escolhida — cobranças reais bloqueadas', 'warn')}</dd>
      <dt>Comissão da plataforma vigente</dt><dd>${pctText}</dd>
      <dt>Taxa de serviço</dt><dd>Definida pela plataforma em cada evento (paga pelo atleta ou absorvida pela organização) e também é da plataforma.</dd>
      <dt>Ambiente de pagamento da plataforma</dt><dd>${MODE_LABEL[config.mp.mode]}</dd></dl>
      ${isOwner ? (s.models.length ? html`<form method="post" action="/organizador/recebimentos/modelo" ${confirmChange ? html`data-confirm="${confirmChange}"` : ''}>${csrf(req)}
        <fieldset class="pay-methods"><legend>Escolha onde o dinheiro das inscrições vai cair</legend>
        ${Object.keys(R.MODELS).filter((k) => s.models.includes(k)).map((k) => html`<label class="pay-option"><input type="radio" name="modelo" value="${k}" ${model === k ? 'checked' : ''} required><span class="pay-text"><strong>${R.MODELS[k]}</strong><small>${optionText[k]}</small></span></label>`)}</fieldset>
        ${field('ciente', 'Entendo que a mudança vale só para vendas novas: pedidos já feitos mantêm a forma e o percentual da época.', { type: 'checkbox', id: 'rc-ciente' })}
        <button class="btn">Salvar forma de recebimento</button></form>` : html`<div class="alert alert-warn">A plataforma ainda não liberou as formas de recebimento. Fale com o suporte.</div>`) : html`<p class="muted">Somente o responsável pela organização altera a forma de recebimento.</p>`}
      ${tip('Cada pedido guarda a forma de recebimento e o percentual vigentes no momento da venda. A escolha fica registrada na auditoria.')}</section>
    ${model === 'organizer' ? html`
    <section class="card" id="mercadopago"><h2>Sua conta Mercado Pago</h2>
      <p>${{ connected: badge(`Conectada${mp.mode === 'test' ? ' (testes)' : ''}`, 'ok'), expired: badge('Autorização expirada: reconecte', 'danger'), none: badge('Não conectada', 'muted') }[mp.status] || badge(mp.status, 'muted')}
      ${mp.status === 'connected' ? html` Conta ${mp.userId} desde ${fmtDateTime(mp.since)}${mp.expiresAt ? ` · autorização renovada automaticamente (vence em ${fmtDateShort(mp.expiresAt)})` : ''}.` : ''}</p>
      <p class="muted">${mode === 'retain' ? 'Em cada pagamento, o Mercado Pago separa automaticamente a parte da plataforma (taxa de serviço + comissão) e deposita o restante na sua conta.' : 'O valor integral cai na sua conta; o extrato mostra o valor devido à plataforma.'} Pix, cartão e saldo Mercado Pago conforme a sua conta.</p>
      ${!mpOauth.ready() ? html`<div class="alert alert-warn">A plataforma ainda não concluiu a configuração da conexão com o Mercado Pago. Enquanto isso, use o Pix no seu banco ou fale com o suporte.</div>`
      : isOwner ? html`<div class="test-row">${mp.status !== 'connected' ? html`<form method="post" action="/organizador/recebimentos/mercadopago/conectar">${csrf(req)}<button class="btn">Conectar minha conta Mercado Pago</button></form>` : ''}
        ${mp.status !== 'none' ? html`<form method="post" action="/organizador/recebimentos/mercadopago/desconectar" data-confirm="Desconectar a conta Mercado Pago? As inscrições pagas por ela ficam indisponíveis até reconectar.">${csrf(req)}<button class="btn btn-ghost">Desconectar</button></form>` : ''}</div>
        <p class="muted">Você será levado ao Mercado Pago para autorizar a plataforma a criar cobranças na sua conta. Nenhuma senha passa pela plataforma.</p>` : ''}</section>
    <section class="card" id="pix"><h2>Pix direto no seu banco</h2>
      <p>${{ disabled: badge(pb?.bank ? 'Incompleto' : 'Não configurado', 'muted'), unverified: badge('Configurado, falta a cobrança de teste', 'warn'), test: badge(`Funcionando (homologação) desde ${verified ? fmtDateTime(verified.at) : '—'}`, 'info'), live: badge(`Funcionando desde ${verified ? fmtDateTime(verified.at) : '—'}`, 'ok') }[pixMode]}</p>
      <p class="muted">Cobrança com QR Code e confirmação automática pela API Pix do seu banco (Inter, Sicoob, Banco do Brasil, Itaú, Santander ou Efí). Precisa de conta PJ com a API Pix liberada pelo banco e do certificado digital da integração (emitido pelo banco ou o e-CNPJ A1, conforme o banco). Sem retenção automática: o extrato mostra o valor devido à plataforma. Só aparece para o atleta depois que uma cobrança de teste de R$ 0,01 for paga e confirmada pelo banco.</p>
      ${isOwner ? html`<ol class="muted"><li>Escolha o banco e o ambiente, preencha os dados da integração criada no banco, envie o certificado e salve.</li><li>Clique em <strong>Testar conexão</strong>.</li><li>Clique em <strong>Registrar webhook</strong> (avisa a plataforma quando o Pix for pago).</li><li>Gere a <strong>cobrança de teste de R$ 0,01</strong> e pague pelo app de qualquer banco: o Pix passa a aparecer para os atletas.</li></ol>
        ${preset ? html`<div class="alert ${preset.check ? 'alert-warn' : 'alert-info'}"><strong>Onde conseguir os dados no ${preset.label}:</strong> ${preset.note}${preset.check ? ' Os endereços da API deste banco usados pela plataforma ainda não foram confirmados: se o teste de conexão falhar, fale com o suporte da plataforma.' : ''}</div>` : ''}
        <form method="post" action="/organizador/recebimentos/pix" enctype="multipart/form-data" autocomplete="off">${csrf(req)}${R.orgPixFormState(o).map((f) => integrationField(f, { prefix: 'op' }))}<button class="btn">Salvar Pix do meu banco</button></form>
        ${pb && pixMode !== 'disabled' ? html`${copyField('op-webhook', 'Endereço do webhook (o botão "Registrar webhook" já cadastra no seu banco)', pixBank.webhookUrl(pb, o.id))}<div class="test-row">
          <form method="post" action="/organizador/recebimentos/pix/token">${csrf(req)}<button class="btn btn-ghost">Testar conexão</button></form>
          <form method="post" action="/organizador/recebimentos/pix/webhook">${csrf(req)}<button class="btn btn-ghost">Registrar webhook</button></form>
          <form method="post" action="/organizador/recebimentos/pix/teste">${csrf(req)}<button class="btn btn-ghost">Gerar cobrança de teste de R$ 0,01</button></form></div>` : ''}` : ''}</section>` : ''}
    ${model === 'platform' ? html`<section class="card" id="repasse"><h2>Dados para repasse</h2>
      <p>${payout ? html`${badge('Cadastrado', 'ok')} ${R.describePayout(payout)}${o.payout_account_at ? html` <small class="muted">(atualizado em ${fmtDateTime(o.payout_account_at)})</small>` : ''}` : badge('Não cadastrado: cadastre para receber os repasses', 'warn')}</p>
      ${isOwner ? html`<form method="post" action="/organizador/recebimentos/repasse" autocomplete="off" data-payout-form>${csrf(req)}
        ${field('kind', 'Receber o repasse por', { value: payout?.kind || 'pix', options: [['pix', 'Chave Pix'], ['bank', 'Transferência para conta bancária']], id: 'pa-kind' })}
        <fieldset class="subfields" data-kind="pix"><legend>Se for por chave Pix</legend>
          <div class="row">${field('pix_key_type', 'Tipo da chave Pix', { value: payout?.pix_key_type || 'cnpj', options: Object.entries(R.PIX_KEY_TYPES), id: 'pa-kt' })}${field('pix_key', 'Chave Pix', { id: 'pa-key', placeholder: pt ? `Deixe em branco para manter a chave atual (${R.describePayout(pt).split(' · ')[0].replace(/^Pix \([^)]*\): /, '')})` : '' })}</div></fieldset>
        <fieldset class="subfields" data-kind="bank"><legend>Se for por conta bancária</legend>
          <div class="row">${field('bank', 'Banco (código e nome)', { id: 'pa-bank', placeholder: bk ? `Deixe em branco para manter (${bk.bank})` : '077 — Banco Inter' })}${field('branch', 'Agência', { id: 'pa-branch', attrs: 'inputmode="numeric"', placeholder: bk ? 'Deixe em branco para manter' : '' })}${field('account_number', 'Conta com dígito', { id: 'pa-acc', attrs: 'inputmode="numeric"', placeholder: bk ? `Deixe em branco para manter (final ${String(bk.account_number).replace(/[^\dXx]/g, '').slice(-3)})` : '' })}${field('account_type', 'Tipo de conta', { value: payout?.account_type || 'corrente', options: Object.entries(R.ACCOUNT_TYPES), id: 'pa-type' })}</div></fieldset>
        <div class="row">${field('holder_name', 'Nome do titular', { required: true, id: 'pa-holder', value: payout?.holder_name || req.org.legal_name || '' })}${field('holder_doc', docNow ? `${docNow.length === 11 ? 'CPF' : 'CNPJ'} do titular` : 'CPF ou CNPJ do titular', docNow ? { id: 'pa-doc', value: docNow.length === 14 ? fmtCnpj(docNow) : fmtCpf(docNow), attrs: 'readonly inputmode="numeric"', hint: 'O repasse só vai para conta da própria organização (o documento do cadastro).' } : { required: !payout, id: 'pa-doc', attrs: 'inputmode="numeric"', placeholder: payout ? 'Deixe em branco para manter o atual' : '' })}</div>
        <button class="btn">Salvar dados de repasse</button></form>
        <p class="muted">Os dados ficam criptografados; aqui aparecem mascarados. Campos em branco mantêm o que já está salvo. Só a equipe financeira da plataforma vê os dados completos ao fazer o repasse (acesso registrado). A conta precisa ser do titular da organização; a cada alteração, o responsável recebe um e-mail.</p>` : ''}</section>` : ''}
    ${st ? html`<section class="card" id="extrato"><div class="section-head"><h2>Extrato</h2><a class="btn btn-ghost" href="/organizador/recebimentos/extrato">Ver extrato completo</a></div>${statementTotals(st.totals)}</section>` : ''}
    ${['simulator', 'mp_test'].includes(config.mp.mode) && o.mp_status === 'none' && isOwner ? html`<section class="card"><h2>Testes de ponta a ponta</h2><p>Neste ambiente as cobranças são de teste e nenhum valor real é movimentado.</p><form method="post" action="/organizador/recebimentos/teste">${csrf(req)}<button class="btn btn-ghost">Ativar recebimento em ambiente de testes</button></form></section>` : ''}` });
  });

  r.post('/recebimentos/modelo', owner, async (req, res) => {
    const o = await fresh(req); const s = await R.settings(); const m = String(req.body.modelo || '');
    if (!R.MODELS[m]) throw new UserError('Escolha onde o dinheiro das inscrições vai cair.');
    if (!s.models.includes(m)) throw new UserError('Esta forma de recebimento não está liberada pela plataforma.');
    if (!req.body.ciente) throw new UserError('Confirme que entendeu que a mudança vale só para vendas novas.');
    if (o.receiver_model === m) { res.flash('info', `A forma de recebimento já é "${R.MODELS[m]}".`); return back(res); }
    await db.run('UPDATE organizations SET receiver_model=?, receiver_changed_at=? WHERE id=?', m, nowIso(), o.id);
    await audit(req, 'org.receiver_model_changed', { orgId: o.id, entity: 'organization', entityId: o.id, detail: { from: o.receiver_model, to: m, fee_percent: R.feePercent(o, s) } });
    await sendMail(req.user.email, `Forma de recebimento: ${R.MODELS[m]}`, `A forma de recebimento de ${o.trade_name || o.legal_name} passou a ser "${R.MODELS[m]}", com comissão da plataforma de ${R.fmtPct(R.feePercent(o, s))}. A mudança vale para as vendas feitas a partir de agora; pedidos anteriores mantêm as condições da época.\n\n${config.baseUrl}/organizador/recebimentos`);
    res.flash('success', `Forma de recebimento salva: ${R.MODELS[m]}. Vale para as vendas novas.${m === 'organizer' ? ' Agora conecte o Mercado Pago ou configure o Pix do seu banco.' : ' Agora cadastre os dados para repasse.'}`);
    back(res, m === 'organizer' ? '#mercadopago' : '#repasse');
  });

  r.post('/recebimentos/repasse', owner, async (req, res) => {
    const o = await fresh(req); const cur = R.payoutAccount(o);
    const b = { ...req.body };
    // Campos em branco mantêm o que já estava salvo (a tela só mostra os dados mascarados)
    if (cur) for (const k of ['pix_key', 'bank', 'branch', 'account_number', 'holder_doc']) if (!String(b[k] || '').trim() && cur[k] && (k === 'holder_doc' || cur.kind === b.kind)) b[k] = cur[k];
    await R.savePayoutAccount(o, b, req);
    res.flash('success', 'Dados de repasse salvos (criptografados).');
    back(res, '#repasse');
  });

  // ---------- Mercado Pago (OAuth) ----------
  r.post('/recebimentos/mercadopago/conectar', owner, async (req, res) => {
    if (!mpOauth.ready()) throw new UserError('A plataforma ainda não concluiu a configuração da conexão com o Mercado Pago.');
    const state = await mpOauth.newState(req.user.id, req.org.id);
    await audit(req, 'org.mp_oauth_started', { orgId: req.org.id, entity: 'organization', entityId: req.org.id });
    res.redirect(303, mpOauth.authorizeUrl(state));
  });
  r.get('/recebimentos/mercadopago/retorno', owner, async (req, res) => {
    const state = String(req.query.state || ''); const code = String(req.query.code || '');
    if (!await mpOauth.takeState(state, req.user.id, req.org.id)) {
      await audit(req, 'org.mp_oauth_rejected', { orgId: req.org.id, entity: 'organization', entityId: req.org.id, detail: { reason: 'state' } });
      res.flash('error', 'Autorização inválida ou expirada. Clique de novo em "Conectar minha conta Mercado Pago".');
      return back(res, '#mercadopago');
    }
    if (!code || req.query.error) { res.flash('warn', 'A conexão foi cancelada no Mercado Pago.'); return back(res, '#mercadopago'); }
    try {
      const tok = await mpOauth.exchangeCode(code);
      await mpOauth.connect(await fresh(req), tok, req);
      res.flash('success', `Conta Mercado Pago conectada${tok.live_mode === false || tok.access_token.startsWith('TEST-') ? ' (ambiente de testes)' : ''}. As inscrições pagas passam a cair na sua conta.`);
    } catch (e) {
      await audit(req, 'org.mp_oauth_failed', { orgId: req.org.id, entity: 'organization', entityId: req.org.id, detail: { status: e.status || null } });
      res.flash('error', `Não foi possível conectar: ${String(e.message).slice(0, 200)}`);
    }
    back(res, '#mercadopago');
  });
  r.post('/recebimentos/mercadopago/desconectar', owner, async (req, res) => {
    await mpOauth.disconnect(req.org, req);
    res.flash('success', 'Conta Mercado Pago desconectada.');
    back(res, '#mercadopago');
  });

  // ---------- Pix no banco do organizador ----------
  const files = upload(1).fields([{ name: 'cert', maxCount: 1 }, { name: 'key', maxCount: 1 }, { name: 'pfx', maxCount: 1 }]);
  r.post('/recebimentos/pix', files, csrfAfterMultipart, owner, async (req, res) => {
    const fl = Object.fromEntries(Object.entries(req.files || {}).map(([k, v]) => [k, v[0]]));
    try { await R.saveOrgPix(await fresh(req), req.body, fl, req); }
    catch (e) { if (!(e instanceof UserError)) throw e; res.flash('error', e.message); return back(res, '#pix'); }
    const o = await fresh(req);
    res.flash('success', `Pix do seu banco salvo (criptografado).${R.orgPixMode(o) === 'unverified' ? ' Agora gere a cobrança de teste de R$ 0,01 para liberar o Pix aos atletas.' : ''}`);
    back(res, '#pix');
  });
  const needPix = async (req) => { const o = await fresh(req); const pb = R.orgPixConfig(o); if (!config.pixBankConfigured(pb)) throw new UserError('Preencha e salve banco, client id, certificado e chave Pix antes.'); return { o, pb }; };
  r.post('/recebimentos/pix/token', owner, async (req, res) => {
    const { o, pb } = await needPix(req); let ok = false; let error = null;
    try { await pixBank.token(pb, { force: true }); ok = true; res.flash('success', 'Conexão com o seu banco funcionando: token obtido com o certificado.'); }
    catch (e) { error = e.code || e.status || 'erro'; res.flash('error', `Falha no teste: ${pixBank.describeError(e)}`); }
    await audit(req, 'org.pix_bank_test', { orgId: o.id, entity: 'organization', entityId: o.id, detail: { step: 'token', ok, error } });
    back(res, '#pix');
  });
  r.post('/recebimentos/pix/webhook', owner, async (req, res) => {
    const { o, pb } = await needPix(req); let ok = false; let error = null;
    try { await pixBank.registerWebhook(pb, o.id); ok = true; res.flash('success', 'Webhook registrado no seu banco: os pagamentos Pix passam a ser avisados à plataforma.'); }
    catch (e) { error = e.code || e.status || 'erro'; res.flash('error', `Falha ao registrar o webhook: ${pixBank.describeError(e)}`); }
    await audit(req, 'org.pix_bank_test', { orgId: o.id, entity: 'organization', entityId: o.id, detail: { step: 'webhook', ok, error } });
    back(res, '#pix');
  });
  r.post('/recebimentos/pix/teste', owner, async (req, res) => {
    const { o, pb } = await needPix(req);
    try {
      const c = await pixBank.chargeFor({ isTest: true, amountCents: 1, expiresAt: new Date(Date.now() + 30 * 60000).toISOString(), description: 'Teste de integração (R$ 0,01)', userId: req.user.id, pb, orgId: o.id });
      await audit(req, 'org.pix_bank_test', { orgId: o.id, entity: 'organization', entityId: o.id, detail: { step: 'charge', txid: c.txid } });
      res.redirect(303, `/organizador/recebimentos/pix/teste/${c.txid}`);
    } catch (e) {
      await audit(req, 'org.pix_bank_test', { orgId: o.id, entity: 'organization', entityId: o.id, detail: { step: 'charge', ok: false, error: e.code || e.status || 'erro' } });
      res.flash('error', `Falha ao gerar a cobrança de teste: ${pixBank.describeError(e)}`); back(res, '#pix');
    }
  });
  const testCharge = async (req) => { const ch = await db.one('SELECT * FROM pix_charges WHERE txid=? AND is_test=1 AND org_id=?', String(req.params.txid), req.org.id); if (!ch) throw new NotFound(); return ch; };
  r.get('/recebimentos/pix/teste/:txid', owner, async (req, res) => {
    const ch = await testCharge(req); const o = await fresh(req);
    const v = o.pix_bank_verified ? JSON.parse(o.pix_bank_verified) : null;
    const done = !!(v && v.txid === ch.txid);
    const box = await require('../views/pixTestCharge').testChargeBox(req, ch, { done, doneText: done ? `Pagamento confirmado pelo seu banco em ${fmtDateTime(v.at)}. O Pix já aparece para os atletas.` : '',
      verifyAction: `/organizador/recebimentos/pix/teste/${ch.txid}/verificar`, newAction: '/organizador/recebimentos/pix/teste', backHref: '/organizador/recebimentos#pix', backLabel: 'Voltar a Recebimentos' });
    res.page({ title: 'Cobrança de teste Pix', body: html`${orgHeader(req, '/organizador/recebimentos')}${box}` });
  });
  r.post('/recebimentos/pix/teste/:txid/verificar', owner, async (req, res) => {
    const ch = await testCharge(req);
    try {
      const out = await pixBank.checkTestCharge(ch.txid);
      if (out.ok) res.flash('success', `Pagamento de teste confirmado pelo seu banco: o Pix já aparece para os atletas.${out.refunded ? ' O R$ 0,01 foi devolvido.' : ''}`);
      else res.flash('warn', out.reason === 'mismatch' ? 'O banco devolveu dados diferentes da cobrança criada (valor ou chave): não confirmado.' : 'O banco ainda não registrou o pagamento desta cobrança.');
      await audit(req, 'org.pix_bank_test', { orgId: req.org.id, entity: 'organization', entityId: req.org.id, detail: { step: 'verify', txid: ch.txid, ok: out.ok } });
    } catch (e) { res.flash('error', `Falha na consulta: ${pixBank.describeError(e)}`); }
    res.redirect(303, `/organizador/recebimentos/pix/teste/${encodeURIComponent(ch.txid)}`);
  });

  // ---------- Extrato ----------
  r.get('/recebimentos/extrato', perm('finance'), async (req, res) => {
    const p = R.period(req.query);
    const st = await R.statement({ orgId: req.org.id, from: p.from, to: p.to, eventIds: await visibleIds(req) });
    const showPayouts = allEvents(req.member);
    const pays = showPayouts ? await db.all('SELECT * FROM payouts WHERE org_id=? ORDER BY paid_on DESC, id DESC LIMIT 50', req.org.id) : [];
    const csvHref = `/organizador/recebimentos/extrato.csv${query(p)}`;
    res.page({ title: 'Extrato de recebimentos', wide: true, body: html`${orgHeader(req, '/organizador/recebimentos')}
    <section class="card"><div class="section-head"><h2>Extrato de recebimentos</h2><a class="btn btn-ghost" href="${csvHref}">Exportar CSV</a></div>
      ${periodForm('/organizador/recebimentos/extrato', p)}
      ${tip('Cada linha mostra a forma de recebimento e a comissão vigentes na venda. Taxa do meio de pagamento "não informada" = o provedor não informou; confira no extrato dele. Reembolsos reduzem a taxa de serviço e a comissão na mesma proporção. Vendas de teste ou demonstração aparecem marcadas e ficam fora dos totais.')}
      ${statementTotals(st.totals)}${statementTable(st, { csvHref })}</section>
    ${showPayouts ? html`<section class="card"><h2>Repasses recebidos</h2>${table(['Data do repasse', 'Pedidos', 'Vendas', 'Líquido repassado', 'Comprovante'], pays.map((x) => [x.paid_on.split('-').reverse().join('/'), String(x.orders_count), brl(x.gross_cents), html`<strong>${brl(x.net_cents)}</strong>`, x.receipt_key ? html`<a href="/organizador/recebimentos/repasses/${x.id}/comprovante" target="_blank" rel="noopener">Ver comprovante</a>` : '—']), { emptyMsg: 'Nenhum repasse registrado.' })}</section>`
      : html`<p class="muted">Os repasses somam vendas de todos os eventos da organização: só o responsável e quem tem acesso financeiro a todos os eventos os veem.</p>`}` });
  });
  r.get('/recebimentos/extrato.csv', perm('finance'), async (req, res) => {
    const p = R.period(req.query);
    const st = await R.statement({ orgId: req.org.id, from: p.from, to: p.to, eventIds: await visibleIds(req) });
    await audit(req, 'export.receiving_statement', { orgId: req.org.id, detail: { de: p.de, ate: p.ate, rows: st.rows.length } });
    const total = { code: 'TOTAL', event_name: '', holder: '', provider: '', platform_fee_percent: '', state: 'nothing', ...Object.fromEntries(Object.entries(st.totals)), paid_at: null, expected: null };
    const cols = R.CSV_COLUMNS.map((c) => ({ ...c, value: (x) => (x === total && ['Onde caiu o dinheiro', 'Situação', 'Repasse previsto', 'Comissão (%)', 'Meio'].includes(c.label) ? '' : c.value ? c.value(x) : x[c.key]) }));
    res.type('text/csv').attachment('extrato-recebimentos.csv').send(toCsv([...st.rows, total], cols));
  });
  r.get('/recebimentos/repasses/:id/comprovante', perm('finance'), async (req, res) => {
    if (!allEvents(req.member)) throw new UserError('Os comprovantes de repasse somam vendas de todos os eventos: peça ao responsável pela organização.', 403);
    const x = await db.one('SELECT * FROM payouts WHERE id=? AND org_id=?', Number(req.params.id), req.org.id);
    if (!x || !x.receipt_key) throw new NotFound('Comprovante não encontrado.');
    const p = privatePath(x.receipt_key);
    if (!fs.existsSync(p)) throw new NotFound('Arquivo indisponível.');
    await audit(req, 'payout.receipt_viewed', { orgId: req.org.id, entity: 'payout', entityId: x.id });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `inline; filename="comprovante-repasse-${x.id}${p.slice(p.lastIndexOf('.'))}"`);
    res.type(x.receipt_mime).send(fs.readFileSync(p));
  });
  return r;
};
