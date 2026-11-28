'use strict';
/**
 * Consulta de CEP: ViaCEP, com reserva na BrasilAPI quando a ViaCEP falha.
 * Só preenche endereço; não confirma que a pessoa mora no endereço.
 * Ativada/desativada em Administração › Integrações › Consulta de CEP (config.cep.provider).
 */
const config = require('../config');
const { digits } = require('./docs');

const SOURCES = [
  { name: 'ViaCEP', url: 'https://viacep.com.br/ws/{cep}/json/', map: (j) => (j.erro ? null : { street: j.logradouro, complement: j.complemento, district: j.bairro, city: j.localidade, state: j.uf }) },
  { name: 'BrasilAPI', url: 'https://brasilapi.com.br/api/cep/v2/{cep}', map: (j) => ({ street: j.street, district: j.neighborhood, city: j.city, state: j.state }) },
];
const CACHE_MS = 30 * 60 * 1000;
const cache = new Map();
let defaultFetch = null;
const setFetch = (fn) => { defaultFetch = fn; cache.clear(); };
const enabled = () => !!config.cep.provider;
const str = (v) => (v === null || v === undefined ? '' : String(v).trim());

async function lookup(cep, { fetchImpl, timeoutMs = 8000 } = {}) {
  const c = digits(cep);
  if (c.length !== 8 || /^0{8}$/.test(c)) return { ok: false, error: 'invalid', message: 'CEP inválido. Informe os 8 dígitos.' };
  if (!enabled()) return { ok: false, error: 'not_configured', configured: false, message: 'A consulta de CEP está desativada. Preencha o endereço manualmente.' };
  const hit = cache.get(c);
  if (hit && hit.exp > Date.now() && !fetchImpl) return hit.value;
  const doFetch = fetchImpl || defaultFetch || globalThis.fetch;
  let notFound = 0;
  for (const s of SOURCES) {
    try {
      const res = await doFetch(s.url.replace('{cep}', c), { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) continue; // não segue redirecionamentos
      if (res.status === 404 || res.status === 400) { notFound++; continue; }
      if (!res.ok) continue;
      const m = s.map(await res.json() || {});
      if (!m) { notFound++; continue; }
      const data = { zip: `${c.slice(0, 5)}-${c.slice(5)}`, street: str(m.street), complement: str(m.complement), district: str(m.district), city: str(m.city), state: str(m.state).toUpperCase() };
      if (!data.city) { notFound++; continue; }
      const value = { ok: true, source: s.name, sourceName: s.name, data };
      cache.set(c, { exp: Date.now() + CACHE_MS, value });
      if (cache.size > 1000) cache.delete(cache.keys().next().value);
      return value;
    } catch { /* tenta a reserva */ }
  }
  if (notFound === SOURCES.length) return { ok: false, error: 'not_found', message: 'CEP não encontrado. Confira o número ou preencha o endereço manualmente.' };
  return { ok: false, error: 'unavailable', message: 'Consulta de CEP indisponível no momento. Preencha o endereço manualmente.' };
}
module.exports = { lookup, enabled, setFetch, SOURCES };
