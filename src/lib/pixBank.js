'use strict';
/**
 * Pix direto no banco — API Pix padrão do Banco Central (v2), com confirmação automática.
 *
 * Fluxo (manual da API Pix do BACEN, https://bacen.github.io/pix-api/):
 *  - Autenticação: OAuth2 client_credentials com mTLS (certificado emitido pelo banco ou e-CNPJ).
 *  - Cobrança imediata: PUT /cob/{txid} { calendario.expiracao, valor.original, chave, solicitacaoPagador }.
 *  - Consulta: GET /cob/{txid} (status ATIVA | CONCLUIDA | REMOVIDA_*; pix[] com endToEndId e valor).
 *  - Webhook: PUT /webhook/{chave} { webhookUrl }. O banco anexa "/pix" ao endereço e envia { pix: [...] }.
 *  - Devolução: PUT /pix/{e2eid}/devolucao/{id} { valor }.
 *
 * Segurança: o corpo do webhook NUNCA confirma nada sozinho. Ele só indica qual txid consultar; o
 * pagamento é confirmado depois de GET /cob/{txid} no banco, conferindo txid ↔ pedido, chave recebedora
 * e valor (processPayment em payments.js). Certificado e chave ficam criptografados nas integrações e
 * só existem em memória (https.Agent); nada é gravado em disco.
 *
 * Os endereços abaixo são sugestões: cada banco publica os seus no portal do desenvolvedor. Só a
 * administração pode substituí-los (integração da plataforma); a configuração de um organizador usa
 * sempre os endereços daqui (presetOnly), para que ninguém aponte o servidor para outro endereço (SSRF).
 * "check: true" = confira na documentação do banco.
 */
const https = require('node:https');
const crypto = require('node:crypto');
const config = require('../config');
const db = require('../db');
const { nowIso } = require('./util');

const STD_SCOPES = 'cob.write cob.read pix.write pix.read webhook.write webhook.read';
const PRESETS = {
  inter: { label: 'Banco Inter', certType: 'pem', scopes: STD_SCOPES, accountHeader: 'x-conta-corrente',
    production: { base: 'https://cdpj.partners.bancointer.com.br/pix/v2', token: 'https://cdpj.partners.bancointer.com.br/oauth/v2/token' },
    sandbox: { base: 'https://cdpj-sandbox.partners.uatinter.co/pix/v2', token: 'https://cdpj-sandbox.partners.uatinter.co/oauth/v2/token' },
    note: 'Internet Banking PJ › Soluções para sua empresa › Nova integração: gera client id/secret e o certificado (.crt e .key). Informe a conta corrente.' },
  sicoob: { label: 'Sicoob', certType: 'pfx', scopes: STD_SCOPES, check: true,
    production: { base: 'https://api.sicoob.com.br/pix/api/v2', token: 'https://auth.sicoob.com.br/auth/realms/cooperado/protocol/openid-connect/token' },
    sandbox: { base: 'https://sandbox.sicoob.com.br/sicoob/sandbox/pix/api/v2', token: 'https://auth.sicoob.com.br/auth/realms/cooperado/protocol/openid-connect/token' },
    note: 'Portal Sicoob Developers: cadastre o aplicativo com o certificado A1 (e-CNPJ) da empresa. Normalmente só o client id é usado (sem secret).' },
  bb: { label: 'Banco do Brasil', certType: 'pem', scopes: STD_SCOPES, appKeyParam: 'gw-dev-app-key',
    production: { base: 'https://api-pix.bb.com.br/pix/v2', token: 'https://oauth.bb.com.br/oauth/token' },
    sandbox: { base: 'https://api.hm.bb.com.br/pix/v2', token: 'https://oauth.hm.bb.com.br/oauth/token' },
    note: 'developers.bb.com.br: crie a aplicação, informe a "developer_application_key" (gw-dev-app-key) e envie a cadeia do certificado em produção.' },
  itau: { label: 'Itaú', certType: 'pem', scopes: '', check: true,
    production: { base: 'https://secure.api.itau/pix_recebimentos/v2', token: 'https://sts.itau.com.br/api/oauth/token' },
    sandbox: { base: 'https://devportal.itau.com.br/sandboxapi/pix_recebimentos_ext_v2/v2', token: 'https://devportal.itau.com.br/api/jwt' },
    note: 'devportal.itau.com.br: o certificado dinâmico é gerado pelo portal a partir de um CSR.' },
  santander: { label: 'Santander', certType: 'pem', scopes: '', check: true,
    production: { base: 'https://trust-pix.santander.com.br/api/v1', token: 'https://trust-pix.santander.com.br/oauth/token' },
    sandbox: { base: 'https://trust-pix-h.santander.com.br/api/v1', token: 'https://trust-pix-h.santander.com.br/oauth/token' },
    note: 'developer.santander.com.br: credenciais da API Pix e certificado da empresa.' },
  efi: { label: 'Efí (antiga Gerencianet)', certType: 'pfx', scopes: '', tokenJson: true, skipMtlsHeader: true,
    production: { base: 'https://pix.api.efipay.com.br/v2', token: 'https://pix.api.efipay.com.br/oauth/token' },
    sandbox: { base: 'https://pix-h.api.efipay.com.br/v2', token: 'https://pix-h.api.efipay.com.br/oauth/token' },
    note: 'Conta Efí › API › Aplicações: client id/secret e o certificado .p12 (sem senha) do ambiente escolhido.' },
};
/** Bancos citados que ainda não estão integrados (não aparecem como opção funcional). */
const COMING_SOON = { cora: 'Cora — em breve (a Cora usa API própria, ainda não integrada)' };

const cur = () => config.pixBank;
const preset = (pb = cur()) => PRESETS[pb.bank] || null;
function endpoints(pb = cur()) {
  const p = preset(pb); const e = p ? p[pb.env === 'production' ? 'production' : 'sandbox'] : {};
  const custom = !pb.presetOnly; // organizador: só os endereços sugeridos do banco escolhido
  return {
    base: ((custom && pb.baseUrl) || e.base || '').replace(/\/$/, ''),
    token: (custom && pb.tokenUrl) || e.token || '',
    scopes: (custom && pb.scopes) || p?.scopes || '',
  };
}

// ---------- Transporte HTTPS com mTLS (substituível nos testes) ----------
// Um agente (certificado) e um token por configuração: a da plataforma e a de cada organizador.
const agentCache = new Map();
const cacheSet = (m, k, v) => { if (m.size > 200) m.delete(m.keys().next().value); m.set(k, v); return v; };
function agent(pb = cur()) {
  const fp = config.pixBankFingerprint(pb);
  if (agentCache.has(fp)) return agentCache.get(fp);
  const b64 = (v) => Buffer.from(String(v || ''), 'base64');
  const opts = pb.certType === 'pfx' ? { pfx: b64(pb.pfx), passphrase: pb.pfxPass || undefined } : { cert: b64(pb.cert), key: b64(pb.key) };
  return cacheSet(agentCache, fp, new https.Agent({ ...opts, keepAlive: true, maxSockets: 8 }));
}
function httpsTransport({ method, url, headers, body, agent: ag }) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers, agent: ag, timeout: 15000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', (e) => reject(networkError(e)));
    if (body) req.write(body);
    req.end();
  });
}
let transport = httpsTransport;
/** Nos testes: substitui o transporte por um servidor falso. Sem argumento, volta ao HTTPS real. */
function setTransport(fn) { transport = fn || httpsTransport; tokenCache.clear(); }

class BankError extends Error {}
/** Erro de rede/TLS (sem resposta HTTP do banco) em português; o detalhe técnico fica só no log. */
function networkError(e) {
  const code = String(e?.code || '');
  const text = `${code} ${e?.message || ''}`;
  const why = /ENOTFOUND|EAI_AGAIN/.test(code) ? 'o endereço do banco não foi encontrado'
    : /ETIMEDOUT|ESOCKETTIMEDOUT/.test(code) ? 'o banco não respondeu a tempo'
      : /ECONNREFUSED|ECONNRESET|EPIPE/.test(code) || /socket hang up/i.test(text) ? 'o banco recusou ou encerrou a conexão'
        : /CERT|SSL|TLS|EPROTO|SELF_SIGNED|UNABLE_TO|PEM|KEY/i.test(text) ? 'falha no certificado ou na conexão segura (confira se o certificado e a chave são do banco e do ambiente escolhidos)'
          : 'falha de rede';
  console.error('[pix banco] conexão', code, e?.message);
  const out = new BankError(`Não foi possível conectar ao banco: ${why}.${code ? ` Código técnico: ${code.slice(0, 40)}.` : ''}`);
  out.code = code || 'network';
  return out;
}
/** Mensagem para a tela: erros do banco já vêm resumidos em português; qualquer outro vira texto genérico. */
function describeError(e) {
  if (e instanceof BankError) return String(e.message).slice(0, 300);
  console.error('[pix banco]', e?.message);
  return 'Não foi possível concluir a operação com o banco. Tente de novo em instantes.';
}
function bankError(what, res) {
  const j = res.json || {};
  const detail = j.detail || j.title || j.error_description || j.mensagem || j.message || j.error || '';
  const e = new BankError(`${what}: o banco respondeu ${res.status}${detail ? ` — ${String(detail).slice(0, 200)}` : ''}`);
  e.status = res.status;
  return e;
}

const tokenCache = new Map();
async function token(pb = cur(), { force = false } = {}) {
  const fp = config.pixBankFingerprint(pb);
  const hit = tokenCache.get(fp);
  if (!force && hit && Date.now() < hit.exp) return hit.value;
  const ep = endpoints(pb); const p = preset(pb);
  if (!ep.token) throw new BankError('Endereço do token não configurado.');
  if (!/^https:\/\//i.test(ep.token)) throw new BankError('O endereço do token precisa começar com https://.');
  const basic = 'Basic ' + Buffer.from(`${pb.clientId}:${pb.clientSecret || ''}`).toString('base64');
  let body, ctype;
  if (p?.tokenJson) { body = JSON.stringify({ grant_type: 'client_credentials' }); ctype = 'application/json'; }
  else {
    const f = new URLSearchParams({ grant_type: 'client_credentials', client_id: pb.clientId });
    if (pb.clientSecret) f.set('client_secret', pb.clientSecret);
    if (ep.scopes) f.set('scope', ep.scopes);
    body = f.toString(); ctype = 'application/x-www-form-urlencoded';
  }
  const res = await transport({ method: 'POST', url: ep.token, headers: { Authorization: basic, 'Content-Type': ctype, 'Content-Length': Buffer.byteLength(body) }, body, agent: agent(pb) });
  if (res.status >= 300 || !res.json?.access_token) {
    const e = bankError('Falha na autenticação (token)', res);
    if ([400, 401, 403].includes(res.status)) e.message += '. O banco recusou as credenciais: confira se o Client ID e o Client secret são os da mesma integração do certificado (copie de novo do internet banking, só o código) e se a integração está ativa no banco.';
    throw e;
  }
  cacheSet(tokenCache, fp, { value: res.json.access_token, exp: Date.now() + Math.max(30, Number(res.json.expires_in || 300) - 60) * 1000 });
  return res.json.access_token;
}

async function api(method, path, body, { extraHeaders = {}, pb = cur() } = {}) {
  const ep = endpoints(pb); const p = preset(pb);
  if (!/^https:\/\//i.test(ep.base)) throw new BankError(ep.base ? 'O endereço da API Pix precisa começar com https://.' : 'Endereço da API Pix não configurado.');
  let url = ep.base + path;
  if (p?.appKeyParam && pb.appKey) url += (url.includes('?') ? '&' : '?') + `${p.appKeyParam}=${encodeURIComponent(pb.appKey)}`;
  const data = body ? JSON.stringify(body) : undefined;
  const call = async (tok) => await transport({ method, url, body: data, agent: agent(pb), headers: {
    Authorization: `Bearer ${tok}`, Accept: 'application/json',
    ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
    ...(p?.accountHeader && pb.account ? { [p.accountHeader]: pb.account } : {}), ...extraHeaders } });
  let res = await call(await token(pb));
  if (res.status === 401) res = await call(await token(pb, { force: true })); // token revogado/expirado
  if (res.status >= 300) throw bankError(`${method} ${path.split('?')[0]}`, res);
  return res.json || {};
}

// ---------- Operações Pix ----------
const money = (cents) => (Number(cents) / 100).toFixed(2);
const cents = (v) => Math.round(Number(v || 0) * 100);
/** txid de 26 a 35 caracteres alfanuméricos (regra do BACEN para cobrança imediata). */
function newTxid(prefix = 'IR') {
  return (prefix + crypto.randomBytes(24).toString('hex')).replace(/[^A-Za-z0-9]/g, '').slice(0, 32);
}

async function createCob({ txid, amountCents, expiresInSec, description, pb = cur() }) {
  const cob = await api('PUT', `/cob/${encodeURIComponent(txid)}`, {
    calendario: { expiracao: Math.max(60, Math.round(expiresInSec)) },
    valor: { original: money(amountCents) },
    chave: pb.pixKey,
    solicitacaoPagador: String(description || '').slice(0, 140),
  }, { pb });
  let copia = cob.pixCopiaECola || cob.brcode || cob.textoImagemQRcode || null;
  if (!copia && cob.loc?.id) { try { const q = await api('GET', `/loc/${encodeURIComponent(cob.loc.id)}/qrcode`, null, { pb }); copia = q.qrcode || q.pixCopiaECola || null; } catch { /* segue sem */ } }
  if (!copia) throw new BankError('O banco criou a cobrança, mas não devolveu o código Pix copia e cola.');
  return { txid: cob.txid || txid, copia, status: cob.status };
}

async function getCob(txid, pb = cur()) { return await api('GET', `/cob/${encodeURIComponent(txid)}`, null, { pb }); }

/**
 * Registra a cobrança local (pedido ou teste) e cria no banco.
 * orgId preenchido = cobrança na conta do próprio organizador (pb = configuração dele).
 */
async function chargeFor({ orderId = null, isTest = false, amountCents, expiresAt, description, userId = null, pb = cur(), orgId = null }) {
  const txid = newTxid(isTest ? 'TESTE' : 'IR');
  const secs = (new Date(expiresAt).getTime() - Date.now()) / 1000;
  const r = await createCob({ txid, amountCents, expiresInSec: secs, description, pb });
  await db.run('INSERT INTO pix_charges(txid,order_id,is_test,bank,env,pix_key,amount_cents,copia_cola,expires_at,created_by,org_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    txid, orderId, isTest ? 1 : 0, pb.bank, pb.env, pb.pixKey, amountCents, r.copia, expiresAt, userId, orgId);
  return { txid, copia: r.copia };
}
/** A cobrança foi criada com esta configuração? (mesmo banco, ambiente e chave recebedora) */
const sameConfig = (ch, pb) => !!pb && ch.bank === pb.bank && ch.env === pb.env && ch.pix_key === pb.pixKey;
/**
 * Configuração com que a cobrança foi criada: a da plataforma ou a do organizador dono da cobrança.
 * Se o banco, o ambiente ou a chave mudaram depois, a cobrança antiga não pode ser lida com a
 * configuração nova (daria 404 em outro banco): erro claro, e a consulta periódica deixa de tentá-la.
 */
async function configFor(ch) {
  let pb = cur();
  if (ch.org_id) {
    const org = await db.one('SELECT * FROM organizations WHERE id=?', ch.org_id);
    pb = org && require('./receiving').orgPixConfig(org);
    if (!pb) throw Object.assign(new BankError('O Pix do organizador não está mais configurado: consulte e devolva esta cobrança pelo app do banco.'), { code: 'config_changed' });
  }
  if (!sameConfig(ch, pb)) throw Object.assign(new BankError('Esta cobrança Pix foi criada com outra configuração do banco (banco, ambiente ou chave Pix mudaram depois): consulte e devolva pelo app do banco.'), { code: 'config_changed' });
  return pb;
}

// ---------- Frequência das consultas ao banco ----------
// Webhook (sem autenticação), página do atleta e consulta periódica usam o mesmo relógio
// (pix_charges.last_checked_at): cada cobrança é lida no banco no máximo uma vez por intervalo.
const LATE_MS = 30 * 60000; // depois do vencimento, ainda confere por 30 min (pagamento no último segundo)
/** Ainda vale consultar esta cobrança (aberta ou vencida há pouco)? */
const stillOpen = (ch, now = Date.now()) => ['active', 'expired'].includes(ch.status) && now < new Date(ch.expires_at).getTime() + LATE_MS;
/** Intervalo mínimo entre consultas disparadas por webhook (null = não consultar mais). */
function webhookWait(ch, now = Date.now()) {
  if (stillOpen(ch, now)) return 3000;
  if (ch.status === 'paid') return 3600000; // acompanha devoluções feitas pelo app do banco, sem amplificar
  return null;
}
/** Reserva a próxima consulta: true se ninguém consultou esta cobrança nos últimos waitMs (atômico). */
async function claimCheck(ch, waitMs) {
  const r = await db.run('UPDATE pix_charges SET last_checked_at=? WHERE id=? AND (last_checked_at IS NULL OR last_checked_at<?)', nowIso(), ch.id, new Date(Date.now() - waitMs).toISOString());
  return r.changes === 1;
}

/** Lê a cobrança no banco e traduz para o formato de payments.processPayment. */
async function paymentFromBank(txid) {
  const ch = await db.one('SELECT * FROM pix_charges WHERE txid=?', txid);
  if (!ch) return null; // txid desconhecido: nunca é confirmado
  const cob = await getCob(txid, await configFor(ch));
  const pix = Array.isArray(cob.pix) ? cob.pix.filter((x) => !x.txid || x.txid === txid) : [];
  const paid = pix.reduce((s, x) => s + cents(x.valor), 0);
  const refunded = pix.reduce((s, x) => s + (x.devolucoes || []).filter((d) => d.status === 'DEVOLVIDO').reduce((a, d) => a + cents(d.valor), 0), 0);
  let status = 'pending';
  if (cob.status === 'CONCLUIDA' && pix.length) status = refunded && refunded >= paid ? 'refunded' : 'approved';
  else if (/^REMOVIDA/.test(String(cob.status))) status = 'cancelled';
  const last = pix.map((x) => x.horario).filter(Boolean).sort().pop() || null;
  await db.run('UPDATE pix_charges SET status=?, e2eid=COALESCE(?, e2eid), paid_at=COALESCE(paid_at, ?), last_checked_at=?, updated_at=? WHERE id=?',
    status === 'approved' || status === 'refunded' ? 'paid' : status === 'cancelled' ? 'removed' : (new Date(ch.expires_at) < new Date() ? 'expired' : 'active'),
    pix[0]?.endToEndId || null, status === 'approved' ? (last || nowIso()) : null, nowIso(), nowIso(), ch.id);
  const order = ch.order_id ? await db.one('SELECT code FROM orders WHERE id=?', ch.order_id) : null;
  return {
    id: txid, status, amount_cents: status === 'pending' || status === 'cancelled' ? cents(cob.valor?.original) : paid, currency: 'BRL',
    external_reference: order?.code || null, method: 'pix', refunded_cents: refunded, updated_at: last,
    // A cobrança precisa ser exatamente a que criamos: mesma chave recebedora e mesmo valor original.
    collector_ok: (!cob.chave || cob.chave === ch.pix_key) && cents(cob.valor?.original) === Number(ch.amount_cents) && (!cob.txid || cob.txid === txid),
    e2eid: pix[0]?.endToEndId || null, is_test: !!ch.is_test,
    account: ch.org_id ? `org:${ch.org_id}` : 'platform', fee_cents: null,
    live: ch.env === 'production' && !ch.is_test, // homologação do banco não é dinheiro real
  };
}

/**
 * Devolução: PUT /pix/{e2eid}/devolucao/{id}. O banco responde DEVOLVIDO, EM_PROCESSAMENTO ou NAO_REALIZADO.
 * NAO_REALIZADO = erro (nada conta como reembolsado). EM_PROCESSAMENTO (ou sem situação) = pending:
 * quem chamou guarda a devolução em pix_refunds e a consulta periódica confere depois em
 * GET /pix/{e2eid}/devolucao/{id}; só então o valor passa a contar como reembolsado.
 */
async function refund(txid, amountCents, idem) {
  const ch = await db.one('SELECT * FROM pix_charges WHERE txid=?', txid);
  if (!ch) throw new BankError('Cobrança Pix não encontrada: devolva pelo app do banco.');
  const pb = await configFor(ch);
  const cob = await getCob(txid, pb);
  const e2e = (cob.pix || [])[0]?.endToEndId;
  if (!e2e) throw new BankError('Pagamento Pix sem endToEndId: não é possível devolver.');
  const id = crypto.createHash('sha256').update(String(idem || `${txid}-${amountCents}`)).digest('hex').slice(0, 35);
  const r = await api('PUT', `/pix/${encodeURIComponent(e2e)}/devolucao/${id}`, { valor: money(amountCents) }, { pb });
  const st = String(r.status || '').toUpperCase();
  if (st === 'NAO_REALIZADO') throw new BankError(`O banco não realizou a devolução Pix${r.motivo ? ` (${String(r.motivo).slice(0, 150)})` : ''}. Nada foi reembolsado.`);
  return { id: String(r.rtrId || r.id || id), amount_cents: amountCents, pending: st !== 'DEVOLVIDO', e2eid: e2e, refundId: id };
}
/** Situação de uma devolução guardada em pix_refunds: DEVOLVIDO | EM_PROCESSAMENTO | NAO_REALIZADO. */
async function refundStatus(row) {
  const ch = await db.one('SELECT * FROM pix_charges WHERE txid=?', row.txid);
  if (!ch) throw new BankError('Cobrança Pix não encontrada.');
  const r = await api('GET', `/pix/${encodeURIComponent(row.e2eid)}/devolucao/${encodeURIComponent(row.refund_id)}`, null, { pb: await configFor(ch) });
  return { status: String(r.status || '').toUpperCase(), reason: r.motivo ? String(r.motivo).slice(0, 200) : null };
}

/** Endereço do webhook: o da plataforma ou o de cada organizador (o banco anexa "/pix"). */
const webhookUrl = (pb = cur(), orgId = null) => (orgId ? `${config.baseUrl}/webhooks/pix/o/${orgId}/${pb.bank}` : `${config.baseUrl}/webhooks/pix/${pb.bank}`);
async function registerWebhook(pb = cur(), orgId = null) {
  const p = preset(pb);
  await api('PUT', `/webhook/${encodeURIComponent(pb.pixKey)}`, { webhookUrl: webhookUrl(pb, orgId) }, { pb, extraHeaders: p?.skipMtlsHeader ? { 'x-skip-mtls-checking': 'true' } : {} });
  return webhookUrl(pb, orgId);
}

// ---------- Verificação (cobrança de teste confirmada pelo banco) ----------
async function loadVerified() {
  config.pixBankVerified = await db.setting('pixbank:verified', null);
}
async function markVerified(txid) {
  const pb = cur();
  const v = { fp: config.pixBankFingerprint(pb), at: nowIso(), bank: pb.bank, env: pb.env, txid };
  await db.setSetting('pixbank:verified', v);
  config.pixBankVerified = v;
  config.recompute();
  return v;
}
/** Marca o Pix do organizador como funcionando para a configuração atual dele. */
async function markOrgVerified(orgId, txid) {
  const org = await db.one('SELECT * FROM organizations WHERE id=?', orgId);
  const pb = require('./receiving').orgPixConfig(org);
  const v = { fp: config.pixBankFingerprint(pb), at: nowIso(), bank: pb.bank, env: pb.env, txid };
  await db.run('UPDATE organizations SET pix_bank_verified=? WHERE id=?', JSON.stringify(v), orgId);
  return v;
}
/** Consulta uma cobrança de teste; se paga, marca a integração como funcionando e devolve o R$ 0,01. */
async function checkTestCharge(txid) {
  const p = await paymentFromBank(txid);
  if (!p || !p.is_test) return { ok: false, reason: 'not_test' };
  if (p.status !== 'approved' && p.status !== 'refunded') return { ok: false, status: p.status };
  if (!p.collector_ok) return { ok: false, reason: 'mismatch' };
  const ch = await db.one('SELECT org_id FROM pix_charges WHERE txid=?', txid);
  const v = ch.org_id ? await markOrgVerified(ch.org_id, txid) : await markVerified(txid);
  let refunded = false;
  if (p.status === 'approved') { try { refunded = !(await refund(txid, p.amount_cents, `teste-${txid}`)).pending; } catch (e) { console.error('[pix banco] devolução do teste', e.message); } }
  return { ok: true, verified: v, refunded };
}

function certInfo(pb = cur()) {
  try {
    if (pb.certType === 'pfx') return null;
    const x = new crypto.X509Certificate(Buffer.from(pb.cert, 'base64'));
    return { subject: x.subject.replace(/\n/g, ', '), validTo: new Date(x.validTo).toISOString() };
  } catch { return null; }
}

module.exports = { PRESETS, COMING_SOON, LATE_MS, endpoints, preset, token, createCob, getCob, chargeFor, configFor, sameConfig, paymentFromBank, refund, refundStatus, registerWebhook, webhookUrl, setTransport, loadVerified, markVerified, markOrgVerified, checkTestCharge, certInfo, newTxid, stillOpen, webhookWait, claimCheck, describeError, BankError };
