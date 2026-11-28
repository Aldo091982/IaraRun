'use strict';
/**
 * Mercado Pago: transporte HTTP (substituível nos testes) e conexão da conta do organizador por OAuth
 * (modelo marketplace). Referências oficiais:
 *  - Autorização: https://auth.mercadopago.com/authorization?client_id&response_type=code&platform_id=mp&state&redirect_uri
 *  - Troca do code e renovação: POST https://api.mercadopago.com/oauth/token
 *    (grant_type authorization_code | refresh_token; resposta com access_token, refresh_token, user_id, expires_in)
 *  - Com o token do organizador, a preferência é criada na conta dele; marketplace_fee retém a comissão.
 * Os tokens ficam criptografados por organização (organizations.mp_oauth) e nunca voltam para a tela.
 * O "state" é de uso único, expira em 15 minutos e fica preso ao usuário e à organização.
 */
const db = require('../db');
const config = require('../config');
const { seal, unseal } = require('./integrations');
const { audit, sendMail, issueToken, consumeToken } = require('./core');
const { nowIso } = require('./util');

const MP_API = 'https://api.mercadopago.com';
const AUTH_URL = 'https://auth.mercadopago.com/authorization';
let httpFetch = (...a) => fetch(...a);
/** Nos testes: substitui o fetch usado com o Mercado Pago. Sem argumento, volta ao fetch real. */
function setFetch(fn) { httpFetch = fn || ((...a) => fetch(...a)); }

async function mpFetch(path, { method = 'GET', body, idem, token } = {}) {
  const res = await httpFetch(MP_API + path, {
    method,
    headers: { Authorization: `Bearer ${token || config.mp.accessToken}`, 'Content-Type': 'application/json', ...(idem ? { 'X-Idempotency-Key': idem } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(`Mercado Pago ${res.status}`); e.status = res.status; e.provider = j?.message; throw e; }
  return j;
}

const redirectUri = () => `${config.baseUrl}/organizador/recebimentos/mercadopago/retorno`;
/** Aplicativo configurado (client id + secret) e notificações verificáveis (chave secreta do webhook). */
const ready = () => !!(config.mp.oauthReady && config.mp.webhookSecret);

const stateType = (orgId) => `mp_oauth:${orgId}`;
async function newState(userId, orgId) { return await issueToken(userId, stateType(orgId), 15); }
/** Valida e consome o state: precisa ter sido emitido para este usuário e esta organização. */
async function takeState(state, userId, orgId) {
  if (!state || typeof state !== 'string' || state.length > 200) return false;
  const uid = await consumeToken(state, stateType(orgId));
  return uid != null && Number(uid) === Number(userId);
}
function authorizeUrl(state) {
  const u = new URL(AUTH_URL);
  u.search = new URLSearchParams({ client_id: config.mp.clientId, response_type: 'code', platform_id: 'mp', state, redirect_uri: redirectUri() }).toString();
  return u.toString();
}

async function tokenRequest(body) {
  let res;
  try {
    res = await httpFetch(`${MP_API}/oauth/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ client_id: config.mp.clientId, client_secret: config.mp.clientSecret, ...body }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    // "fetch failed", tempo esgotado etc.: mensagem em português; o detalhe técnico fica no log
    console.error('[mercado pago] oauth/token', err?.name, err?.cause?.code || err?.message);
    throw Object.assign(new Error('O Mercado Pago não respondeu. Tente de novo em instantes.'), { status: null, network: true });
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token || !j.user_id) {
    const e = new Error(`O Mercado Pago recusou a autorização (${res.status}${j.message || j.error ? ` — ${String(j.message || j.error).slice(0, 150)}` : ''}).`);
    e.status = res.status; throw e;
  }
  return {
    access_token: String(j.access_token), refresh_token: j.refresh_token ? String(j.refresh_token) : null, user_id: String(j.user_id),
    public_key: j.public_key || null, live_mode: j.live_mode !== false, scope: j.scope || null,
    expires_at: new Date(Date.now() + Math.max(3600, Number(j.expires_in) || 15552000) * 1000).toISOString(), obtained_at: nowIso(),
  };
}
async function exchangeCode(code) {
  return await tokenRequest({ grant_type: 'authorization_code', code: String(code).slice(0, 500), redirect_uri: redirectUri(), ...(config.mp.mode === 'mp_test' ? { test_token: 'true' } : {}) });
}

async function connect(org, tok, req) {
  await db.run("UPDATE organizations SET mp_oauth=?, mp_oauth_status='connected', mp_oauth_at=?, mp_user_id=? WHERE id=?", seal(tok), nowIso(), tok.user_id, org.id);
  await audit(req, 'org.mp_oauth_connected', { orgId: org.id, entity: 'organization', entityId: org.id, detail: { mp_user_id: tok.user_id, live_mode: tok.live_mode } });
}
async function disconnect(org, req) {
  await db.run("UPDATE organizations SET mp_oauth=NULL, mp_oauth_status='none', mp_oauth_at=? WHERE id=?", nowIso(), org.id);
  await audit(req, 'org.mp_oauth_disconnected', { orgId: org.id, entity: 'organization', entityId: org.id });
}
async function markExpired(org, reason) {
  // Só quem de fato mudou a situação audita e avisa (chamadas simultâneas não duplicam o e-mail)
  const up = await db.run("UPDATE organizations SET mp_oauth_status='expired' WHERE id=? AND mp_oauth_status='connected'", org.id);
  if (up.changes !== 1) return;
  await audit(null, 'org.mp_oauth_expired', { orgId: org.id, entity: 'organization', entityId: org.id, detail: { reason } });
  const owner = await db.one("SELECT u.email FROM org_members m JOIN users u ON u.id=m.user_id WHERE m.org_id=? AND m.role='owner'", org.id);
  if (owner) await sendMail(owner.email, 'Reconecte sua conta Mercado Pago', `A autorização da sua conta Mercado Pago na plataforma expirou ou foi revogada. Enquanto ela não for reconectada, as inscrições pagas que caem na sua conta ficam indisponíveis.\n\nReconecte em ${config.baseUrl}/organizador/recebimentos`);
}

const modeOf = (t) => (String(t.access_token).startsWith('TEST-') || t.live_mode === false ? 'test' : 'live');
const RENEW_BEFORE_MS = 15 * 864e5;
const RETRY_AFTER_FAIL_MS = 6 * 3600 * 1000;
/**
 * Credenciais da conta conectada. Nas requisições (página do evento, checkout, painel) usa só o token
 * salvo — nunca chama o Mercado Pago. A renovação com o refresh_token (quando faltam menos de 15 dias)
 * é feita pela tarefa periódica refreshDue() ({ refresh: true }), com espera de 6 h depois de uma falha.
 * Devolve null quando não há conta conectada ou a autorização expirou.
 */
async function credentials(org, { refresh = false, force = false } = {}) {
  if (!org || org.mp_oauth_status !== 'connected') return null;
  let tok = unseal(org.mp_oauth);
  if (!tok?.access_token) return null;
  const left = new Date(tok.expires_at).getTime() - Date.now();
  const failedRecently = org.mp_oauth_refresh_failed_at && Date.now() - new Date(org.mp_oauth_refresh_failed_at).getTime() < RETRY_AFTER_FAIL_MS;
  if ((refresh || force) && (force || (left < RENEW_BEFORE_MS && !failedRecently)) && tok.refresh_token && config.mp.oauthReady) {
    try {
      const fresh = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tok.refresh_token });
      tok = { ...fresh, refresh_token: fresh.refresh_token || tok.refresh_token };
      await db.run('UPDATE organizations SET mp_oauth=?, mp_user_id=?, mp_oauth_refresh_failed_at=NULL WHERE id=?', seal(tok), tok.user_id, org.id);
      await audit(null, 'org.mp_oauth_refreshed', { orgId: org.id, entity: 'organization', entityId: org.id });
      return { accessToken: tok.access_token, userId: tok.user_id, mode: modeOf(tok), expiresAt: tok.expires_at };
    } catch (e) {
      // Falhou a renovação: o token atual continua valendo até vencer; nova tentativa só depois da espera
      console.error('[mercado pago] renovação do token da organização', org.id, e.message);
      await db.run('UPDATE organizations SET mp_oauth_refresh_failed_at=? WHERE id=?', nowIso(), org.id);
      if (left <= 0) { await markExpired(org, 'refresh_failed'); return null; }
    }
  }
  if (left <= 0) { await markExpired(org, 'expired'); return null; }
  return { accessToken: tok.access_token, userId: tok.user_id, mode: modeOf(tok), expiresAt: tok.expires_at };
}
/** Situação para a tela (nunca inclui o token). */
function status(org) {
  const tok = org?.mp_oauth_status === 'connected' ? unseal(org.mp_oauth) : null;
  return { status: org?.mp_oauth_status || 'none', userId: org?.mp_user_id || null, since: org?.mp_oauth_at || null, expiresAt: tok?.expires_at || null, mode: tok ? modeOf(tok) : null, unreadable: org?.mp_oauth_status === 'connected' && !tok };
}
/** Renova as autorizações próximas do vencimento (tarefa diária). */
async function refreshDue() {
  let n = 0;
  for (const org of await db.all("SELECT * FROM organizations WHERE mp_oauth_status='connected'")) {
    const tok = unseal(org.mp_oauth);
    if (!tok || new Date(tok.expires_at).getTime() - Date.now() < RENEW_BEFORE_MS) { await credentials(org, { refresh: true }); n++; }
  }
  return n;
}

module.exports = { mpFetch, setFetch, redirectUri, ready, newState, takeState, authorizeUrl, exchangeCode, connect, disconnect, credentials, status, refreshDue, AUTH_URL };
