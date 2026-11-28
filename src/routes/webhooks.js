'use strict';
const express = require('express');
const db = require('../db');
const config = require('../config');
const payments = require('../lib/payments');

const r = express.Router();
r.use(express.json({ limit: '256kb' }));

/**
 * Processa notificação: valida assinatura, deduplica, consulta o provedor e aplica o estado.
 * Registros de diagnóstico guardam apenas identificadores — nenhum dado pessoal ou de cartão.
 */
async function handleNotification({ provider, secret, headers, query, body }) {
  const dataId = String(query['data.id'] || body?.data?.id || query.id || '');
  const topic = String(query.type || body?.type || query.topic || '');
  const requestId = String(headers['x-request-id'] || '');
  // Conta conectada de organizador (Mercado Pago marketplace): o pagamento é lido com o token dele.
  // O parâmetro só escolhe o token: o pedido, o valor e a conta recebedora são conferidos depois.
  const orgId = provider === 'mercadopago' && /^\d{1,12}$/.test(String(query.org || '')) ? Number(query.org) : null;
  const ok = payments.verifySignature({ secret, xSignature: headers['x-signature'], xRequestId: requestId, dataId });
  const dedupe = `${provider}${orgId ? `@${orgId}` : ''}:${requestId || 'sem-id'}:${dataId}:${body?.action || topic}`;
  if (!ok) {
    await db.run('INSERT INTO webhook_events(provider,dedupe_key,topic,resource_id,signature_ok,result) VALUES(?,?,?,?,0,?) ON CONFLICT DO NOTHING', provider, `${dedupe}:invalid:${Date.now()}`, topic, dataId, 'assinatura inválida');
    return { status: 401, result: 'invalid_signature' };
  }
  if (topic !== 'payment' || !dataId) return { status: 200, result: 'ignored_topic' };
  const ins = await db.run('INSERT INTO webhook_events(provider,dedupe_key,topic,resource_id,signature_ok) VALUES(?,?,?,?,1) ON CONFLICT DO NOTHING', provider, dedupe, topic, dataId);
  if (!ins.changes) return { status: 200, result: 'duplicate' };
  try {
    const out = await payments.processPayment(provider, dataId, { orgId });
    await db.run('UPDATE webhook_events SET result=? WHERE dedupe_key=?', JSON.stringify(out).slice(0, 300), dedupe);
    return { status: 200, result: out };
  } catch (e) {
    // remove a deduplicação para permitir nova tentativa do provedor
    await db.run('DELETE FROM webhook_events WHERE dedupe_key=?', dedupe);
    console.error('[webhook] falha ao processar', provider, dataId, e.message);
    return { status: 500, result: 'error' };
  }
}

r.post('/mercadopago', async (req, res) => {
  const ownAccount = req.query.org && require('../lib/mpOauth').ready();
  if (!['mp_test', 'mp_live'].includes(config.mp.mode) && !ownAccount) return res.status(404).end();
  const out = await handleNotification({ provider: 'mercadopago', secret: config.mp.webhookSecret, headers: req.headers, query: req.query, body: req.body });
  res.status(out.status).json({ ok: out.status === 200 });
});
/** Registra o evento (deduplicado) e aplica o estado consultado no provedor. */
async function applyVerified(provider, dedupe, topic, resourceId, fn) {
  const ins = await db.run('INSERT INTO webhook_events(provider,dedupe_key,topic,resource_id,signature_ok) VALUES(?,?,?,?,1) ON CONFLICT DO NOTHING', provider, dedupe, topic, resourceId);
  if (!ins.changes) return { status: 200, result: 'duplicate' };
  try {
    const out = await fn();
    await db.run('UPDATE webhook_events SET result=? WHERE dedupe_key=?', JSON.stringify(out ?? null).slice(0, 300), dedupe);
    return { status: 200, result: out };
  } catch (e) {
    await db.run('DELETE FROM webhook_events WHERE dedupe_key=?', dedupe);
    console.error('[webhook] falha ao processar', provider, resourceId, e.message);
    return { status: 500, result: 'error' };
  }
}
const rejectSignature = async (provider, topic, id) => { await db.run('INSERT INTO webhook_events(provider,dedupe_key,topic,resource_id,signature_ok,result) VALUES(?,?,?,?,0,?) ON CONFLICT DO NOTHING', provider, `${provider}:invalid:${Date.now()}:${Math.random()}`, topic, id, 'assinatura inválida'); return { status: 401, result: 'invalid_signature' }; };

async function handlePaypal(headers, body) {
  const type = String(body?.event_type || '');
  const res = body?.resource || {};
  let ok = false;
  try { ok = await payments.providers.paypal.verifyWebhook(headers, body); } catch { ok = false; }
  if (!ok) return await rejectSignature('paypal', type, String(res.id || ''));
  if (!body.id) return { status: 200, result: 'ignored' };
  let captureId = null;
  if (type === 'CHECKOUT.ORDER.APPROVED') captureId = async () => await payments.providers.paypal.capture(res.id); // atleta fechou a janela antes do retorno
  else if (type === 'PAYMENT.CAPTURE.REFUNDED' || type === 'PAYMENT.CAPTURE.REVERSED') {
    const up = (res.links || []).find((l) => l.rel === 'up')?.href || '';
    captureId = up.split('/').pop() || res.id;
  } else if (type.startsWith('PAYMENT.CAPTURE.')) captureId = res.id;
  if (!captureId) return { status: 200, result: 'ignored_topic' };
  return await applyVerified('paypal', `paypal:${body.id}`, type, String(res.id || ''), async () => {
    const id = typeof captureId === 'function' ? await captureId() : captureId;
    return id ? await payments.processPayment('paypal', id) : { ok: false, reason: 'no_capture' };
  });
}
async function handlePicpay(headers, body) {
  const ref = String(body?.referenceId || '');
  if (!await payments.providers.picpay.verifyWebhook(headers)) return await rejectSignature('picpay', 'callback', ref);
  if (!ref) return { status: 200, result: 'ignored' };
  // O PicPay repete o mesmo corpo a cada mudança de estado; o processamento é idempotente.
  return await applyVerified('picpay', `picpay:${ref}:${body.authorizationId || '-'}:${Date.now()}`, 'callback', ref, async () => await payments.processPayment('picpay', ref));
}
r.post('/paypal', async (req, res) => {
  if (!['test', 'live'].includes(config.paypal.mode)) return res.status(404).end();
  const out = await handlePaypal(req.headers, req.body);
  res.status(out.status).json({ ok: out.status === 200 });
});
r.post('/picpay', async (req, res) => {
  if (!['test', 'live'].includes(config.picpay.mode)) return res.status(404).end();
  const out = await handlePicpay(req.headers, req.body);
  res.status(out.status).json({ ok: out.status === 200 });
});
/**
 * Pix direto no banco (padrão BACEN): o banco envia { pix: [{ endToEndId, txid, valor, horario }] }
 * em {webhookUrl}/pix. O corpo só diz QUAL cobrança consultar: a confirmação vem de GET /cob/{txid}
 * no banco, com txid ↔ pedido, chave e valor conferidos (processPayment). txid desconhecido é ignorado.
 *
 * O endereço não tem autenticação e o txid não é secreto (aparece para o atleta e para o organizador):
 * para ninguém usar o webhook para gastar a cota da API do banco, cada cobrança é consultada no máximo
 * uma vez a cada poucos segundos (o mesmo relógio da página do atleta e da consulta periódica),
 * cobrança encerrada não é mais consultada (paga: no máximo 1 vez por hora, para acompanhar devoluções)
 * e cada chamada processa poucos itens. Não há deduplicação pelo endToEndId (que vem do corpo).
 */
const PIX_MAX_ITEMS = 20;
async function handlePixBank(bank, body, { orgId = null } = {}) {
  const pixBank = require('../lib/pixBank');
  const list = Array.isArray(body?.pix) ? body.pix.slice(0, PIX_MAX_ITEMS) : [];
  const results = []; const seen = new Set();
  for (const it of list) {
    const txid = String(it?.txid || '');
    if (!/^[A-Za-z0-9]{26,35}$/.test(txid)) { results.push('sem_txid'); continue; }
    if (seen.has(txid)) { results.push('repetido'); continue; }
    seen.add(txid);
    // A cobrança precisa ser da mesma conta do endereço chamado (plataforma ou aquele organizador)
    const ch = await db.one('SELECT * FROM pix_charges WHERE txid=? AND bank=? AND COALESCE(org_id,0)=?', txid, bank, orgId || 0);
    if (!ch) { results.push('txid_desconhecido'); continue; }
    const wait = pixBank.webhookWait(ch);
    if (wait == null) { results.push('encerrada'); continue; }
    if (!await pixBank.claimCheck(ch, wait)) { results.push('aguardando'); continue; }
    const out = await applyVerified('pix_bank', `pix:${bank}:${txid}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`, 'pix', txid, async () => {
      try { return ch.is_test ? await pixBank.checkTestCharge(txid) : await payments.processPayment('pix_bank', txid); }
      catch (e) { if (e.code === 'config_changed') return { ok: false, reason: 'config_changed' }; throw e; }
    });
    if (out.status !== 200) return out;
    results.push(out.result);
  }
  return { status: 200, result: results };
}
// Limite por IP no endereço do webhook Pix (o banco reenvia se receber 429)
const pixHits = new Map();
function pixLimited(ip) {
  const now = Date.now(); const h = pixHits.get(ip);
  if (!h || now - h.t > 60000) { pixHits.set(ip, { n: 1, t: now }); if (pixHits.size > 5000) pixHits.delete(pixHits.keys().next().value); return false; }
  return ++h.n > 300;
}
r.use('/pix', (req, res, next) => (pixLimited(req.ip) ? res.status(429).json({ ok: false }) : next()));
const pixRoute = async (req, res) => {
  const bank = String(req.params.banco);
  if (bank !== config.pixBank.bank || config.pixBank.mode === 'disabled') return res.status(404).end();
  const out = await handlePixBank(bank, req.body);
  res.status(out.status).json({ ok: out.status === 200 });
};
r.post('/pix/:banco', pixRoute);
r.post('/pix/:banco/pix', pixRoute);
// Pix no banco do próprio organizador: /webhooks/pix/o/{organização}/{banco}(/pix)
const orgPixRoute = async (req, res) => {
  const bank = String(req.params.banco); const orgId = Number(req.params.org);
  const org = Number.isInteger(orgId) && orgId > 0 ? await db.one('SELECT * FROM organizations WHERE id=?', orgId) : null;
  const pb = org && require('../lib/receiving').orgPixConfig(org);
  if (!pb || pb.bank !== bank || !config.pixBankConfigured(pb)) return res.status(404).end();
  const out = await handlePixBank(bank, req.body, { orgId });
  res.status(out.status).json({ ok: out.status === 200 });
};
r.post('/pix/o/:org/:banco', orgPixRoute);
r.post('/pix/o/:org/:banco/pix', orgPixRoute);
r.post('/simulador', async (req, res) => {
  if (config.isProd) return res.status(404).end();
  const out = await handleNotification({ provider: 'simulator', secret: payments.SIM_SECRET, headers: req.headers, query: req.query, body: req.body });
  res.status(out.status).json({ ok: out.status === 200, result: out.result });
});
module.exports = r;
module.exports.handleNotification = handleNotification;
module.exports.handlePaypal = handlePaypal;
module.exports.handlePicpay = handlePicpay;
module.exports.handlePixBank = handlePixBank;
