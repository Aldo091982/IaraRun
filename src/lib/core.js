'use strict';
// Serviços transversais: senha, tokens, e-mail (caixa de saída), auditoria, termos.
const crypto = require('node:crypto');
const db = require('../db');
const config = require('../config');
const { randomToken, json } = require('./util');

// scrypt assíncrono: roda no pool de threads do Node e não trava o site enquanto
// vários atletas entram ao mesmo tempo. Mesmos parâmetros e formato de antes,
// então as senhas já gravadas continuam valendo.
const SCRYPT = { N: 16384, r: 8, p: 1 };
const scrypt = (pw, salt) => new Promise((ok, fail) => crypto.scrypt(String(pw), salt, 64, SCRYPT, (e, k) => (e ? fail(e) : ok(k))));
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = await scrypt(pw, salt);
  return `scrypt$${salt.toString('base64')}$${h.toString('base64')}`;
}
async function verifyPassword(pw, stored) {
  const [alg, salt, h] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !salt || !h) return false;
  const calc = await scrypt(pw, Buffer.from(salt, 'base64'));
  const exp = Buffer.from(h, 'base64');
  return exp.length === calc.length && crypto.timingSafeEqual(calc, exp);
}
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

async function issueToken(userId, type, minutes) {
  const t = randomToken(32);
  await db.run('INSERT INTO tokens(token_hash,user_id,type,expires_at) VALUES(?,?,?,?)', sha256(t), userId, type, new Date(Date.now() + minutes * 60000).toISOString());
  return t;
}
async function consumeToken(t, type) {
  const row = await db.one('SELECT * FROM tokens WHERE token_hash=? AND type=?', sha256(t), type);
  if (!row || row.used_at || row.expires_at < new Date().toISOString()) return null;
  await db.run('UPDATE tokens SET used_at=? WHERE token_hash=?', new Date().toISOString(), row.token_hash);
  return row.user_id;
}

/**
 * E-mail: toda mensagem é registrada na caixa de saída (tabela outbox).
 * Com servidor SMTP configurado (Administração › Integrações), ela entra na fila e é enviada
 * em segundo plano (src/lib/delivery.js); sem SMTP, fica registrada como "local".
 * category 'marketing' respeita o consentimento; transacionais sempre são registradas.
 */
async function sendMail(to, subject, body, category = 'transactional') {
  if (category === 'marketing') {
    const u = await db.one('SELECT marketing_opt_in FROM users WHERE email=?', to);
    if (!u || !u.marketing_opt_in) return false;
  }
  if (category !== 'transactional' && category !== 'marketing') {
    const u = await db.one('SELECT notify_prefs FROM users WHERE email=?', to);
    const prefs = json(u?.notify_prefs, {});
    if (prefs[category] === false) return false;
  }
  const queued = config.mail.mode === 'smtp';
  await db.run('INSERT INTO outbox(to_email,subject,body,category,status) VALUES(?,?,?,?,?)', to, subject, body, category, queued ? 'queued' : 'local');
  if (!config.isTest) console.log(`[e-mail:${category}] para=${to} assunto="${subject}" ${queued ? '(na fila de envio)' : '(somente registrado: SMTP não configurado)'}`);
  if (queued) require('./delivery').kick();
  return true;
}

async function audit(req, action, { entity, entityId, orgId, detail, userId } = {}) {
  await db.run('INSERT INTO audit_log(user_id,org_id,action,entity,entity_id,detail,ip) VALUES(?,?,?,?,?,?,?)',
    userId ?? req?.user?.id ?? null, orgId ?? null, action, entity ?? null, entityId != null ? String(entityId) : null,
    detail ? JSON.stringify(detail) : null, req?.ip ?? null);
}

// Documentos legais versionados. Os textos são modelos de demonstração e precisam de revisão jurídica.
const LEGAL = {
  terms: { title: 'Termos de Uso', version: '2026-11-01' },
  // Nova versão: quem já aceitou vê o resumo do que mudou no topo da política; o registro de aceite aponta para a versão
  privacy: {
    title: 'Política de Privacidade', version: '2026-11-28', updatedLabel: 'Atualizada em 28/11/2026: o que mudou',
    changes: [
      'Ingressos no celular: uma cópia dos ingressos das próximas provas fica guardada no aparelho para abrir sem internet, e quem fez a inscrição pode enviar o ingresso ao e-mail do participante.',
      'Retirada do kit: assinatura na tela do aparelho da equipe e confirmação do recebimento pelo app, com o que é guardado como comprovante e por quanto tempo.',
      'Mapas do local e do percurso: só carregam quando você toca em "Mostrar mapa" ou "Ver percurso".',
      'Contagem de visitas: como funciona a estatística própria, sem cookies, e o que não é gravado.',
    ],
  },
  organizer: { title: 'Termos do Organizador', version: '2026-11-01' },
};
async function recordConsent(req, userId, key, context) {
  const doc = LEGAL[key];
  await db.run('INSERT INTO consents(user_id,doc_key,version,context,ip) VALUES(?,?,?,?,?)', userId, key, doc ? doc.version : String(context), context || null, req?.ip ?? null);
}
async function hasConsent(userId, key) {
  return !!await db.one('SELECT 1 FROM consents WHERE user_id=? AND doc_key=? AND version=?', userId, key, LEGAL[key].version);
}

const DEFAULT_SETTINGS = {
  platform_fee_percent: 0, // definido pela administração; nenhum valor comercial é presumido
  default_fee_payer: 'athlete',
  reservation_minutes: 15,
  publish_requires_active: true, // publicar exige organizador "ativo" (verificado)
  require_identity_document: true,
  free_events_fee_percent: 0,
  commercial_conditions: 'Condições comerciais a definir pela administração da plataforma.',
  campaigns_require_approval: true, // campanhas de organizadores passam pela administração antes do envio
  campaign_daily_limit: 1000, // mensagens de campanha por organização por dia (horário de Brasília)
};
async function settings() { const out = {}; for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) out[k] = await db.setting(k, v); return out; }

module.exports = { hashPassword, verifyPassword, sha256, issueToken, consumeToken, sendMail, audit, LEGAL, recordConsent, hasConsent, settings, DEFAULT_SETTINGS };
