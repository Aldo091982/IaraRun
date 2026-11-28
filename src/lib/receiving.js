'use strict';
/**
 * Recebimentos por organização.
 *
 * Modelos (organizations.receiver_model), escolhidos pelo organizador entre os liberados pela administração:
 *  - 'organizer' ("Na minha conta"): o dinheiro cai na conta do organizador — Mercado Pago conectado por
 *    OAuth (marketplace) ou Pix direto no banco do organizador. A plataforma INFORMA o valor devido
 *    (taxa de serviço + comissão); no Mercado Pago pode retê-lo automaticamente (marketplace_fee),
 *    se a administração escolher "reter automaticamente".
 *  - 'platform' ("Na conta da plataforma"): o dinheiro cai nas contas da plataforma, que repassa o líquido
 *    (vendas − reembolsos − taxa do meio de pagamento − taxa de serviço − comissão) para os dados de
 *    repasse do organizador. Cada repasse é marcado pela administração, com data e comprovante.
 *  - NULL: ainda não escolheu → só cobranças de teste/demonstração; as reais ficam bloqueadas.
 *
 * Cada pedido guarda o modelo, a conta e o percentual vigentes na venda (orders.receiver_model,
 * receiver_account, platform_fee_percent, platform_fee_cents): mudanças valem só para vendas novas.
 * A taxa de serviço do evento (Parâmetros) continua separada e também é receita da plataforma.
 */
const db = require('../db');
const config = require('../config');
const { audit, sendMail } = require('./core');
const integrations = require('./integrations');
const { seal, unseal, openValues, mergeFields } = integrations;
const { nowIso, json, UserError, brl, fmtDateShort, maskCpf, zonedToUtc } = require('./util');
const { isCpf, isCnpj, digits, isEmail } = require('./docs');

const MODELS = { organizer: 'Na minha conta', platform: 'Na conta da plataforma' };
/** Os mesmos modelos com o texto visto pela administração (o "minha" do organizador confundiria). */
const MODELS_ADMIN = { organizer: 'Na conta do organizador', platform: 'Na conta da plataforma' };
const DEFAULTS = { fee_percent: 0, models: ['organizer', 'platform'], mp_fee_mode: 'inform', payout_days: null };
const ATHLETE_BLOCKED = 'Inscrições pagas indisponíveis no momento.';
const BLOCK_TEXT = {
  undecided: 'Escolha como receber (Na minha conta ou Na conta da plataforma) para liberar as inscrições pagas.',
  own_account_missing: 'Você escolheu receber na sua conta, mas ainda não conectou o Mercado Pago nem ativou o Pix do seu banco: as inscrições pagas estão indisponíveis para os atletas.',
  none: 'Nenhum meio de pagamento está pronto na plataforma: as inscrições pagas estão indisponíveis.',
};
/** Texto do bloqueio para quem está vendo: cita só as formas liberadas; colaborador é orientado a pedir ao responsável. */
function blockText(kind, { models = DEFAULTS.models, isOwner = true } = {}) {
  if (kind === 'undecided') {
    if (!isOwner) return 'Peça ao responsável pela organização para escolher como receber: até lá, as inscrições pagas ficam indisponíveis.';
    const names = Object.keys(MODELS).filter((k) => models.includes(k)).map((k) => MODELS[k]);
    return names.length ? `Escolha como receber (${names.join(' ou ')}) para liberar as inscrições pagas.` : 'A plataforma ainda não liberou as formas de recebimento: fale com o suporte.';
  }
  if (kind === 'own_account_missing' && !isOwner) return 'A organização escolheu receber na própria conta, mas o responsável ainda não conectou o Mercado Pago nem ativou o Pix do banco: as inscrições pagas estão indisponíveis.';
  return BLOCK_TEXT[kind] || '';
}

// ---------- Regras da administração ----------
async function settings() { return { ...DEFAULTS, ...(await db.setting('receiving', null) || {}) }; }
async function saveSettings(b, req) {
  const before = await settings();
  const pct = Number(String(b.fee_percent ?? '').replace(',', '.'));
  if (String(b.fee_percent ?? '').trim() === '' || !(pct >= 0 && pct <= 50)) throw new UserError('Comissão inválida: use um percentual de 0 a 50.');
  const picked = [].concat(b.models ?? []).map(String);
  const daysRaw = String(b.payout_days ?? '').trim();
  const days = daysRaw === '' ? null : Number(daysRaw);
  if (days != null && !(Number.isInteger(days) && days >= 0 && days <= 120)) throw new UserError('Prazo do repasse inválido: use de 0 a 120 dias (ou deixe vazio para "a combinar").');
  const next = { fee_percent: Math.round(pct * 100) / 100, models: Object.keys(MODELS).filter((m) => picked.includes(m)), mp_fee_mode: b.mp_fee_mode === 'retain' ? 'retain' : 'inform', payout_days: days };
  await db.setSetting('receiving', next);
  await audit(req, 'admin.receiving_settings', { detail: { before, after: next } });
  return next;
}
/** Ajustes da administração para uma organização: comissão própria e retenção no Mercado Pago. */
async function saveOrgTerms(org, b, req) {
  const raw = String(b.fee_percent ?? '').trim().replace(',', '.');
  const pct = raw === '' ? null : Number(raw);
  if (pct != null && !(pct >= 0 && pct <= 50)) throw new UserError('Comissão inválida: use um percentual de 0 a 50 (vazio = padrão).');
  const mode = ['retain', 'inform'].includes(b.mp_fee_mode) ? b.mp_fee_mode : null;
  await db.run('UPDATE organizations SET platform_fee_percent=?, mp_fee_mode=? WHERE id=?', pct == null ? null : Math.round(pct * 100) / 100, mode, org.id);
  await audit(req, 'admin.org_receiving_terms', { orgId: org.id, entity: 'organization', entityId: org.id, detail: { before: { fee_percent: org.platform_fee_percent, mp_fee_mode: org.mp_fee_mode }, after: { fee_percent: pct, mp_fee_mode: mode } } });
}

/** Uma vez: instalações antigas com "a plataforma recebe" global continuam recebendo na plataforma. */
async function init() {
  if (await db.setting('receiving', null)) return;
  let legacy = config.mp.receiverModel;
  try { legacy = (await integrations.stored('mercadopago')).receiver_model || legacy; } catch { /* sem integração salva */ }
  await db.setSetting('receiving', DEFAULTS);
  if (legacy === 'platform') {
    const r = await db.run("UPDATE organizations SET receiver_model='platform', receiver_changed_at=? WHERE receiver_model IS NULL", nowIso());
    await audit(null, 'receiving.legacy_platform', { detail: { orgs: r.changes } });
  }
}

const effectiveModel = (org, s) => (org?.receiver_model && s.models.includes(org.receiver_model) ? org.receiver_model : null);
const feePercent = (org, s) => Number(org?.platform_fee_percent ?? s.fee_percent) || 0;
const feeMode = (org, s) => org?.mp_fee_mode || s.mp_fee_mode;
const fmtPct = (p) => `${String(Math.round(Number(p || 0) * 100) / 100).replace('.', ',')}%`;
/**
 * Comissão sobre o valor da venda (inscrições + produtos − descontos), sem a taxa de serviço.
 * Conta só com inteiros (percentual em centésimos de ponto), com meio centavo arredondado para cima:
 * 0,35% de R$ 110,00 = 38,5 centavos → 39 (em ponto flutuante daria 38,4999… → 38).
 */
function commissionCents(o, pct) {
  const base = Math.max(0, Math.round(Number(o.subtotal_cents || 0) - Number(o.discount_cents || 0)));
  const bp = Math.round((Number(pct) || 0) * 100); // 10,25% → 1025
  return Math.floor((base * bp + 5000) / 10000); // base × bp cabe com folga em 2^53
}
/** round(x × kept ÷ gross) só com inteiros (BigInt), meio para cima. */
const share = (x, kept, gross) => (gross ? Number((2n * BigInt(Math.round(x)) * BigInt(kept) + BigInt(gross)) / (2n * BigInt(gross))) : 0);
/** Parte da plataforma num pedido: taxa de serviço (paga pelo atleta ou absorvida) + comissão. */
const platformShare = (o) => (o.fee_cents || 0) + (o.organizer_fee_cents || 0) + (o.platform_fee_cents || 0);

/** Congela no pedido recém-criado o modelo e o percentual vigentes. */
async function freezeOrder(orderId) {
  const o = await db.one('SELECT o.*, e.org_id FROM orders o JOIN events e ON e.id=o.event_id WHERE o.id=?', orderId);
  const org = await db.one('SELECT * FROM organizations WHERE id=?', o.org_id);
  const s = await settings(); const pct = feePercent(org, s);
  await db.run('UPDATE orders SET receiver_model=?, platform_fee_percent=?, platform_fee_cents=? WHERE id=?', effectiveModel(org, s), pct, commissionCents(o, pct), o.id);
}

// ---------- Contas próprias do organizador ----------
// O organizador NÃO define endereços nem escopos: a API e o token vêm só das sugestões do banco
// escolhido (pixBank.PRESETS). Assim ninguém faz o servidor chamar um endereço interno ou arbitrário (SSRF).
const ORG_PIX_EXCLUDED = new Set(['base_url', 'token_url', 'scopes']);
const PIX_FIELDS = () => integrations.byId.pix_bank.fields.filter((f) => !ORG_PIX_EXCLUDED.has(f.name));
const PIX_BLANK = { bank: '', env: 'sandbox', baseUrl: '', tokenUrl: '', scopes: '', clientId: '', clientSecret: '', certType: 'pem', cert: '', key: '', pfx: '', pfxPass: '', pixKey: '', account: '', appKey: '' };
/** Configuração do Pix no banco do organizador (mesma estrutura da integração da plataforma) ou null. */
function orgPixConfig(org) {
  const raw = unseal(org?.pix_bank);
  if (!raw) return null;
  const v = openValues(raw); const pb = { ...PIX_BLANK, presetOnly: true };
  for (const f of PIX_FIELDS()) { const x = v[f.name]; if (x != null && x !== '') pb[f.target.split('.')[1]] = x; }
  return pb;
}
/** disabled | unverified | test | live — só "test"/"live" aparecem para o atleta (cobrança de teste confirmada). */
function orgPixMode(org, pb = orgPixConfig(org)) {
  if (!config.pixBankConfigured(pb)) return 'disabled';
  const v = json(org.pix_bank_verified, null);
  if (!v || v.fp !== config.pixBankFingerprint(pb)) return 'unverified';
  return pb.env === 'production' ? 'live' : 'test';
}
function orgPixFormState(org) {
  const raw = unseal(org.pix_bank) || {};
  const v = openValues(raw); const pb = orgPixConfig(org) || PIX_BLANK;
  return PIX_FIELDS().map((f) => (['secret', 'file'].includes(f.type)
    ? { ...f, isSet: !!v[f.name], fromEnv: false, savedSet: !!raw[f.name], unreadable: !!raw[f.name] && v[f.name] == null }
    : { ...f, value: v[f.name] ?? '', effective: pb[f.target.split('.')[1]], fromEnv: false }));
}
async function saveOrgPix(org, body, files, req) {
  const cur = unseal(org.pix_bank) || {};
  for (const k of ORG_PIX_EXCLUDED) delete cur[k]; // endereços gravados por versões antigas são descartados
  const next = mergeFields(PIX_FIELDS(), body, files, cur);
  await db.run('UPDATE organizations SET pix_bank=? WHERE id=?', seal(next), org.id);
  // Auditoria sem dados bancários nem segredos: só o banco, o ambiente e o que está preenchido
  await audit(req, 'org.pix_bank_updated', { orgId: org.id, entity: 'organization', entityId: org.id, detail: { bank: next.bank || '', env: next.env || '', filled: PIX_FIELDS().filter((f) => next[f.name]).map((f) => f.name), files_sent: Object.keys(files) } });
  return await db.one('SELECT * FROM organizations WHERE id=?', org.id);
}

/** Meios de pagamento nas contas do próprio organizador, prontos para cobrar. */
async function ownMethods(org) {
  const payments = require('./payments');
  const out = [];
  const mpOauth = require('./mpOauth');
  if (mpOauth.ready()) {
    const c = await mpOauth.credentials(org);
    if (c) out.push({ key: 'mercadopago', ...payments.METHODS.mercadopago, mode: c.mode, account: 'org_mp' });
  }
  const pm = orgPixMode(org);
  if (pm === 'test' || pm === 'live') out.push({ key: 'pix_bank', ...payments.METHODS.pix_bank, mode: pm, account: 'org_pix' });
  return out;
}

/**
 * Meios oferecidos ao atleta num evento da organização.
 * Pedido com modelo congelado usa o modelo dele (a mudança só vale para vendas novas).
 * blocked: null | 'undecided' | 'own_account_missing' | 'none'
 */
async function checkoutOptions(org, order = null) {
  const payments = require('./payments');
  const s = await settings();
  const model = order?.receiver_model || effectiveModel(org, s);
  const pct = order?.platform_fee_percent ?? feePercent(org, s);
  if (model === 'organizer') {
    const own = await ownMethods(org);
    return { model, pct, methods: own, blocked: own.length ? null : 'own_account_missing' };
  }
  const platform = payments.availableMethods().map((m) => ({ ...m, account: 'platform' }));
  if (model === 'platform') return { model, pct, methods: platform, blocked: platform.length ? null : 'none' };
  // Ainda não escolheu: só testes e demonstração; nada de cobrança real
  const safe = platform.filter((m) => m.mode !== 'live');
  return { model: null, pct, methods: safe, blocked: safe.length ? null : platform.length ? 'undecided' : 'none' };
}
/** Recebimento pronto para vender: modelo escolhido e ao menos um meio disponível. */
async function isReady(org) { const o = await checkoutOptions(org); return !!o.model && o.methods.length > 0; }

/** Na criação da cobrança: grava a conta de destino e completa os termos (se o pedido ainda não tinha modelo). */
async function applyCheckout(order, opt, m) {
  const pct = order.platform_fee_percent ?? opt.pct;
  const fee = order.platform_fee_percent != null ? order.platform_fee_cents : commissionCents(order, pct);
  await db.run('UPDATE orders SET receiver_model=?, receiver_account=?, platform_fee_percent=?, platform_fee_cents=?, updated_at=? WHERE id=?', opt.model || null, m.account, pct, fee, nowIso(), order.id);
  return await db.one('SELECT * FROM orders WHERE id=?', order.id);
}
/** Valor a reter automaticamente no Mercado Pago do organizador (0 = só informar). */
async function retainCents(order, org) {
  const s = await settings();
  return feeMode(org, s) === 'retain' ? Math.min(order.total_cents, platformShare(order)) : 0;
}
/** Conta que deveria receber o pagamento deste pedido: 'platform' ou 'org:<id>'. */
async function expectedAccount(order) {
  if (!['org_mp', 'org_pix'].includes(order.receiver_account)) return 'platform';
  const ev = await db.one('SELECT org_id FROM events WHERE id=?', order.event_id);
  return `org:${ev.org_id}`;
}

// ---------- Dados de repasse (modelo "Na conta da plataforma") ----------
const PIX_KEY_TYPES = { cnpj: 'CNPJ', cpf: 'CPF', email: 'E-mail', phone: 'Telefone', random: 'Chave aleatória' };
const ACCOUNT_TYPES = { corrente: 'Conta corrente', poupanca: 'Conta poupança', pagamento: 'Conta de pagamento' };
/** CPF (organização pessoa física) ou CNPJ da própria organização: o repasse só vai para conta dela. */
const orgDoc = (org) => digits(org?.person_type === 'pf' ? org?.cpf : org?.cnpj);
function parsePayout(b, org = null) {
  const kind = b.kind === 'bank' ? 'bank' : 'pix';
  const holder_name = String(b.holder_name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const holder_doc = digits(b.holder_doc);
  if (holder_name.length < 3) throw new UserError('Informe o nome do titular da conta.');
  if (!isCpf(holder_doc) && !isCnpj(holder_doc)) throw new UserError('CPF ou CNPJ do titular inválido.');
  const own = orgDoc(org);
  if (own && holder_doc !== own) throw new UserError(`A conta de repasse precisa ser da própria organização: o titular deve ser o ${own.length === 14 ? 'CNPJ' : 'CPF'} ${maskDoc(own)} cadastrado. Conta de terceiros não é aceita.`);
  const out = { kind, holder_name, holder_doc };
  if (kind === 'pix') {
    const t = PIX_KEY_TYPES[b.pix_key_type] ? b.pix_key_type : null;
    let k = String(b.pix_key || '').trim().slice(0, 140);
    if (!t || !k) throw new UserError('Informe o tipo e a chave Pix para o repasse.');
    if (['cpf', 'cnpj', 'phone'].includes(t)) k = digits(k);
    const ok = { cpf: isCpf(k), cnpj: isCnpj(k), email: isEmail(k), phone: k.length >= 10 && k.length <= 13, random: /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(k) }[t];
    if (!ok) throw new UserError(`Chave Pix inválida para o tipo ${PIX_KEY_TYPES[t]}.`);
    Object.assign(out, { pix_key_type: t, pix_key: k });
  } else {
    const bank = String(b.bank || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const branch = String(b.branch || '').replace(/[^\dXx-]/g, '').slice(0, 10);
    const account = String(b.account_number || '').replace(/[^\dXx-]/g, '').slice(0, 20);
    if (!bank || !branch || !account) throw new UserError('Informe banco, agência e conta para o repasse.');
    Object.assign(out, { bank, branch, account_number: account, account_type: ACCOUNT_TYPES[b.account_type] ? b.account_type : 'corrente' });
  }
  return out;
}
async function savePayoutAccount(org, b, req) {
  const acc = parsePayout(b, org);
  const before = payoutAccount(org);
  await db.run('UPDATE organizations SET payout_account=?, payout_account_at=? WHERE id=?', seal(acc), nowIso(), org.id);
  await audit(req, 'org.payout_account_updated', { orgId: org.id, entity: 'organization', entityId: org.id, detail: { kind: acc.kind, first: !before } });
  // Aviso ao responsável a cada alteração (com os dados mascarados): troca indevida aparece na hora
  const owner = await db.one("SELECT u.email FROM org_members m JOIN users u ON u.id=m.user_id WHERE m.org_id=? AND m.role='owner'", org.id);
  if (owner) await sendMail(owner.email, `Dados de repasse ${before ? 'alterados' : 'cadastrados'} — ${org.trade_name || org.legal_name}`, `Os dados para repasse de ${org.trade_name || org.legal_name} foram ${before ? 'alterados' : 'cadastrados'} em ${fmtDateShort(nowIso())}.\n\nNovo destino: ${describePayout(acc)}\n\nSe não foi você, troque sua senha e corrija os dados em ${config.baseUrl}/organizador/recebimentos#repasse.`);
}
/** Dados de repasse alterados há menos de 7 dias (a administração confere antes de transferir). */
const payoutRecentlyChanged = (org) => !!org?.payout_account_at && Date.now() - new Date(org.payout_account_at).getTime() < 7 * 864e5;
const payoutAccount = (org) => unseal(org?.payout_account);
const maskDoc = (d) => (String(d).length === 14 ? `**.***.***/${d.slice(8, 12)}-${d.slice(12)}` : maskCpf(d));
function maskKey(t, k) {
  if (t === 'email') return k.replace(/^(.).*(@.*)$/, '$1***$2');
  if (t === 'phone') return `(**) *****-${k.slice(-4)}`;
  if (t === 'cpf' || t === 'cnpj') return maskDoc(k);
  return `${k.slice(0, 4)}…${k.slice(-4)}`;
}
/** Texto do destino do repasse; masked=true para o organizador, completo só para a administração. */
function describePayout(a, { masked = true } = {}) {
  if (!a) return null;
  const doc = masked ? maskDoc(a.holder_doc) : a.holder_doc;
  const dest = a.kind === 'pix'
    ? `Pix (${PIX_KEY_TYPES[a.pix_key_type]}): ${masked ? maskKey(a.pix_key_type, a.pix_key) : a.pix_key}`
    : `${a.bank} · agência ${a.branch} · ${ACCOUNT_TYPES[a.account_type]} ${masked ? `••••${String(a.account_number).replace(/[^\dXx]/g, '').slice(-3)}` : a.account_number}`;
  return `${dest} · Titular: ${a.holder_name} (${String(a.holder_doc).length === 14 ? 'CNPJ' : 'CPF'} ${doc})`;
}

// ---------- Extrato ----------
// Onde o dinheiro caiu: na conta do organizador (Mercado Pago conectado ou Pix dele) ou na da plataforma
const HOLDER = "(CASE WHEN o.receiver_account IN ('org_mp','org_pix') THEN 'organizer' ELSE 'platform' END)";
const SOLD = "('paid','partially_refunded','refunded')";
// Pagamento que confirmou o pedido foi com dinheiro real? (1 real · 0 teste/demonstração · NULL anterior à classificação)
const LIVE = "(SELECT x.live FROM payments x WHERE x.order_id=o.id AND x.status IN ('approved','refunded') ORDER BY x.id DESC LIMIT 1)";
/**
 * Natureza da venda:
 *  - real: pagamento real, com forma de recebimento registrada → entra nos totais e nos repasses;
 *  - test: cobrança de teste/demonstração (simulador, sandbox, homologação) → aparece à parte, nunca é repassada;
 *  - legacy: venda anterior aos recebimentos por organização (sem conta registrada ou sem a classificação
 *    real/teste) → acerto feito fora do extrato, fora dos totais e dos repasses.
 */
const natureOf = (r) => (Number(r.live) === 0 && r.live != null ? 'test' : !r.receiver_account || r.live == null ? 'legacy' : 'real');
function compute(r, s) {
  const gross = Number(r.total_cents); const refunded = Math.min(gross, Number(r.refunded_cents || 0)); const kept = gross - refunded;
  // reembolsos reduzem taxa de serviço e comissão na mesma proporção (conta só com inteiros)
  const service = share(Number(r.fee_cents || 0) + Number(r.organizer_fee_cents || 0), kept, gross);
  const commission = share(Number(r.platform_fee_cents || 0), kept, gross);
  const gateway = r.gateway_fee_cents == null ? null : Number(r.gateway_fee_cents);
  const platform = service + commission;
  const retained = Number(r.retained_cents || 0);
  const net = kept - (gateway || 0) - platform;
  const nature = natureOf(r);
  const expected = r.holder === 'platform' && nature === 'real' && s.payout_days != null && r.start_utc ? new Date(new Date(r.start_utc).getTime() + s.payout_days * 864e5).toISOString() : null;
  // Repassado e reembolsado depois: a diferença entre o líquido repassado e o atual volta para a plataforma
  const settled = r.payout_net_cents == null ? null : Number(r.payout_net_cents);
  const adjust = r.holder === 'platform' && r.payout_id && settled != null ? Math.max(0, settled - net) : 0;
  let state;
  if (nature !== 'real') state = nature;
  else if (r.holder === 'platform') state = r.payout_id ? (adjust > 0 ? 'adjust' : 'paid') : 'pending';
  else state = platform === 0 ? 'nothing' : retained >= platform ? 'retained' : 'due';
  const real = nature === 'real';
  return { ...r, nature, gross, refunded, kept, service, commission, gateway, platform, retained, net, expected, state, adjust,
    payout_cents: real && r.holder === 'platform' && !r.payout_id ? net : 0,
    paid_out: real && r.holder === 'platform' && r.payout_id ? (settled ?? net) : 0,
    due_to_platform: !real ? 0 : r.holder === 'organizer' ? Math.max(0, platform - retained) : adjust };
}
const TOTAL_KEYS = ['gross', 'refunded', 'gateway', 'service', 'commission', 'platform', 'retained', 'net', 'payout_cents', 'paid_out', 'due_to_platform'];
/** Totais só das vendas reais; as de teste e as anteriores ficam contadas à parte. */
function totalsOf(rows) {
  const real = rows.filter((x) => x.nature === 'real');
  const t = Object.fromEntries(TOTAL_KEYS.map((k) => [k, real.reduce((a, x) => a + (Number(x[k]) || 0), 0)]));
  for (const n of ['test', 'legacy']) { const list = rows.filter((x) => x.nature === n); t[`${n}_count`] = list.length; t[`${n}_gross`] = list.reduce((a, x) => a + x.gross, 0); }
  t.count = real.length;
  return t;
}
/**
 * Pedidos vendidos de uma organização com valores calculados (sem limite de linhas: os totais e o CSV
 * precisam de todas; a tela mostra as mais recentes).
 * from/to: ISO UTC (data do pagamento); holder: 'platform' | 'organizer';
 * pendingOnly: repasse ainda não feito — só vendas reais, com conta registrada, na conta da plataforma.
 */
async function statement({ orgId, from, to, eventIds, ids, holder, pendingOnly = false, payoutId } = {}) {
  const where = ['e.org_id=?', `o.status IN ${SOLD}`, 'o.total_cents>0']; const p = [orgId];
  if (from) { where.push('o.paid_at>=?'); p.push(from); }
  if (to) { where.push('o.paid_at<?'); p.push(to); }
  for (const [list, col] of [[eventIds, 'o.event_id'], [ids, 'o.id']]) {
    if (!list) continue;
    if (!list.length) return { rows: [], totals: totalsOf([]) };
    where.push(`${col} IN (${list.map(() => '?').join(',')})`); p.push(...list.map(Number));
  }
  if (holder || pendingOnly) { where.push(`${HOLDER}=?`); p.push(pendingOnly ? 'platform' : holder); }
  if (pendingOnly) where.push('o.payout_id IS NULL', 'o.receiver_account IS NOT NULL', `${LIVE}=1`);
  if (payoutId) { where.push('o.payout_id=?'); p.push(payoutId); }
  const rows = await db.all(`SELECT o.id, o.code, o.kind, o.status, o.total_cents, o.subtotal_cents, o.discount_cents, o.fee_cents, o.organizer_fee_cents,
      o.platform_fee_percent, o.platform_fee_cents, o.receiver_model, o.receiver_account, o.paid_at, o.payout_id, o.payout_net_cents, ${HOLDER} holder,
      e.id event_id, e.name event_name, e.start_utc, e.timezone, py.paid_on payout_paid_on, ${LIVE} live,
      COALESCE((SELECT SUM(x.refunded_cents) FROM payments x WHERE x.order_id=o.id),0) refunded_cents,
      (SELECT SUM(x.fee_cents) FROM payments x WHERE x.order_id=o.id AND x.status IN ('approved','refunded')) gateway_fee_cents,
      COALESCE((SELECT SUM(x.marketplace_fee_cents) FROM payments x WHERE x.order_id=o.id AND x.status IN ('approved','refunded')),0) retained_cents,
      (SELECT x.method FROM payments x WHERE x.order_id=o.id AND x.status IN ('approved','refunded') ORDER BY x.id DESC LIMIT 1) method,
      (SELECT x.provider FROM payments x WHERE x.order_id=o.id AND x.status IN ('approved','refunded') ORDER BY x.id DESC LIMIT 1) provider
    FROM orders o JOIN events e ON e.id=o.event_id LEFT JOIN payouts py ON py.id=o.payout_id
    WHERE ${where.join(' AND ')} ORDER BY o.paid_at DESC, o.id DESC`, ...p);
  const s = await settings();
  const out = rows.map((r) => compute(r, s));
  return { rows: out, totals: totalsOf(out) };
}
/** Período do filtro (datas de Brasília, inclusive): { de, ate } da tela → { from, to } em UTC. */
function period(q = {}) {
  const ok = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) && !Number.isNaN(Date.parse(d)) ? String(d) : '');
  const de = ok(q.de), ate = ok(q.ate);
  const next = (d) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
  return { de, ate, from: de ? zonedToUtc(`${de}T00:00`) : null, to: ate ? zonedToUtc(`${next(ate)}T00:00`) : null };
}
const STATE_LABEL = { pending: ['Repasse pendente', 'warn'], paid: ['Repassado', 'ok'], adjust: ['Reembolso ou taxa depois do repasse: valor a devolver à plataforma', 'warn'], due: ['Devido à plataforma', 'warn'], retained: ['Retido automaticamente', 'ok'], nothing: ['Sem valor devido', 'muted'],
  test: ['Teste — sem valor real', 'muted'], legacy: ['Venda anterior ao extrato — acerto à parte', 'muted'] };
const PROVIDER_LABEL = { mercadopago: 'Mercado Pago', pix_bank: 'Pix no banco', paypal: 'PayPal', picpay: 'PicPay', simulator: 'Simulador (demonstração)' };
const holderLabel = (h) => (h === 'organizer' ? 'Conta do organizador' : 'Conta da plataforma');
const money = (c) => (Number(c || 0) / 100).toFixed(2).replace('.', ',');
/** Colunas do CSV do extrato (toCsv). */
const CSV_COLUMNS = [
  { label: 'Pago em', value: (x) => (x.paid_at ? fmtDateShort(x.paid_at) : '') },
  { label: 'Pedido', key: 'code' },
  { label: 'Evento', key: 'event_name' },
  { label: 'Onde caiu o dinheiro', value: (x) => holderLabel(x.holder) },
  { label: 'Meio', value: (x) => PROVIDER_LABEL[x.provider] || x.provider || '' },
  { label: 'Valor pago', value: (x) => money(x.gross) },
  { label: 'Reembolsos', value: (x) => money(x.refunded) },
  { label: 'Taxa do meio de pagamento', value: (x) => (x.gateway == null ? 'não informada' : money(x.gateway)) },
  { label: 'Taxa de serviço', value: (x) => money(x.service) },
  { label: 'Comissão (%)', value: (x) => String(x.platform_fee_percent ?? 0).replace('.', ',') },
  { label: 'Comissão', value: (x) => money(x.commission) },
  { label: 'Total da plataforma', value: (x) => money(x.platform) },
  { label: 'Retido automaticamente', value: (x) => money(x.retained) },
  { label: 'Devido à plataforma', value: (x) => money(x.due_to_platform) },
  { label: 'Líquido do organizador', value: (x) => money(x.net) },
  { label: 'Repasse previsto', value: (x) => (x.holder !== 'platform' || x.nature !== 'real' ? '' : x.expected ? fmtDateShort(x.expected) : 'a combinar') },
  { label: 'Situação', value: (x) => `${STATE_LABEL[x.state][0]}${x.state === 'paid' && x.payout_paid_on ? ` em ${x.payout_paid_on.split('-').reverse().join('/')}` : ''}` },
];

// ---------- Repasses (administração) ----------
/** Pendências de repasse por organização (dinheiro na conta da plataforma ainda não repassado). */
async function pendingByOrg({ from, to } = {}) {
  const orgs = await db.all(`SELECT DISTINCT e.org_id FROM orders o JOIN events e ON e.id=o.event_id WHERE o.status IN ${SOLD} AND o.total_cents>0 AND o.payout_id IS NULL AND o.receiver_account IS NOT NULL AND ${HOLDER}='platform' AND ${LIVE}=1`);
  const out = [];
  for (const { org_id: orgId } of orgs) {
    const st = await statement({ orgId, from, to, pendingOnly: true });
    if (!st.rows.length) continue;
    const org = await db.one('SELECT id, trade_name, legal_name, payout_account, payout_account_at FROM organizations WHERE id=?', orgId);
    const exp = st.rows.map((x) => x.expected).filter(Boolean).sort()[0] || null;
    out.push({ org, count: st.rows.length, totals: st.totals, expected: exp, hasAccount: !!org.payout_account, accountChanged: payoutRecentlyChanged(org) });
  }
  return out.sort((a, b) => String(a.expected || '9').localeCompare(String(b.expected || '9')));
}
/**
 * Marca como repassados os pedidos que a administração viu na tela. expectedNet/expectedCount são os
 * valores mostrados no formulário: se um reembolso ou a taxa do meio de pagamento mudou o líquido
 * nesse meio-tempo, nada é registrado (o valor transferido precisa ser o mesmo do registro).
 */
async function markPayout({ org, ids, paidOn, file, note, req, expectedNet, expectedCount }) {
  const { checkFile, store } = require('./guards');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(paidOn || '')) || Number.isNaN(Date.parse(paidOn))) throw new UserError('Informe a data em que o repasse foi feito.');
  if (paidOn > new Date(Date.now() + 864e5).toISOString().slice(0, 10)) throw new UserError('A data do repasse não pode estar no futuro.');
  const list = [...new Set([].concat(ids || []).flatMap((x) => String(x).split(',')).map(Number).filter((n) => n > 0))];
  if (!list.length) throw new UserError('Nenhum pedido selecionado para o repasse.');
  const expNet = String(expectedNet ?? '').trim() === '' ? NaN : Number(expectedNet);
  if (!Number.isInteger(expNet)) throw new UserError('Valor do repasse ausente no formulário. Recarregue a página e confira antes de registrar.');
  const f = checkFile(file, ['application/pdf', 'image/png', 'image/jpeg'], 'Comprovante');
  if (!f) throw new UserError('Envie o comprovante do repasse (PDF, PNG ou JPG).');
  const payout = await db.tx(async () => {
    const st = await statement({ orgId: org.id, ids: list, pendingOnly: true });
    if (st.rows.length !== list.length) throw new UserError('Alguns pedidos já foram repassados, não são vendas reais ou não pertencem a esta organização. Recarregue a página e confira.');
    const t = st.totals;
    if (t.net !== expNet || (expectedCount != null && String(expectedCount) !== '' && Number(expectedCount) !== st.rows.length)) {
      throw new UserError(`Os valores mudaram desde que a página foi aberta (reembolso ou taxa do meio de pagamento): o líquido agora é ${brl(t.net)}, e não ${brl(expNet)}. Confira o novo valor antes de registrar o repasse.`);
    }
    const key = store(f, { isPrivate: true });
    const id = Number((await db.run('INSERT INTO payouts(org_id,orders_count,gross_cents,refunded_cents,gateway_fee_cents,platform_cents,net_cents,paid_on,receipt_key,receipt_name,receipt_mime,note,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      org.id, st.rows.length, t.gross, t.refunded, t.gateway, t.platform, t.net, paidOn, key, String(f.originalname || 'comprovante').slice(0, 120), f.mimetype, String(note || '').trim().slice(0, 500) || null, req.user.id)).lastInsertRowid);
    // Cada pedido guarda o líquido repassado: um reembolso depois do repasse vira valor a devolver (acerto)
    for (const x of st.rows) {
      const up = await db.run('UPDATE orders SET payout_id=?, payout_net_cents=? WHERE id=? AND payout_id IS NULL', id, x.net, x.id);
      if (up.changes !== 1) throw new UserError('Os pedidos mudaram durante o registro. Recarregue a página.');
    }
    return await db.one('SELECT * FROM payouts WHERE id=?', id);
  });
  await audit(req, 'admin.payout_marked', { orgId: org.id, entity: 'payout', entityId: payout.id, detail: { orders: list.length, net_cents: payout.net_cents, paid_on: paidOn } });
  const owner = await db.one("SELECT u.email FROM org_members m JOIN users u ON u.id=m.user_id WHERE m.org_id=? AND m.role='owner'", org.id);
  if (owner) await sendMail(owner.email, `Repasse realizado — ${brl(payout.net_cents)}`, `Olá! A plataforma registrou o repasse de ${brl(payout.net_cents)} para ${org.trade_name || org.legal_name}, feito em ${paidOn.split('-').reverse().join('/')}, referente a ${payout.orders_count} pedido(s).\n\nVendas: ${brl(payout.gross_cents)} · Reembolsos: ${brl(payout.refunded_cents)} · Taxas do meio de pagamento: ${brl(payout.gateway_fee_cents)} · Taxa de serviço e comissão: ${brl(payout.platform_cents)}.\n\nExtrato e comprovante: ${config.baseUrl}/organizador/recebimentos/extrato`);
  return payout;
}

module.exports = {
  MODELS, MODELS_ADMIN, DEFAULTS, ATHLETE_BLOCKED, BLOCK_TEXT, blockText, PIX_KEY_TYPES, ACCOUNT_TYPES, STATE_LABEL, PROVIDER_LABEL, CSV_COLUMNS,
  settings, saveSettings, saveOrgTerms, init, effectiveModel, feePercent, feeMode, fmtPct, commissionCents, platformShare, freezeOrder,
  orgPixConfig, orgPixMode, orgPixFormState, saveOrgPix, ownMethods, checkoutOptions, isReady, applyCheckout, retainCents, expectedAccount,
  orgDoc, maskDoc, parsePayout, savePayoutAccount, payoutAccount, payoutRecentlyChanged, describePayout, statement, period, holderLabel, pendingByOrg, markPayout,
};
