'use strict';
/**
 * Pagamentos via Mercado Pago (Checkout Pro + Webhooks).
 * Referências oficiais consultadas:
 *  - Criar preferência: POST https://api.mercadopago.com/checkout/preferences
 *  - Consultar pagamento: GET https://api.mercadopago.com/v1/payments/{id}
 *  - Reembolso: POST https://api.mercadopago.com/v1/payments/{id}/refunds (X-Idempotency-Key)
 *  - Webhooks: cabeçalhos x-signature (ts=...,v1=...) e x-request-id;
 *    manifesto "id:{data.id};request-id:{x-request-id};ts:{ts};" assinado com HMAC-SHA256 da chave secreta.
 * Nunca confiamos no corpo da notificação: o estado é sempre consultado no provedor e validado
 * (pedido, valor, moeda e beneficiário) antes de liberar a inscrição.
 *
 * Sem credenciais e fora de produção, o "simulador" (DEMONSTRAÇÃO) reproduz o mesmo fluxo:
 * cria um pagamento local, envia webhook assinado e o servidor consulta o estado como faria no MP.
 */
const crypto = require('node:crypto');
const db = require('../db');
const config = require('../config');
const { confirmOrder, cancelRegistration } = require('./orders');
const { audit, sendMail } = require('./core');
const { nowIso, code, UserError } = require('./util');

const SIM_SECRET = 'simulador-local-somente-desenvolvimento';

const STATUS_MAP = { approved: 'approved', authorized: 'pending', pending: 'pending', in_process: 'pending', in_mediation: 'pending', rejected: 'rejected', cancelled: 'cancelled', refunded: 'refunded', charged_back: 'refunded', expired: 'expired' };
const PAY_LABEL = { approved: 'Aprovado', pending: 'Pendente', rejected: 'Recusado', cancelled: 'Cancelado', refunded: 'Reembolsado', expired: 'Expirado' };

// Chamadas ao Mercado Pago (token da plataforma ou, com { token }, o da conta conectada do organizador)
const mpFetch = (path, opts) => require('./mpOauth').mpFetch(path, opts);
const toCents = (v) => Math.round(Number(v || 0) * 100);
/** Token e conta esperada: a da plataforma ou a do organizador conectado por OAuth. */
async function mpAccount(orgId) {
  if (!orgId) return { token: undefined, collector: config.mp.collectorId, account: 'platform' };
  const org = await db.one('SELECT * FROM organizations WHERE id=?', orgId);
  const c = org && await require('./mpOauth').credentials(org);
  if (!c) { const e = new Error('Conta Mercado Pago do organizador não está conectada'); e.status = 409; throw e; }
  return { token: c.accessToken, collector: c.userId, account: `org:${orgId}`, mode: c.mode };
}
const orgIdOf = (account) => (String(account || '').startsWith('org:') ? Number(String(account).slice(4)) : null);

const PP_API = () => (config.paypal.env === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com');
let ppToken = { value: null, exp: 0 };
async function ppAuth() {
  if (ppToken.value && Date.now() < ppToken.exp) return ppToken.value;
  const res = await fetch(PP_API() + '/v1/oauth2/token', { method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Basic ' + Buffer.from(`${config.paypal.clientId}:${config.paypal.clientSecret}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials' });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) { const e = new Error(`PayPal autenticação ${res.status}`); e.status = res.status; throw e; }
  ppToken = { value: j.access_token, exp: Date.now() + Math.max(60, (j.expires_in || 300) - 60) * 1000 };
  return ppToken.value;
}
async function ppFetch(path, { method = 'GET', body, idem } = {}) {
  const res = await fetch(PP_API() + path, { method, signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${await ppAuth()}`, 'Content-Type': 'application/json', ...(idem ? { 'PayPal-Request-Id': idem } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(`PayPal ${res.status}`); e.status = res.status; e.provider = j?.name; throw e; }
  return j;
}
const PICPAY_API = 'https://appws.picpay.com/ecommerce/public';
async function picFetch(path, { method = 'GET', body } = {}) {
  const res = await fetch(PICPAY_API + path, { method, signal: AbortSignal.timeout(15000),
    headers: { 'x-picpay-token': config.picpay.token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(`PicPay ${res.status}`); e.status = res.status; e.provider = j?.message; throw e; }
  return j;
}

const providers = {
  simulator: {
    name: 'simulator',
    async createCheckout(order, ev, meio = 'mercadopago') { return { ref: `sim-${meio}-${order.code}`, url: `/dev/pagamento-simulado/${order.code}?meio=${meio}` }; },
    async getPayment(id) {
      const p = await db.one('SELECT * FROM sim_payments WHERE id=?', id);
      if (!p) return null;
      return { id: p.id, status: p.status, amount_cents: p.amount_cents, currency: p.currency, external_reference: p.order_code, method: p.method, refunded_cents: p.refunded_cents, updated_at: p.updated_at, collector_ok: true, live: false };
    },
    async refund(id, cents) {
      const p = await db.one('SELECT * FROM sim_payments WHERE id=?', id);
      const refunded = Math.min(p.amount_cents, p.refunded_cents + cents);
      await db.run('UPDATE sim_payments SET refunded_cents=?, status=?, updated_at=? WHERE id=?', refunded, refunded >= p.amount_cents ? 'refunded' : p.status, nowIso(), id);
      return { id: 'sim-refund-' + code('R'), amount_cents: cents };
    },
  },
  mercadopago: {
    name: 'mercadopago',
    /**
     * ctx.account 'org_mp': preferência criada com o token do organizador (o dinheiro cai na conta dele);
     * ctx.retainCents > 0 vira marketplace_fee (a comissão fica retida para a plataforma).
     */
    async createCheckout(order, ev, meio, ctx = {}) {
      const own = ctx.account === 'org_mp';
      const acc = await mpAccount(own ? ctx.org.id : null);
      const fee = own ? Number(ctx.retainCents || 0) : 0;
      const pref = await mpFetch('/checkout/preferences', {
        method: 'POST', idem: `pref-${order.code}-${own ? `o${ctx.org.id}` : 'p'}-${fee}`, token: acc.token,
        body: {
          items: [{ id: order.code, title: `Inscrição — ${ev.name}`.slice(0, 250), quantity: 1, unit_price: order.total_cents / 100, currency_id: 'BRL' }],
          external_reference: order.code,
          notification_url: `${config.baseUrl}/webhooks/mercadopago${own ? `?org=${ctx.org.id}` : ''}`,
          back_urls: { success: `${config.baseUrl}/pedido/${order.code}`, pending: `${config.baseUrl}/pedido/${order.code}`, failure: `${config.baseUrl}/pedido/${order.code}` },
          auto_return: 'approved',
          expires: true, expiration_date_to: order.expires_at, date_of_expiration: order.expires_at,
          // Boleto excluído: compensação demorada é incompatível com a reserva temporária (item 21.10)
          payment_methods: { excluded_payment_types: [{ id: 'ticket' }, { id: 'atm' }] },
          statement_descriptor: 'INSCRICAO',
          ...(fee > 0 ? { marketplace_fee: fee / 100 } : {}),
        },
      });
      const test = own ? acc.mode === 'test' : config.mp.mode === 'mp_test';
      return { ref: pref.id, url: test ? (pref.sandbox_init_point || pref.init_point) : pref.init_point };
    },
    async getPayment(id, { orgId } = {}) {
      const acc = await mpAccount(orgId);
      const p = await mpFetch(`/v1/payments/${encodeURIComponent(id)}`, { token: acc.token });
      const fees = Array.isArray(p.fee_details) ? p.fee_details : [];
      const appFee = fees.filter((f) => f.type === 'application_fee').reduce((s, f) => s + toCents(f.amount), 0) || toCents(p.marketplace_fee);
      return {
        id: String(p.id), status: p.status, amount_cents: toCents(p.transaction_amount), currency: p.currency_id,
        external_reference: p.external_reference, method: p.payment_type_id, refunded_cents: toCents(p.transaction_amount_refunded),
        updated_at: p.date_last_updated, collector_ok: !acc.collector || String(p.collector_id) === String(acc.collector),
        account: acc.account,
        // Dinheiro real? O próprio pagamento informa (live_mode); sem o campo, vale o token usado
        live: typeof p.live_mode === 'boolean' ? p.live_mode : orgId ? acc.mode === 'live' : config.mp.mode === 'mp_live',
        // Taxa cobrada pelo Mercado Pago de quem recebe (a comissão retida fica à parte)
        fee_cents: fees.length ? fees.filter((f) => f.type !== 'application_fee' && f.fee_payer !== 'payer').reduce((s, f) => s + toCents(f.amount), 0) : null,
        marketplace_fee_cents: appFee || null,
      };
    },
    async refund(id, cents, idem, pay) {
      const acc = await mpAccount(orgIdOf(pay?.account));
      const r = await mpFetch(`/v1/payments/${encodeURIComponent(id)}/refunds`, { method: 'POST', idem, token: acc.token, body: { amount: cents / 100 } });
      return { id: String(r.id), amount_cents: cents };
    },
  },
  /**
   * PayPal — Orders v2 (https://developer.paypal.com/docs/api/orders/v2/):
   * cria a ordem (intent CAPTURE, BRL), o atleta aprova no PayPal, o retorno captura a ordem
   * e o estado é sempre lido em GET /v2/payments/captures/{id}. Webhooks verificados por
   * POST /v1/notifications/verify-webhook-signature.
   */
  paypal: {
    name: 'paypal',
    async createCheckout(order, ev) {
      const o = await ppFetch('/v2/checkout/orders', {
        method: 'POST', idem: `ppo-${order.code}`,
        body: {
          intent: 'CAPTURE',
          purchase_units: [{ reference_id: order.code, custom_id: order.code, invoice_id: order.code, description: `Inscrição — ${ev.name}`.slice(0, 127),
            amount: { currency_code: 'BRL', value: (order.total_cents / 100).toFixed(2) } }],
          payment_source: { paypal: { experience_context: { locale: 'pt-BR', shipping_preference: 'NO_SHIPPING', user_action: 'PAY_NOW',
            return_url: `${config.baseUrl}/pagamento/paypal/retorno`, cancel_url: `${config.baseUrl}/pedido/${order.code}` } } },
        },
      });
      const link = (o.links || []).find((l) => l.rel === 'payer-action' || l.rel === 'approve');
      if (!link) throw new Error('PayPal não retornou o link de pagamento');
      return { ref: o.id, url: link.href };
    },
    /** Captura a ordem aprovada e devolve o ID da captura. Idempotente: se já capturada, consulta. */
    async capture(ppOrderId) {
      let o;
      try { o = await ppFetch(`/v2/checkout/orders/${encodeURIComponent(ppOrderId)}/capture`, { method: 'POST', idem: `cap-${ppOrderId}`, body: {} }); }
      catch (e) { if (e.status !== 422) throw e; o = await ppFetch(`/v2/checkout/orders/${encodeURIComponent(ppOrderId)}`); }
      return o.purchase_units?.[0]?.payments?.captures?.[0]?.id || null;
    },
    async getPayment(id) {
      const c = await ppFetch(`/v2/payments/captures/${encodeURIComponent(id)}`);
      const amount = Math.round(Number(c.amount?.value) * 100);
      const st = { COMPLETED: 'approved', PENDING: 'pending', DECLINED: 'rejected', FAILED: 'rejected', REFUNDED: 'refunded', PARTIALLY_REFUNDED: 'approved' }[c.status] || 'pending';
      return { id: String(c.id), status: st, amount_cents: amount, currency: c.amount?.currency_code, external_reference: c.custom_id || c.invoice_id,
        method: 'paypal', refunded_cents: c.status === 'REFUNDED' ? amount : 0, updated_at: c.update_time,
        collector_ok: !config.paypal.merchantId || c.payee?.merchant_id === config.paypal.merchantId, live: config.paypal.env === 'live' };
    },
    async refund(id, cents, idem) {
      const r = await ppFetch(`/v2/payments/captures/${encodeURIComponent(id)}/refund`, { method: 'POST', idem, body: { amount: { value: (cents / 100).toFixed(2), currency_code: 'BRL' } } });
      return { id: String(r.id), amount_cents: cents };
    },
    async verifyWebhook(headers, body) {
      if (!config.paypal.webhookId) return false;
      const r = await ppFetch('/v1/notifications/verify-webhook-signature', { method: 'POST', body: {
        auth_algo: headers['paypal-auth-algo'], cert_url: headers['paypal-cert-url'], transmission_id: headers['paypal-transmission-id'],
        transmission_sig: headers['paypal-transmission-sig'], transmission_time: headers['paypal-transmission-time'], webhook_id: config.paypal.webhookId, webhook_event: body } });
      return r.verification_status === 'SUCCESS';
    },
  },
  /**
   * PicPay — API de e-commerce (https://ecommerce.picpay.com/doc/): POST /payments cria a cobrança,
   * o PicPay chama a URL de callback com x-seller-token e o estado é lido em GET /payments/{ref}/status.
   * Reembolso só total, por POST /payments/{ref}/cancellations.
   */
  picpay: {
    name: 'picpay',
    async createCheckout(order) {
      const u = await db.one('SELECT name, email, phone, cpf FROM users WHERE id=?', order.user_id);
      const g = await db.one('SELECT name, cpf FROM registrations WHERE order_id=? ORDER BY id LIMIT 1', order.id) || {};
      const name = String(u.name || g.name || '').trim().split(/\s+/);
      const cpf = String(u.cpf || g.cpf || '').replace(/\D/g, '');
      const r = await picFetch('/payments', { method: 'POST', body: {
        referenceId: order.code, callbackUrl: `${config.baseUrl}/webhooks/picpay`, returnUrl: `${config.baseUrl}/pedido/${order.code}`,
        value: order.total_cents / 100, expiresAt: order.expires_at,
        buyer: { firstName: name[0] || 'Atleta', lastName: name.slice(1).join(' ') || '-', document: cpf.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4'), email: u.email, phone: u.phone || '' } } });
      if (!r.paymentUrl) throw new Error('PicPay não retornou o link de pagamento');
      return { ref: order.code, url: r.paymentUrl };
    },
    async getPayment(ref) {
      const r = await picFetch(`/payments/${encodeURIComponent(ref)}/status`);
      const order = await db.one('SELECT total_cents FROM orders WHERE code=?', ref);
      const st = { created: 'pending', analysis: 'pending', paid: 'approved', completed: 'approved', expired: 'expired', refunded: 'refunded', chargeback: 'refunded' }[r.status] || 'pending';
      // A consulta de status do PicPay não devolve o valor: vale o valor enviado na criação (referenceId = código do pedido).
      return { id: String(r.referenceId || ref), status: st, amount_cents: order?.total_cents, currency: 'BRL', external_reference: r.referenceId || ref,
        method: 'picpay', refunded_cents: st === 'refunded' ? order?.total_cents : 0, updated_at: null, collector_ok: true, live: true }; // sem sandbox público
    },
    async refund(ref, cents, idem, pay) {
      if (pay && cents < pay.amount_cents - (pay.refunded_cents || 0)) throw new UserError('O PicPay só permite reembolso do valor total.');
      const st = await picFetch(`/payments/${encodeURIComponent(ref)}/status`);
      const r = await picFetch(`/payments/${encodeURIComponent(ref)}/cancellations`, { method: 'POST', body: st.authorizationId ? { authorizationId: st.authorizationId } : {} });
      return { id: String(r.cancellationId || `picpay-${ref}`), amount_cents: cents };
    },
    verifyWebhook(headers) {
      const got = String(headers['x-seller-token'] || ''); const exp = config.picpay.sellerToken;
      if (!exp || !got) return false;
      const a = Buffer.from(got), b = Buffer.from(exp);
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    },
  },
  /**
   * Pix direto no banco (API Pix padrão BACEN) — src/lib/pixBank.js. A cobrança fica na página
   * /pedido/{código}/pix (QR + copia e cola); a confirmação vem do webhook ou da consulta periódica,
   * sempre lendo GET /cob/{txid} no banco.
   */
  pix_bank: {
    name: 'pix_bank',
    /** ctx.account 'org_pix': cobrança no banco do próprio organizador (configuração dele). */
    async createCheckout(order, ev, meio, ctx = {}) {
      const pixBank = require('./pixBank');
      const own = ctx.account === 'org_pix';
      const pb = own ? require('./receiving').orgPixConfig(ctx.org) : config.pixBank;
      const orgId = own ? ctx.org.id : null;
      const live = await db.one("SELECT txid FROM pix_charges WHERE order_id=? AND status='active' AND amount_cents=? AND bank=? AND env=? AND pix_key=? AND COALESCE(org_id,0)=? ORDER BY id DESC LIMIT 1",
        order.id, order.total_cents, pb.bank, pb.env, pb.pixKey, orgId || 0);
      // A cobrança no banco vence junto com a reserva (o banco exige no mínimo 60 s): sem tempo, não cria
      // uma cobrança que continuaria pagável depois de a vaga ser liberada.
      if (!live && new Date(order.expires_at).getTime() - Date.now() < 60000) throw new UserError('Sua reserva vence em menos de 1 minuto e não há tempo para gerar o Pix com segurança. Aguarde a reserva expirar e faça a inscrição de novo.');
      const txid = live ? live.txid : (await pixBank.chargeFor({ orderId: order.id, amountCents: order.total_cents, expiresAt: order.expires_at, description: `Inscrição ${order.code} — ${ev.name}`, userId: order.user_id, pb, orgId })).txid;
      return { ref: txid, url: `/pedido/${order.code}/pix` };
    },
    async getPayment(txid) { return await require('./pixBank').paymentFromBank(txid); },
    async refund(txid, cents, idem) { return await require('./pixBank').refund(txid, cents, idem); },
  },
};
function provider() {
  if (config.mp.mode === 'simulator') return providers.simulator;
  if (['mp_test', 'mp_live'].includes(config.mp.mode)) return providers.mercadopago;
  return null;
}
const MODE_LABEL = {
  simulator: 'Simulador local (DEMONSTRAÇÃO — nenhum valor real é cobrado)',
  mp_test: 'Mercado Pago — ambiente de testes',
  mp_live: 'Mercado Pago — produção',
  blocked_undecided: 'Bloqueado: modelo de recebimento (plataforma × organizador) ainda não decidido',
  disabled: 'Desativado: credenciais do Mercado Pago não configuradas',
};
// Nota: "Quem recebe o dinheiro" agora é escolhido por organização (src/lib/receiving.js).

/** Meios de pagamento oferecidos ao atleta. */
const METHODS = {
  mercadopago: { label: 'Mercado Pago', detail: 'Pix, cartão de crédito ou débito, saldo e linha de crédito Mercado Pago' },
  paypal: { label: 'PayPal', detail: 'Conta PayPal ou cartão pelo PayPal' },
  picpay: { label: 'PicPay', detail: 'Carteira PicPay: saldo ou cartão cadastrado no app' },
  pix_bank: { label: 'Pix', detail: 'QR Code ou Pix copia e cola, no app do seu banco — confirmação automática' },
};
/** Seção de config de cada meio (o meio "pix_bank" usa config.pixBank). */
const METHOD_CONFIG = { paypal: 'paypal', picpay: 'picpay', pix_bank: 'pixBank' };
const METHOD_LABEL = { pix: 'Pix', credit_card: 'Cartão de crédito', debit_card: 'Cartão de débito', account_money: 'Saldo Mercado Pago', digital_currency: 'Linha de crédito Mercado Pago', paypal: 'PayPal', picpay: 'PicPay' };
function methodMode(key) {
  if (key === 'mercadopago') return { simulator: 'simulator', mp_test: 'test', mp_live: 'live' }[config.mp.mode] || config.mp.mode;
  return config[METHOD_CONFIG[key]]?.mode || 'disabled';
}
/** Meios disponíveis agora, com o modo de cada um (simulator | test | live). */
function availableMethods() {
  return config.paymentMethods.filter((k) => METHODS[k]).map((k) => ({ key: k, ...METHODS[k], mode: methodMode(k) }))
    .filter((m) => ['simulator', 'test', 'live'].includes(m.mode));
}
const anySimulator = () => availableMethods().some((m) => m.mode === 'simulator');

/**
 * Cria (ou reaproveita) a cobrança do pedido no meio escolhido. Os meios e a conta de destino vêm da
 * organização do evento (src/lib/receiving.js): conta da plataforma ou conta do próprio organizador.
 */
async function startCheckout(order, meio) {
  const receiving = require('./receiving');
  const ev = await db.one('SELECT * FROM events WHERE id=?', order.event_id);
  const org = await db.one('SELECT * FROM organizations WHERE id=?', ev.org_id);
  const opt = await receiving.checkoutOptions(org, order);
  const m = opt.methods.find((x) => x.key === meio) || (!meio ? opt.methods[0] : null);
  if (!m) throw new UserError(opt.methods.length ? 'Meio de pagamento indisponível neste ambiente.' : receiving.ATHLETE_BLOCKED, 503);
  const prov = m.mode === 'simulator' ? providers.simulator : providers[m.key];
  const sameMethod = order.provider === prov.name && order.receiver_account === m.account && (prov.name !== 'simulator' || String(order.provider_ref || '').startsWith(`sim-${m.key}-`));
  const terms = await receiving.applyCheckout(order, opt, m); // conta de destino e comissão desta venda
  // reaproveita o checkout já criado (o Pix confere se a cobrança ainda vale; senão cria outra)
  if (order.checkout_url && sameMethod && prov.name !== 'pix_bank') return order.checkout_url;
  // Troca de meio: se o atleta pagar pelos dois, o segundo aprovado vira exceção para reembolso (processPayment).
  const retain = m.account === 'org_mp' ? await receiving.retainCents(terms, org) : 0;
  const r = await prov.createCheckout(terms, ev, m.key, { org, account: m.account, retainCents: retain });
  await db.run('UPDATE orders SET provider=?, provider_ref=?, checkout_url=?, updated_at=? WHERE id=?', prov.name, r.ref, r.url, nowIso(), order.id);
  await audit(null, 'payment.checkout', { entity: 'order', entityId: order.id, orgId: org.id, detail: { method: m.key, mode: m.mode, account: m.account, retain_cents: retain } });
  return r.url;
}

function verifySignature({ secret, xSignature, xRequestId, dataId }) {
  if (!secret || !xSignature) return false;
  const parts = Object.fromEntries(String(xSignature).split(',').map((kv) => kv.trim().split('=')));
  if (!parts.ts || !parts.v1) return false;
  const id = /^[a-z0-9]+$/i.test(dataId || '') ? String(dataId).toLowerCase() : dataId;
  let manifest = '';
  if (id) manifest += `id:${id};`;
  if (xRequestId) manifest += `request-id:${xRequestId};`;
  manifest += `ts:${parts.ts};`;
  const calc = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  const a = Buffer.from(calc), b = Buffer.from(String(parts.v1));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function signForSim(dataId, requestId) {
  const ts = String(Date.now());
  const v1 = crypto.createHmac('sha256', SIM_SECRET).update(`id:${String(dataId).toLowerCase()};request-id:${requestId};ts:${ts};`).digest('hex');
  return `ts=${ts},v1=${v1}`;
}

/**
 * Processa notificação de pagamento consultando o provedor. Idempotente e tolerante a ordem.
 * orgId: notificação de uma conta Mercado Pago conectada de organizador (consulta com o token dele).
 */
async function processPayment(provName, paymentId, { orgId = null } = {}) {
  const prov = providers[provName];
  const p = await prov.getPayment(paymentId, { orgId });
  if (!p) return { ok: false, reason: 'payment_not_found' };
  const order = await db.one('SELECT * FROM orders WHERE code=?', p.external_reference || '');
  if (!order) return { ok: false, reason: 'order_not_found' };
  const status = STATUS_MAP[p.status] || 'pending';
  // Pix no banco: cobrança ainda não paga (ou removida) não é um pagamento — nada a registrar nem avisar.
  if (provName === 'pix_bank' && ['pending', 'cancelled'].includes(status)) return { ok: true, status };
  const account = p.account || 'platform';

  return await db.tx(async () => {
    const prev = await db.one('SELECT * FROM payments WHERE provider=? AND provider_payment_id=?', provName, p.id);
    // Fora de ordem: ignora estado mais antigo do que o já registrado
    if (prev && prev.provider_updated_at && p.updated_at && p.updated_at < prev.provider_updated_at) return { ok: true, ignored: 'stale' };
    // live: 1 = dinheiro real; 0 = teste/demonstração (fica fora dos repasses e dos totais do extrato)
    const live = p.live == null ? null : p.live ? 1 : 0;
    // Valor devolvido só aumenta: alguns provedores não informam devolução parcial (PayPal/PicPay)
    // e a plataforma já anotou as que fez.
    if (prev) await db.run('UPDATE payments SET status=?, method=?, amount_cents=?, currency=?, refunded_cents=GREATEST(refunded_cents, ?), provider_updated_at=?, fee_cents=COALESCE(?, fee_cents), marketplace_fee_cents=COALESCE(?, marketplace_fee_cents), live=COALESCE(?, live), updated_at=? WHERE id=?', status, p.method, p.amount_cents, p.currency, p.refunded_cents || 0, p.updated_at, p.fee_cents ?? null, p.marketplace_fee_cents ?? null, live, nowIso(), prev.id);
    else await db.run('INSERT INTO payments(order_id,provider,provider_payment_id,status,method,amount_cents,currency,refunded_cents,provider_updated_at,account,fee_cents,marketplace_fee_cents,live) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', order.id, provName, p.id, status, p.method, p.amount_cents, p.currency, p.refunded_cents || 0, p.updated_at, account, p.fee_cents ?? null, p.marketplace_fee_cents ?? null, live);

    if (status === 'approved') {
      const mismatch = [];
      if (p.amount_cents !== order.total_cents) mismatch.push(`valor ${p.amount_cents} ≠ ${order.total_cents}`);
      if (p.currency !== 'BRL') mismatch.push(`moeda ${p.currency}`);
      if (!p.collector_ok) mismatch.push('beneficiário divergente');
      // O dinheiro precisa ter caído na conta escolhida para o pedido (plataforma × conta do organizador)
      const expected = await require('./receiving').expectedAccount(order);
      if (account !== expected) mismatch.push(`conta recebedora divergente (${account} ≠ ${expected})`);
      const otherApproved = await db.one("SELECT 1 FROM payments WHERE order_id=? AND status='approved' AND provider_payment_id<>?", order.id, p.id);
      if (otherApproved && ['paid', 'free'].includes(order.status)) mismatch.push('pagamento duplicado para pedido já pago');
      if (mismatch.length) {
        const note = 'Pagamento aprovado com divergência: ' + mismatch.join('; ');
        if (!['paid', 'free'].includes(order.status)) await db.run("UPDATE orders SET status='exception', exception_note=? WHERE id=?", note, order.id);
        await db.run('INSERT INTO payment_exceptions(order_id,reason) VALUES(?,?)', order.id, note);
        await audit(null, 'payment.mismatch', { entity: 'order', entityId: order.id, detail: { mismatch } });
        return { ok: false, reason: 'mismatch' };
      }
      return await confirmOrder(order.id);
    }
    if (status === 'refunded' && ['paid', 'partially_refunded'].includes(order.status)) {
      const full = (p.refunded_cents || p.amount_cents) >= order.total_cents;
      if (full) {
        await db.run("UPDATE orders SET status='refunded', updated_at=? WHERE id=?", nowIso(), order.id);
        for (const g of await db.all("SELECT id FROM registrations WHERE order_id=? AND status='confirmed'", order.id)) await cancelRegistration(g.id, 'refunded');
      }
      return { ok: true, refunded: true };
    }
    if (status === 'pending' && order.status === 'pending') {
      const u = await db.one('SELECT email FROM users WHERE id=?', order.user_id);
      if (!prev) await sendMail(u.email, `Pagamento pendente — pedido ${order.code}`, 'Recebemos seu pagamento e ele está em análise. A inscrição será confirmada assim que o pagamento for aprovado.', 'payments');
    }
    return { ok: true, status };
  });
}

/** Reembolso (total ou parcial) solicitado por quem tem permissão. */
async function refund(order, cents, req) {
  const pay = await db.one("SELECT * FROM payments WHERE order_id=? AND status='approved' ORDER BY id DESC LIMIT 1", order.id);
  if (!pay) {
    if (order.status === 'free') return { ok: true, free: true };
    throw new UserError('Não há pagamento aprovado para reembolsar.');
  }
  const prov = providers[pay.provider];
  // Devoluções Pix ainda em processamento no banco também contam (evita pedir duas vezes o mesmo valor)
  const pending = Number((await db.one("SELECT COALESCE(SUM(amount_cents),0) n FROM pix_refunds WHERE payment_id=? AND status='processing'", pay.id)).n);
  const amount = Math.min(cents, (pay.amount_cents || 0) - (pay.refunded_cents || 0) - pending);
  if (amount <= 0) throw new UserError(pending ? 'Já há uma devolução Pix em processamento no banco para este valor.' : 'Valor já reembolsado.');
  let r;
  try { r = await prov.refund(pay.provider_payment_id, amount, `refund-${order.code}-${pay.refunded_cents + pending + amount}`, pay); }
  catch (e) { if (e instanceof require('./pixBank').BankError) throw new UserError(`Reembolso não feito: ${e.message}`); throw e; }
  // Pix: toda devolução fica registrada; EM_PROCESSAMENTO só conta como reembolsada quando o banco
  // confirmar (consulta periódica). Se o banco não realizar, abre exceção de pagamento e avisa o organizador.
  if (pay.provider === 'pix_bank') await db.run('INSERT INTO pix_refunds(order_id,payment_id,txid,e2eid,refund_id,amount_cents,status,created_by) VALUES(?,?,?,?,?,?,?,?)', order.id, pay.id, pay.provider_payment_id, r.e2eid, r.refundId, amount, r.pending ? 'processing' : 'done', req?.user?.id || null);
  if (r.pending) {
    await audit(req, 'payment.refund_pending', { entity: 'order', entityId: order.id, orgId: req?.org?.id, detail: { amount, refund_id: r.refundId } });
    return { ok: true, amount, pending: true };
  }
  await applyRefund(pay.id, order.id, amount);
  await audit(req, 'payment.refund', { entity: 'order', entityId: order.id, orgId: req?.org?.id, detail: { amount, refund_id: r.id } });
  return { ok: true, amount };
}
/** Registra o valor devolvido no pagamento e a situação do pedido (reembolsado total ou parcial). */
async function applyRefund(paymentId, orderId, amount) {
  await db.run('UPDATE payments SET refunded_cents=LEAST(amount_cents, refunded_cents+?), status=CASE WHEN refunded_cents+?>=amount_cents THEN ? ELSE status END, updated_at=? WHERE id=?', amount, amount, 'refunded', nowIso(), paymentId);
  await syncRefundStatus(paymentId, orderId, { always: true });
}
async function syncRefundStatus(paymentId, orderId, { always = false } = {}) {
  const after = await db.one('SELECT * FROM payments WHERE id=?', paymentId);
  const order = await db.one('SELECT total_cents, status FROM orders WHERE id=?', orderId);
  if (!always && !(after.refunded_cents > 0 && ['paid', 'partially_refunded'].includes(order.status))) return;
  await db.run('UPDATE orders SET status=?, updated_at=? WHERE id=?', after.refunded_cents >= order.total_cents ? 'refunded' : 'partially_refunded', nowIso(), orderId);
}
/**
 * Devolução Pix confirmada depois: o total devolvido é o maior entre o que o banco lista na cobrança,
 * o que a plataforma registrou como devolvido e o já anotado (nunca conta a mesma devolução duas vezes).
 */
async function settlePixRefund(row) {
  let bank = 0;
  try { bank = (await require('./pixBank').paymentFromBank(row.txid))?.refunded_cents || 0; } catch { /* vale o registro da plataforma */ }
  const ours = Number((await db.one("SELECT COALESCE(SUM(amount_cents),0) n FROM pix_refunds WHERE payment_id=? AND status='done'", row.payment_id)).n);
  const pay = await db.one('SELECT * FROM payments WHERE id=?', row.payment_id);
  const total = Math.min(Number(pay.amount_cents), Math.max(Number(pay.refunded_cents || 0), Number(bank), ours));
  await db.run('UPDATE payments SET refunded_cents=?, status=CASE WHEN ?>=amount_cents THEN ? ELSE status END, updated_at=? WHERE id=?', total, total, 'refunded', nowIso(), pay.id);
  await syncRefundStatus(pay.id, row.order_id);
}
/** Confere no banco as devoluções Pix em processamento (no máximo uma consulta por minuto cada). */
async function pollPixRefunds({ limit = 20 } = {}) {
  const pixBank = require('./pixBank');
  const rows = await db.all("SELECT * FROM pix_refunds WHERE status='processing' AND (last_checked_at IS NULL OR last_checked_at<?) ORDER BY id LIMIT ?", new Date(Date.now() - 60000).toISOString(), limit);
  let done = 0;
  for (const row of rows) {
    const claim = await db.run("UPDATE pix_refunds SET last_checked_at=? WHERE id=? AND status='processing' AND COALESCE(last_checked_at,'')=?", nowIso(), row.id, row.last_checked_at || '');
    if (!claim.changes) continue;
    let st;
    try { st = await pixBank.refundStatus(row); } catch (e) { if (e.code !== 'config_changed') console.error('[pix banco] devolução', row.refund_id, e.message); continue; }
    if (st.status === 'DEVOLVIDO') {
      const up = await db.run("UPDATE pix_refunds SET status='done', updated_at=? WHERE id=? AND status='processing'", nowIso(), row.id);
      if (!up.changes) continue;
      await settlePixRefund(row);
      await audit(null, 'payment.refund', { entity: 'order', entityId: row.order_id, detail: { amount: Number(row.amount_cents), refund_id: row.refund_id, confirmed_later: true } });
      done++;
    } else if (st.status === 'NAO_REALIZADO') {
      const note = `Devolução Pix de ${require('./util').brl(row.amount_cents)} não realizada pelo banco${st.reason ? ` (${st.reason})` : ''}. Nada foi devolvido ao atleta: faça a devolução pelo app do banco ou tente o reembolso de novo.`;
      await db.tx(async () => {
        const up = await db.run("UPDATE pix_refunds SET status='failed', reason=?, updated_at=? WHERE id=? AND status='processing'", st.reason, nowIso(), row.id);
        if (up.changes) await db.run('INSERT INTO payment_exceptions(order_id,reason) VALUES(?,?)', row.order_id, note);
      });
      await audit(null, 'payment.refund_failed', { entity: 'order', entityId: row.order_id, detail: { amount: Number(row.amount_cents), refund_id: row.refund_id, reason: st.reason } });
      const owner = await db.one("SELECT u.email, o.code FROM orders o JOIN events e ON e.id=o.event_id JOIN org_members m ON m.org_id=e.org_id AND m.role='owner' JOIN users u ON u.id=m.user_id WHERE o.id=?", row.order_id);
      if (owner) await sendMail(owner.email, `Devolução Pix não realizada — pedido ${owner.code}`, `${note}\n\nVeja em Solicitações › Exceções de pagamento do evento.`);
      done++;
    }
  }
  return { done };
}

/** Conciliação: compara pedidos com transações registradas. */
async function reconciliation(eventIds) {
  if (!eventIds.length) return [];
  const ph = eventIds.map(() => '?').join(',');
  return await db.all(`SELECT o.code, o.status order_status, o.total_cents, p.provider, p.provider_payment_id, p.status pay_status, p.amount_cents, p.refunded_cents, p.method,
      CASE WHEN o.status IN ('paid','partially_refunded') AND (p.status IS NULL OR p.status<>'approved') AND p.refunded_cents=0 THEN 'Pedido pago sem pagamento aprovado'
           WHEN p.status='approved' AND o.status NOT IN ('paid','partially_refunded') THEN 'Pagamento aprovado sem pedido confirmado'
           WHEN p.status='approved' AND p.amount_cents<>o.total_cents THEN 'Valor divergente'
           ELSE 'OK' END AS check_result
    FROM orders o LEFT JOIN payments p ON p.order_id=o.id WHERE o.event_id IN (${ph}) AND o.total_cents>0 AND o.status NOT IN ('expired') ORDER BY o.created_at DESC`, ...eventIds);
}

/** Meios marcados em "Meios oferecidos ao atleta" que não estão em condição de cobrar (aviso na administração). */
function unavailableSelected() {
  return config.paymentMethods.filter((k) => METHODS[k]).map((k) => ({ key: k, label: METHODS[k].label, mode: methodMode(k) }))
    .filter((m) => !['simulator', 'test', 'live'].includes(m.mode));
}

/**
 * Consulta no banco as cobranças Pix em aberto, da plataforma e dos organizadores (reforço caso o
 * webhook não chegue). Continua por 30 min depois do vencimento, também com o pedido já expirado:
 * um Pix pago no último segundo é confirmado (ou vira exceção, se a vaga já foi liberada).
 * Cobranças criadas com outra configuração do banco (banco/ambiente/chave trocados) não são consultadas.
 */
async function pollPixCharges({ limit = 50, minAgeSec = 20, lateAgeSec = 120 } = {}) {
  const pixBank = require('./pixBank');
  const pb = config.pixBank;
  const platformOn = ['test', 'live', 'unverified'].includes(pb.mode);
  const now = Date.now(); const iso = (ms) => new Date(ms).toISOString();
  const rows = await db.all(`SELECT c.* FROM pix_charges c LEFT JOIN orders o ON o.id=c.order_id
    WHERE c.status IN ('active','expired') AND c.expires_at>?
      AND (c.last_checked_at IS NULL OR c.last_checked_at<(CASE WHEN c.expires_at>? THEN ? ELSE ? END))
      AND (c.is_test=1 OR o.status IN ('pending','expired'))
      AND (c.org_id IS NOT NULL OR (?=1 AND c.bank=? AND c.env=? AND c.pix_key=?))
    ORDER BY c.id LIMIT ?`, iso(now - pixBank.LATE_MS), iso(now), iso(now - minAgeSec * 1000), iso(now - lateAgeSec * 1000), platformOn ? 1 : 0, pb.bank || '', pb.env || '', pb.pixKey || '', limit);
  let checked = 0;
  for (const r of rows) {
    // outra instância (ou o webhook) pode ter acabado de consultar
    if (!await pixBank.claimCheck(r, (new Date(r.expires_at).getTime() > now ? minAgeSec : lateAgeSec) * 1000)) continue;
    try { if (r.is_test) await pixBank.checkTestCharge(r.txid); else await processPayment('pix_bank', r.txid); checked++; }
    catch (e) { if (e.code !== 'config_changed') console.error('[pix banco] consulta', r.txid, e.message); }
  }
  try { await pollPixRefunds(); } catch (e) { console.error('[pix banco] devoluções', e.message); }
  return { checked };
}

module.exports = { providers, provider, METHODS, unavailableSelected, pollPixCharges, pollPixRefunds, METHOD_LABEL, availableMethods, methodMode, anySimulator, MODE_LABEL, PAY_LABEL, startCheckout, verifySignature, signForSim, processPayment, refund, reconciliation, SIM_SECRET };
