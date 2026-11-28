'use strict';
/**
 * Consulta cadastral de CNPJ por fornecedor de dados (BrasilAPI, ReceitaWS ou outro por API).
 * Não é validação direta na Receita Federal: são dados públicos repassados por terceiros e
 * o cadastro continua sujeito à verificação da equipe. Sem fornecedor configurado,
 * retorna { configured:false } e o cadastro segue manual, "pendente de verificação".
 *
 * Fornecedores (config.cnpj.provider):
 *   brasilapi  GET https://brasilapi.com.br/api/cnpj/v1/{cnpj}       (gratuita, sem token)
 *   receitaws  GET https://receitaws.com.br/v1/cnpj/{cnpj}           (token opcional: Bearer)
 *   http       GET {CNPJ_PROVIDER_URL com {cnpj}}  Bearer {token}    (outro fornecedor)
 */
const config = require('../config');
const { isCnpj, digits } = require('./docs');

const PROVIDERS = {
  brasilapi: { name: 'BrasilAPI', url: 'https://brasilapi.com.br/api/cnpj/v1/{cnpj}' },
  receitaws: { name: 'ReceitaWS', url: 'https://receitaws.com.br/v1/cnpj/{cnpj}' },
};
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map();
let defaultFetch = null; // substituível nos testes
const setFetch = (fn) => { defaultFetch = fn; cache.clear(); };

const str = (v) => (v === null || v === undefined ? '' : String(v).trim());
/** "2010-05-03" ou "03/05/2010" -> "2010-05-03" */
function isoDate(v) {
  const s = str(v);
  const br = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  if (br) return `${br[3]}-${br[2]}-${br[1]}`;
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : s;
}
const fmtZip = (v) => { const d = digits(v); return d.length === 8 ? `${d.slice(0, 5)}-${d.slice(5)}` : str(v); };
function fmtPhone(v) {
  const d = digits(v);
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  return str(v);
}
function fmtCnae(code) { const d = digits(code); return d.length === 7 ? `${d.slice(0, 4)}-${d.slice(4, 5)}/${d.slice(5)}` : str(code); }

/** Normaliza respostas de BrasilAPI, ReceitaWS e fornecedores genéricos para um formato único. */
function normalize(j = {}) {
  const ap = Array.isArray(j.atividade_principal) ? j.atividade_principal[0] : null;
  const cnaeCode = ap ? str(ap.code) : (j.cnae_fiscal ? fmtCnae(j.cnae_fiscal) : str(j.cnae?.code || j.cnae_code));
  const cnaeDesc = ap ? str(ap.text) : str(j.cnae_fiscal_descricao || j.cnae?.description || j.cnae_description);
  let nature = str(j.natureza_juridica || j.legal_nature);
  if (j.codigo_natureza_juridica && nature && !/^\d/.test(nature)) nature = `${String(j.codigo_natureza_juridica).replace(/^(\d{3})(\d)$/, '$1-$2')} - ${nature}`;
  const streetType = str(j.descricao_tipo_de_logradouro);
  let street = str(j.logradouro || j.street);
  if (streetType && street && !street.toUpperCase().startsWith(streetType.toUpperCase())) street = `${streetType} ${street}`;
  const phone = j.ddd_telefone_1 !== undefined ? fmtPhone(j.ddd_telefone_1) : str(j.telefone || j.phone).split('/')[0].trim();
  return {
    legal_name: str(j.razao_social || j.legal_name || j.nome),
    trade_name: str(j.nome_fantasia || j.trade_name || j.fantasia),
    cnpj_status: str(j.descricao_situacao_cadastral || j.situacao || j.status_cadastral || (j.status !== 'OK' && j.status !== 'ERROR' ? j.status : '')),
    opened_at: isoDate(j.data_inicio_atividade || j.abertura || j.opened_at),
    cnae: { code: cnaeCode, description: cnaeDesc },
    legal_nature: nature,
    phone,
    email: str(j.email).toLowerCase(),
    address: {
      street, number: str(j.numero || j.number), complement: str(j.complemento || j.complement),
      district: str(j.bairro || j.district), city: str(j.municipio || j.city), state: str(j.uf || j.state).toUpperCase(), zip: fmtZip(j.cep || j.zip),
    },
  };
}

/** Fornecedor efetivo ({ id, name, url, token }) ou null quando a consulta está desativada. */
function current() {
  const p = config.cnpj.provider;
  if (PROVIDERS[p]) return { id: p, name: PROVIDERS[p].name, url: PROVIDERS[p].url, token: p === 'receitaws' ? config.cnpj.token : '' };
  if (p === 'http' && String(config.cnpj.url || '').trim().toLowerCase().startsWith('https://')) return { id: 'http', name: config.cnpj.name || 'Fornecedor configurado', url: config.cnpj.url, token: config.cnpj.token };
  return null;
}

const UNAVAILABLE = 'Consulta cadastral indisponível no momento. Tente novamente ou preencha manualmente.';
async function lookup(cnpj, { fetchImpl, timeoutMs = 8000 } = {}) {
  const c = digits(cnpj);
  if (!isCnpj(c)) return { ok: false, error: 'invalid', message: 'CNPJ inválido. Confira os 14 dígitos.' };
  const p = current();
  if (!p) return { ok: false, error: 'not_configured', configured: false, message: 'A consulta cadastral automática não está configurada. Preencha os dados manualmente; eles ficarão pendentes de verificação.' };
  const key = `${p.id}|${p.url}|${c}`;
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now() && !fetchImpl) return hit.value;
  const doFetch = fetchImpl || defaultFetch || globalThis.fetch;
  try {
    const res = await doFetch(p.url.replace('{cnpj}', c), {
      headers: { Accept: 'application/json', ...(p.token ? { Authorization: `Bearer ${p.token}` } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual', // não segue redirecionamentos (evita SSRF para a rede interna)
    });
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) return { ok: false, error: 'unavailable', message: UNAVAILABLE };
    if (res.status === 404 || res.status === 400) return { ok: false, error: 'not_found', message: 'Empresa não encontrada no fornecedor de dados cadastrais. Confira o número ou preencha manualmente.' };
    if (res.status === 429) return { ok: false, error: 'unavailable', message: 'O fornecedor de dados atingiu o limite de consultas. Aguarde um minuto ou preencha manualmente.' };
    if (!res.ok) return { ok: false, error: 'unavailable', message: UNAVAILABLE };
    const j = await res.json();
    // A ReceitaWS responde 200 com status "ERROR" quando não encontra
    if (j && j.status === 'ERROR') return { ok: false, error: 'not_found', message: 'Empresa não encontrada no fornecedor de dados cadastrais. Confira o número ou preencha manualmente.' };
    const data = normalize(j || {});
    if (!data.legal_name) return { ok: false, error: 'unavailable', message: UNAVAILABLE };
    const value = { ok: true, source: `provider:${p.name}`, sourceName: p.name, data };
    cache.set(key, { exp: Date.now() + CACHE_MS, value });
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    return value;
  } catch {
    return { ok: false, error: 'unavailable', message: UNAVAILABLE };
  }
}
module.exports = { lookup, normalize, current, setFetch, PROVIDERS };
