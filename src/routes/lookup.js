'use strict';
/**
 * Consultas internas para preencher formulários (JSON, usuário logado):
 *   GET /api/consulta/cnpj/:cnpj   dados cadastrais pelo fornecedor configurado
 *   GET /api/consulta/cep/:cep     endereço pela ViaCEP (reserva BrasilAPI)
 * Limite: 20 consultas por minuto por usuário e por IP. Tokens dos fornecedores nunca saem do servidor.
 * Não é validação na Receita Federal: o texto devolvido pede para a pessoa conferir os dados.
 */
const express = require('express');
const db = require('../db');
const { nowIso } = require('../lib/util');
const { digits } = require('../lib/docs');
const cnpjProvider = require('../lib/cnpjProvider');
const cepProvider = require('../lib/cepProvider');

const r = express.Router();
const LIMIT = 20; const WINDOW = 60 * 1000;
const hits = new Map();
function limited(key) {
  const now = Date.now();
  const h = hits.get(key);
  if (!h || now - h.t > WINDOW) { hits.set(key, { n: 1, t: now }); if (hits.size > 5000) hits.delete(hits.keys().next().value); return false; }
  h.n++;
  return h.n > LIMIT;
}
r.resetLimits = () => hits.clear();

r.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!req.user) return res.status(401).json({ ok: false, error: 'login', message: 'Entre na sua conta para consultar.' });
  const byUser = limited(`u:${req.user.id}`); const byIp = limited(`ip:${req.ip}`);
  if (byUser || byIp) return res.status(429).json({ ok: false, error: 'rate_limited', message: 'Muitas consultas em pouco tempo. Aguarde um minuto ou preencha manualmente.' });
  next();
});

const STATUS = { invalid: 400, not_found: 404, not_configured: 503, unavailable: 502 };
const fail = (res, lk) => res.status(STATUS[lk.error] || 502).json({ ok: false, error: lk.error, message: lk.message });

r.get('/cnpj/:cnpj', async (req, res) => {
  const lk = await cnpjProvider.lookup(req.params.cnpj);
  if (!lk.ok) return fail(res, lk);
  const d = lk.data; const a = d.address;
  // Cadastro do organizador: guarda a consulta no rascunho para registrar a origem dos dados
  if (req.query.cadastro === '1') {
    try {
      const row = await db.one('SELECT data FROM onboarding_drafts WHERE user_id=?', req.user.id);
      if (row) {
        let data = {}; try { data = JSON.parse(row.data || '{}') || {}; } catch { /* rascunho ilegível */ }
        data.lookup = { ...d, source: lk.source, cnpj: digits(req.params.cnpj), at: nowIso() };
        await db.run('UPDATE onboarding_drafts SET data=?, updated_at=? WHERE user_id=?', JSON.stringify(data), nowIso(), req.user.id);
      }
    } catch (e) { console.error('[consulta cnpj] rascunho:', e.message); }
  }
  res.json({ ok: true, source: lk.sourceName, data: d,
    fill: { legal_name: d.legal_name, trade_name: d.trade_name, cnpj_status: d.cnpj_status, opened_at: d.opened_at,
      cnae: [d.cnae.code, d.cnae.description].filter(Boolean).join(' - '), legal_nature: d.legal_nature, phone: d.phone, email: d.email,
      street: a.street, number: a.number, complement: a.complement, district: a.district, city: a.city, state: a.state, zip: a.zip,
      address: [a.street, a.number, a.complement, a.district].filter(Boolean).join(', ') } });
});

r.get('/cep/:cep', async (req, res) => {
  const lk = await cepProvider.lookup(req.params.cep);
  if (!lk.ok) return fail(res, lk);
  const d = lk.data;
  res.json({ ok: true, source: lk.sourceName, data: d, fill: { ...d, address: [d.street, d.district].filter(Boolean).join(', ') } });
});

module.exports = r;
