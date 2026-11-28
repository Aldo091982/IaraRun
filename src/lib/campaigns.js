'use strict';
/**
 * Campanhas do organizador: divulgação PROMOCIONAL de um evento por e-mail, WhatsApp ou SMS.
 *
 * - Público por segmentos (inscritos confirmados do evento, com filtros por modalidade, sexo e situação do
 *   kit; atletas de eventos anteriores da MESMA organização, só para quem tem acesso a todos os eventos
 *   dela; quem favoritou o evento), deduplicado e SÓ com quem autorizou divulgação (users.marketing_opt_in = 1)
 *   e, no WhatsApp/SMS, também a divulgação por esse canal (notify_prefs.marketing_whatsapp / .marketing_sms,
 *   consentimento próprio, separado dos avisos sobre inscrições). Nunca sai da plataforma lista de contatos
 *   para o organizador.
 * - Conteúdo com variáveis seguras ({nome}, {evento}, {data}, {link}), trocadas numa única passada (o valor
 *   de uma variável nunca é interpretado de novo). {link} é o link curto próprio da campanha (share_links
 *   com utm_source=campanha e utm_campaign=<id>), que mede cliques e inscrições confirmadas.
 * - Rodapé obrigatório (colocado pelo servidor) com a identificação do organizador e o descadastro de um
 *   clique (token HMAC); e-mails levam List-Unsubscribe e List-Unsubscribe-Post (RFC 8058).
 * - Moderação: com "Campanhas de organizadores precisam de aprovação" (padrão), só sai depois de aprovada
 *   pela administração (/admin/campanhas). A decisão vale para a versão que a administração viu (version) e
 *   o nome e a data do evento ficam congelados ao enviar para análise (vars_snapshot).
 * - Só organização ativa (verificada) envia campanhas e testes; campanhas de organização suspensa são
 *   canceladas no envio. "Enviar teste para mim" vai só para e-mail confirmado ou telefone confirmado por
 *   código, com limite diário por organização.
 * - Envio em lotes pela fila existente (outbox / message_log) com limite diário por organização (horário
 *   de Brasília), agendamento opcional (processDue, chamado periodicamente por src/server.js) e
 *   cancelamento. Consentimento conferido ao montar a lista, de novo ao entrar na fila e na hora do envio
 *   (src/lib/delivery.js).
 * - Fora de produção nada sai de verdade: tudo fica registrado como "local" na caixa de saída.
 */
const crypto = require('node:crypto');
const db = require('../db');
const config = require('../config');
const share = require('./share');
const { audit, recordConsent, DEFAULT_SETTINGS } = require('./core');
const { json, nowIso, fmtDate, zonedToUtc, maskEmail, UserError } = require('./util');
const { toE164 } = require('./delivery');
const { fmtCnpj, isEmail } = require('./docs');

const appName = () => require('../views/layout').APP_NAME;

const CHANNELS = { email: 'E-mail', whatsapp: 'WhatsApp', sms: 'SMS' };
const CHANNELS_IN = { email: 'e-mail', whatsapp: 'WhatsApp', sms: 'SMS' }; // no meio da frase ("por e-mail")
const STATUS = {
  draft: ['Rascunho', 'muted'],
  pending_approval: ['Aguardando aprovação da plataforma', 'warn'],
  approved: ['Aprovada — pronta para enviar', 'info'],
  scheduled: ['Agendada', 'info'],
  sending: ['Enviando', 'info'],
  sent: ['Concluída', 'ok'],
  rejected: ['Recusada', 'danger'],
  cancelled: ['Cancelada', 'muted'],
};
const RECIPIENT_STATUS = { pending: ['Aguardando a vez', 'muted'], queued: ['Na fila de envio', 'info'], local: ['Registrada (não enviada: fora de produção)', 'warn'], sent: ['Enviada', 'ok'], failed: ['Falhou', 'danger'], cancelled: ['Cancelada', 'muted'] };
const EDITABLE = ['draft', 'rejected'];
const CANCELLABLE = ['draft', 'rejected', 'pending_approval', 'approved', 'scheduled', 'sending'];
const BACK_TO_DRAFT = ['pending_approval', 'approved', 'scheduled'];
const VARS = { nome: 'primeiro nome de quem recebe', evento: 'nome do evento', data: 'data do evento', link: 'link curto da campanha, que conta cliques e inscrições' };
const LIMITS = { name: 80, subject: 150, email: 6000, whatsapp: 1000, sms: 320 };
const SEGMENTS = { confirmed: 'Inscritos confirmados deste evento', past: 'Atletas de eventos anteriores da organização', favorites: 'Pessoas que favoritaram este evento' };
const GENDERS = { F: 'Feminino', M: 'Masculino' };
const KIT = { picked: 'Kit já retirado', not_picked: 'Kit ainda não retirado' };
const EXCLUDED = {
  no_marketing: 'sem autorização para receber divulgação',
  no_channel: 'sem autorização para receber divulgação por este canal',
  no_contact: 'sem e-mail confirmado ou telefone válido (ou conta inativa)',
  duplicate: 'repetidas (mesmo e-mail ou telefone em mais de uma conta), contadas uma vez',
};
const BATCH = 200; // destinatários por campanha a cada rodada do agendamento
const MAX_TESTS_PER_DAY = 10; // envios de teste por organização por dia, somando todas as campanhas
const ORG_INACTIVE = 'Campanhas e envios de teste ficam disponíveis depois que a plataforma verificar e ativar a sua organização.';
const PAST_SCOPE = 'O público "Atletas de eventos anteriores da organização" só pode ser usado por quem tem acesso a todos os eventos da organização.';
/** Quem tem acesso a todos os eventos da organização (dono ou membro sem restrição de evento) pode usar o público "past". */
const canUsePast = (member) => !!member && (member.role === 'owner' || !member.eventIds);
const TZ = 'America/Sao_Paulo';

// ---------- dependências injetáveis (testes) ----------
const deps = { live: null };
/** Para testes: { live: true|false|null } força (ou volta ao padrão) o envio real. */
function setDeps(d = {}) { if ('live' in d) deps.live = d.live; }
/** Envio real só em produção. Fora dela tudo fica registrado na caixa de saída local. */
const liveSending = () => (deps.live != null ? !!deps.live : config.isProd);

// ---------- configuração (Administração › Parâmetros) ----------
const requireApproval = async () => (await db.setting('campaigns_require_approval', DEFAULT_SETTINGS.campaigns_require_approval)) !== false;
async function dailyLimit() {
  const n = Number(await db.setting('campaign_daily_limit', DEFAULT_SETTINGS.campaign_daily_limit));
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_SETTINGS.campaign_daily_limit;
}
function dayStartIso(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now).map((x) => [x.type, x.value]));
  return zonedToUtc(`${p.year}-${p.month}-${p.day}T00:00`, TZ);
}
/** Envios de teste da organização hoje (todas as campanhas, e-mail e WhatsApp/SMS). */
async function testsToday(orgId, now = new Date()) {
  const since = dayStartIso(now);
  const r = await db.one(`SELECT (SELECT COUNT(*) FROM outbox o JOIN campaigns c ON c.id=o.campaign_id WHERE c.org_id=? AND o.category='campaign_test' AND o.created_at>=?)
    + (SELECT COUNT(*) FROM message_log m JOIN campaigns c ON c.id=m.campaign_id WHERE c.org_id=? AND m.category='campaign_test' AND m.created_at>=?) n`, orgId, since, orgId, since);
  return Number(r?.n || 0);
}
/** Mensagens de campanha da organização que entraram na fila hoje, testes incluídos (base do limite diário). */
async function usedToday(orgId, now = new Date()) {
  const r = await db.one('SELECT COUNT(*) n FROM campaign_recipients r JOIN campaigns c ON c.id=r.campaign_id WHERE c.org_id=? AND r.queued_at>=?', orgId, dayStartIso(now));
  return Number(r?.n || 0) + await testsToday(orgId, now);
}

// ---------- provedores ----------
function providerReady(channel) {
  if (channel === 'email') return config.mail.mode === 'smtp';
  return config.messaging.mode === 'twilio' && !!(channel === 'whatsapp' ? config.messaging.whatsappFrom : config.messaging.smsFrom);
}
/** null = pode enviar; texto = por que não pode. Fora de produção nunca bloqueia (nada sai de verdade). */
function sendBlocker(channel) {
  if (!liveSending() || providerReady(channel)) return null;
  return channel === 'email' ? 'O envio de e-mail ainda não foi configurado pela administração da plataforma.' : `O envio por ${CHANNELS[channel]} ainda não foi configurado pela administração da plataforma.`;
}

// ---------- público ----------
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim(); // \s inclui quebras de linha e separadores Unicode
const list = (v) => [].concat(v ?? []).flatMap((s) => String(s).split(',')).map((s) => s.trim()).filter(Boolean);
/** Público a partir do formulário (segmentos seg_*, modalidades, sexo, kit). */
function parseAudience(b, modIds = []) {
  const ids = modIds.map(Number);
  return {
    segments: Object.keys(SEGMENTS).filter((k) => b[`seg_${k}`] && b[`seg_${k}`] !== '0'),
    modalities: [...new Set(list(b.modalidades).map(Number).filter((id) => ids.includes(id)))],
    gender: GENDERS[b.sexo] ? String(b.sexo) : '',
    kit: KIT[b.kit] ? String(b.kit) : '',
  };
}
/** Público gravado na campanha, normalizado. */
function audienceOf(c) {
  const a = typeof c.audience === 'string' ? json(c.audience, {}) : c.audience || {};
  return {
    segments: (Array.isArray(a.segments) ? a.segments : []).filter((s) => SEGMENTS[s]),
    modalities: (Array.isArray(a.modalities) ? a.modalities : []).map(Number).filter(Number.isFinite),
    gender: GENDERS[a.gender] ? a.gender : '',
    kit: KIT[a.kit] ? a.kit : '',
  };
}
function describeAudience(a, mods = []) {
  const parts = [];
  if (a.segments.includes('confirmed')) {
    const f = [];
    if (a.modalities.length) f.push(mods.filter((m) => a.modalities.includes(Number(m.id))).map((m) => m.name).join(', ') || 'modalidades removidas');
    if (a.gender) f.push(`sexo ${GENDERS[a.gender].toLowerCase()}`);
    if (a.kit) f.push(KIT[a.kit].toLowerCase());
    parts.push(`${SEGMENTS.confirmed}${f.length ? ` (${f.join(' · ')})` : ''}`);
  }
  if (a.segments.includes('past')) parts.push(SEGMENTS.past);
  if (a.segments.includes('favorites')) parts.push(SEGMENTS.favorites);
  return parts.join('; ') || 'Nenhum público escolhido';
}
/** Contas candidatas (antes do consentimento), já sem repetição de conta. */
async function candidates(ev, a) {
  const q = []; const p = [];
  if (a.segments.includes('confirmed')) {
    const w = ['g.event_id=?', "g.status='confirmed'"]; p.push(ev.id);
    if (a.modalities.length) { w.push(`g.modality_id IN (${a.modalities.map(() => '?').join(',')})`); p.push(...a.modalities); }
    if (a.gender) { w.push('g.gender=?'); p.push(a.gender); }
    if (a.kit === 'picked') w.push('EXISTS (SELECT 1 FROM kit_pickups k WHERE k.registration_id=g.id)');
    if (a.kit === 'not_picked') w.push('NOT EXISTS (SELECT 1 FROM kit_pickups k WHERE k.registration_id=g.id)');
    q.push(`SELECT COALESCE(g.user_id, g.buyer_user_id) uid FROM registrations g WHERE ${w.join(' AND ')}`);
  }
  if (a.segments.includes('past')) {
    q.push(`SELECT COALESCE(g.user_id, g.buyer_user_id) uid FROM registrations g JOIN events e ON e.id=g.event_id
      WHERE e.org_id=? AND e.id<>? AND g.status='confirmed' AND (e.status='completed' OR e.start_utc<?)`);
    p.push(ev.org_id, ev.id, nowIso());
  }
  if (a.segments.includes('favorites')) { q.push('SELECT f.user_id uid FROM favorites f WHERE f.event_id=?'); p.push(ev.id); }
  if (!q.length) return [];
  return db.all(`SELECT u.id, u.name, u.email, u.phone, u.email_verified_at, u.marketing_opt_in, u.notify_prefs, u.status FROM users u WHERE u.id IN (${q.join(' UNION ')}) ORDER BY u.id`, ...p);
}
/** Motivo de exclusão (chave de EXCLUDED) ou null se a pessoa pode receber pelo canal. */
function exclusion(u, channel) {
  if (!u || u.status !== 'active') return 'no_contact';
  if (Number(u.marketing_opt_in) !== 1) return 'no_marketing';
  if (channel === 'email') return u.email && u.email_verified_at ? null : 'no_contact';
  if (json(u.notify_prefs, {})[`marketing_${channel}`] !== true) return 'no_channel'; // divulgação por WhatsApp/SMS: consentimento próprio
  return toE164(u.phone) ? null : 'no_contact';
}
const destinationOf = (u, channel) => (channel === 'email' ? String(u.email || '').toLowerCase() : toE164(u.phone));
const maskPhone = (p) => String(p || '').replace(/^(\+\d{2})(\d{2})\d+(\d{4})$/, '$1 $2 •••• $3');
const maskDest = (channel, dest) => (channel === 'email' ? maskEmail(dest) : maskPhone(dest));
/** Público efetivo agora: { total, count, eligible: [user], excluded: { motivo: n }, unauthorized }. */
async function audience(ev, c) {
  const rows = await candidates(ev, audienceOf(c));
  const out = { total: rows.length, eligible: [], excluded: Object.fromEntries(Object.keys(EXCLUDED).map((k) => [k, 0])) };
  const seen = new Set();
  for (const u of rows) {
    const why = exclusion(u, c.channel);
    if (why) { out.excluded[why]++; continue; }
    const dest = destinationOf(u, c.channel);
    if (seen.has(dest)) { out.excluded.duplicate++; continue; }
    seen.add(dest); out.eligible.push(u);
  }
  out.count = out.eligible.length;
  out.unauthorized = out.excluded.no_marketing + out.excluded.no_channel;
  return out;
}

// ---------- conteúdo ----------
const VAR_RE = /\{\s*(nome|evento|data|link)\s*\}/gi;
/** Texto como gravado: quebras de linha normalizadas e {{variavel}} (formato do agente de divulgação) vira {variavel}. */
const normText = (s, max = 10000) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/\{\{\s*([\p{L}\w]+)\s*\}\}/gu, '{$1}').trim().slice(0, max);
/** Variáveis {x} usadas no texto que não existem. */
function unknownVars(text) {
  return [...new Set([...String(text || '').matchAll(/\{\s*([^{}\n]{1,40}?)\s*\}/g)].map((m) => m[1]).filter((v) => !VARS[v.toLowerCase()]))];
}
/** Troca as variáveis numa única passada: o valor de uma variável nunca é lido de novo como variável. */
const fill = (text, vars) => String(text || '').replace(VAR_RE, (_, k) => String(vars[k.toLowerCase()] ?? ''));
/** Primeiro nome só com letras (sem HTML, endereços ou outras variáveis). */
function firstName(name) {
  const parts = String(name || '').normalize('NFC').trim().split(/\s+/).filter((x) => !/^\[?demo\]?$/i.test(x));
  const n = (parts[0] || '').replace(/[^\p{L}\p{M}'’-]/gu, '').replace(/^['’-]+|['’-]+$/g, '').slice(0, 30);
  return n || 'atleta';
}
/** Corta um texto (ex.: gerado por IA) para caber no limite do canal, mantendo {link} no final. */
function fitText(t, max) {
  const s = String(t || '');
  if (s.length <= max) return s;
  const plain = s.split(/\{\s*link\s*\}/i).join(' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const room = max - ' {link}'.length - 1;
  const cut = plain.slice(0, room); const sp = cut.lastIndexOf(' ');
  return `${(sp > room * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,.;:!?-]+$/, '')}… {link}`;
}
const orgName = (org) => org?.trade_name || org?.legal_name || 'Organizador';
/** Nome e data do evento como estão agora (congelados ao enviar para análise ou confirmar o envio). */
const snapshotVars = (ev) => JSON.stringify({ evento: ev.name, data: fmtDate(ev.start_utc, ev.timezone) });
/**
 * Dados fixos de uma campanha para montar as mensagens. Fora do rascunho, {evento} e {data} vêm do que foi
 * congelado na análise (vars_snapshot): mudar o nome ou a data do evento depois não muda o texto aprovado.
 */
async function context(c, ev, org) {
  const link = c.share_link_id ? await db.one('SELECT * FROM share_links WHERE id=?', c.share_link_id) : null;
  const snap = !EDITABLE.includes(c.status) ? json(c.vars_snapshot, null) : null;
  return { ev, org, url: link ? share.shortUrl(link) : `${config.baseUrl}/e/${ev.slug}`, eventName: snap?.evento ?? ev.name, date: snap?.data ?? fmtDate(ev.start_utc, ev.timezone) };
}
/** Versão do conteúdo que a administração analisa: muda a cada edição, volta para rascunho ou novo envio. */
const version = (c) => crypto.createHash('sha256').update(JSON.stringify([c.id, c.updated_at || '', c.channel, c.subject || '', c.body || '', c.audience || '', c.vars_snapshot || ''])).digest('base64url').slice(0, 22);
function footer(channel, ctx, unsubUrl) {
  const who = `${orgName(ctx.org)}${ctx.org?.person_type !== 'pf' && ctx.org?.cnpj ? ` (CNPJ ${fmtCnpj(ctx.org.cnpj)})` : ''}`;
  if (channel !== 'email') return `${who}, via ${appName()}. Não quer mais receber? ${unsubUrl}`;
  return ['—',
    `Enviada por ${who}, organizador de ${ctx.eventName ?? ctx.ev.name}, pela ${appName()}.`,
    isEmail(ctx.org?.support_email) ? `Contato do organizador: ${ctx.org.support_email}` : null,
    `Você recebe esta mensagem porque autorizou receber divulgação de eventos na ${appName()}.`,
    `Para não receber mais divulgações (um clique): ${unsubUrl}`].filter(Boolean).join('\n');
}
/**
 * Mensagem final para um destinatário: { subject, body, headers, unsub }.
 * mode: 'real' (destinatário de verdade) · 'test' (envio de teste para quem pediu) · 'preview' (tela).
 * Em teste e prévia, o link de descadastro leva a uma página explicativa (não descadastra ninguém).
 */
function render(c, ctx, user, { mode = 'real' } = {}) {
  const test = mode === 'test';
  const vars = { nome: firstName(user?.name), evento: ctx.eventName ?? ctx.ev.name, data: ctx.date, link: ctx.url };
  const unsub = mode === 'real' ? unsubscribeUrl(user.id, c.id) : `${config.baseUrl}/descadastro?teste=1`;
  const subject = c.channel === 'email' ? oneLine(fill(c.subject, vars)).slice(0, LIMITS.subject) : null;
  const body = `${normText(fill(c.body, vars), 12000)}\n\n${footer(c.channel, ctx, unsub)}`;
  const headers = c.channel === 'email' ? { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click', ...(isEmail(ctx.org?.support_email) ? { 'Reply-To': ctx.org.support_email } : {}) } : null;
  return { subject: subject != null && test ? `[TESTE] ${subject}` : subject, body, headers, unsub };
}

// ---------- descadastro de um clique (token HMAC, sem validade: a pessoa pode usar o link a qualquer tempo) ----------
const tokenKey = () => crypto.createHash('sha256').update(`${process.env.UNSUBSCRIBE_SECRET || config.sessionSecret}:descadastro-campanhas`).digest();
const sign = (uid, cid) => crypto.createHmac('sha256', tokenKey()).update(`unsub:${uid}:${cid}`).digest('base64url').slice(0, 22);
const unsubscribeToken = (uid, cid) => `${uid}.${cid}.${sign(uid, cid)}`;
const unsubscribeUrl = (uid, cid) => `${config.baseUrl}/descadastro?t=${unsubscribeToken(uid, cid)}`;
/** { userId, campaignId } ou null (formato inválido ou assinatura adulterada). */
function verifyToken(t) {
  const m = /^([1-9]\d{0,14})\.([1-9]\d{0,14})\.([A-Za-z0-9_-]{22})$/.exec(String(t || ''));
  if (!m) return null;
  const exp = Buffer.from(sign(m[1], m[2])); const got = Buffer.from(m[3]);
  if (exp.length !== got.length || !crypto.timingSafeEqual(exp, got)) return null;
  return { userId: Number(m[1]), campaignId: Number(m[2]) };
}
/** Desliga a divulgação da pessoa e cancela o que ainda não saiu. null se o token não vale. */
async function unsubscribe(t, req) {
  const v = verifyToken(t);
  if (!v) return null;
  const u = await db.one('SELECT id, email, marketing_opt_in FROM users WHERE id=?', v.userId);
  if (!u) return null;
  const changed = Number(u.marketing_opt_in) === 1;
  await db.tx(async () => {
    if (changed) {
      await db.run('UPDATE users SET marketing_opt_in=0 WHERE id=?', u.id);
      await recordConsent(req, u.id, 'marketing_revoked', 'unsubscribe_link');
    }
    await db.run('UPDATE campaign_recipients SET unsubscribed_at=COALESCE(unsubscribed_at, ?) WHERE campaign_id=? AND user_id=?', nowIso(), v.campaignId, u.id);
    await db.run("UPDATE campaign_recipients SET status='cancelled', error='descadastrado' WHERE user_id=? AND status='pending'", u.id);
    await db.run("UPDATE outbox SET status='cancelled', error='descadastrado' WHERE to_email=? AND category='marketing' AND status IN ('queued','retry')", u.email);
    await db.run("UPDATE message_log SET status='cancelled', error='descadastrado' WHERE user_id=? AND category='marketing' AND status='queued'", u.id);
  });
  await syncStatuses();
  const c = await db.one('SELECT org_id FROM campaigns WHERE id=?', v.campaignId);
  await audit(req, 'marketing.unsubscribed', { userId: u.id, orgId: c?.org_id ?? null, entity: 'campaign', entityId: v.campaignId, detail: { via: req?.body?.['List-Unsubscribe'] === 'One-Click' ? 'one_click_header' : 'link', changed } });
  return { user: u, changed, campaignId: v.campaignId };
}

// ---------- validação ----------
/** Lê o formulário do organizador. */
function readForm(b, modIds) {
  return {
    name: oneLine(b.name).slice(0, 200),
    channel: CHANNELS[b.channel] ? String(b.channel) : '',
    subject: oneLine(normText(b.subject, 400)),
    body: normText(b.body),
    audience: parseAudience(b, modIds),
  };
}
/** Erros do conteúdo. strict = para enviar (tudo obrigatório); sem strict = para salvar rascunho. */
function validate(d, { strict = false } = {}) {
  const errs = [];
  if (!d.name) errs.push('Dê um nome à campanha (aparece só para a sua equipe e a administração).');
  else if (d.name.length > LIMITS.name) errs.push(`O nome da campanha passou de ${LIMITS.name} caracteres.`);
  if (!CHANNELS[d.channel]) { errs.push('Escolha o canal: e-mail, WhatsApp ou SMS.'); return errs; }
  if (d.channel === 'email' && strict && !d.subject) errs.push('Informe o assunto do e-mail.');
  if (d.channel === 'email' && d.subject.length > LIMITS.subject) errs.push(`O assunto passou de ${LIMITS.subject} caracteres (tem ${d.subject.length}).`);
  if (strict && !d.body) errs.push('Escreva a mensagem.');
  const max = LIMITS[d.channel];
  if (d.body.length > max) errs.push(`A mensagem passou do limite de ${max} caracteres para ${CHANNELS[d.channel]} (tem ${d.body.length}). O rodapé com o descadastro é colocado à parte.`);
  const unk = unknownVars(`${d.channel === 'email' ? d.subject : ''}\n${d.body}`);
  if (unk.length) errs.push(`Variável desconhecida: ${unk.map((v) => `{${v}}`).join(', ')}. Use apenas {nome}, {evento}, {data} e {link}.`);
  if (strict && !audienceOf(d).segments.length) errs.push('Escolha ao menos um público.');
  return errs;
}

// ---------- criação e envio ----------
async function create(ev, org, d, userId, { aiGenerated = false } = {}) {
  return db.tx(async () => {
    const id = Number((await db.run('INSERT INTO campaigns(org_id,event_id,name,channel,subject,body,audience,ai_generated,created_by,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      org.id, ev.id, d.name, d.channel, d.channel === 'email' ? d.subject : null, d.body, JSON.stringify(d.audience), aiGenerated ? 1 : 0, userId, nowIso())).lastInsertRowid);
    const link = await share.createLink(ev, { label: `Campanha: ${d.name}`, utm_source: 'campanha', utm_medium: d.channel, utm_campaign: String(id) }, userId);
    await db.run('UPDATE campaigns SET share_link_id=? WHERE id=?', link.id, id);
    return id;
  });
}
/** Registro na fila existente: e-mail na outbox, WhatsApp/SMS no message_log. Fora de produção fica "local". */
async function enqueue(c, { userId, toEmail, toPhone, msg, category, live }) {
  const status = live ? 'queued' : 'local';
  if (c.channel === 'email') {
    const r = await db.run('INSERT INTO outbox(to_email,subject,body,category,status,headers,campaign_id) VALUES(?,?,?,?,?,?,?)', toEmail, msg.subject, msg.body, category, status, msg.headers ? JSON.stringify(msg.headers) : null, c.id);
    return { outboxId: Number(r.lastInsertRowid) };
  }
  const r = await db.run('INSERT INTO message_log(user_id,channel,to_phone,body,category,status,campaign_id) VALUES(?,?,?,?,?,?,?)', userId ?? null, c.channel, toPhone, msg.body.slice(0, 1500), category, status, c.id);
  return { messageId: Number(r.lastInsertRowid) };
}
/** Telefone do perfil confirmado por código (users.phone_verified igual ao telefone atual, em E.164). */
const phoneVerified = (u) => !!u?.phone_verified && u.phone_verified === toE164(u.phone);
/**
 * "Enviar teste para mim": só para quem está logado, não conta como destinatário nem nas métricas.
 * Só organização ativa; e-mail só se confirmado; WhatsApp/SMS de verdade só para telefone confirmado por código
 * (fora de produção nada sai e o teste fica só registrado); limite diário por organização (todas as campanhas).
 */
async function sendTest(c, ev, org, user) {
  if (org?.status !== 'active') throw new UserError(ORG_INACTIVE, 403);
  if (await testsToday(org.id) >= MAX_TESTS_PER_DAY) throw new UserError(`Limite de ${MAX_TESTS_PER_DAY} envios de teste por dia para a organização (somando todas as campanhas). Tente amanhã.`);
  const errs = validate({ ...c, subject: c.subject || '', body: c.body || '' }, { strict: false });
  if (!c.body) errs.push('Escreva a mensagem antes de enviar o teste.');
  if (errs.length) throw new UserError(errs.join(' '));
  const live = liveSending();
  if (c.channel === 'email' && !user.email_verified_at) throw new UserError('Confirme o seu e-mail (link enviado no cadastro; você pode pedir outro em Minha conta) para receber o teste.');
  const phone = c.channel === 'email' ? null : toE164(user.phone);
  if (c.channel !== 'email' && !phone) throw new UserError('Cadastre seu telefone em Minha conta › Perfil para receber o teste por WhatsApp ou SMS.');
  if (c.channel !== 'email' && live && !phoneVerified(user)) throw new UserError('Confirme o seu telefone em Minha conta › Perfil (código por SMS ou WhatsApp) para receber o teste por WhatsApp ou SMS.');
  const blocker = sendBlocker(c.channel);
  if (blocker) throw new UserError(blocker);
  const msg = render(c, await context(c, ev, org), user, { mode: 'test' });
  if (c.channel !== 'email') msg.body = `[TESTE] ${msg.body}`;
  await enqueue(c, { userId: null, toEmail: user.email, toPhone: phone, msg, category: 'campaign_test', live });
  if (live) require('./delivery').kick();
  return { live, to: c.channel === 'email' ? maskEmail(user.email) : maskPhone(phone) };
}
const orgStatus = async (orgId) => (await db.one('SELECT status FROM organizations WHERE id=?', orgId))?.status;
/**
 * Agendada e na hora: monta a lista (consentimento de agora) e passa a "enviando".
 * A linha da campanha fica travada (FOR UPDATE) até o fim: "voltar para rascunho" ou editar no meio espera e,
 * depois, não encontra mais a campanha agendada; e a passagem para "enviando" só vale se ela ainda estava agendada.
 */
async function startSending(id, now = new Date()) {
  return db.tx(async () => {
    const c = await db.one("SELECT * FROM campaigns WHERE id=? AND status='scheduled' AND scheduled_at<=? FOR UPDATE", id, now.toISOString());
    if (!c) return null;
    const ev = await db.one('SELECT * FROM events WHERE id=?', c.event_id);
    if (!ev || ev.status !== 'published') {
      await db.run("UPDATE campaigns SET status='cancelled', note=?, cancelled_at=?, updated_at=? WHERE id=? AND status='scheduled'", 'Cancelada automaticamente: o evento não estava mais com inscrições abertas na hora do envio.', nowIso(), nowIso(), c.id);
      await audit(null, 'campaign.cancelled', { orgId: c.org_id, entity: 'campaign', entityId: c.id, detail: { reason: 'event_not_published', event_status: ev?.status } });
      return null;
    }
    const os = await orgStatus(c.org_id);
    if (os !== 'active') {
      await db.run("UPDATE campaigns SET status='cancelled', note=?, cancelled_at=?, updated_at=? WHERE id=? AND status='scheduled'", 'Cancelada automaticamente: a organização não estava ativa na plataforma na hora do envio.', nowIso(), nowIso(), c.id);
      await audit(null, 'campaign.cancelled', { orgId: c.org_id, entity: 'campaign', entityId: c.id, detail: { reason: 'org_not_active', org_status: os } });
      return null;
    }
    const aud = await audience(ev, c);
    const rows = aud.eligible;
    for (let i = 0; i < rows.length; i += 300) {
      const part = rows.slice(i, i + 300);
      await db.run(`INSERT INTO campaign_recipients(campaign_id,user_id,channel,destination) VALUES ${part.map(() => '(?,?,?,?)').join(',')} ON CONFLICT DO NOTHING RETURNING id`,
        ...part.flatMap((u) => [c.id, u.id, c.channel, maskDest(c.channel, destinationOf(u, c.channel))]));
    }
    const live = liveSending();
    const up = await db.run("UPDATE campaigns SET status='sending', started_at=?, live=?, note=NULL, updated_at=? WHERE id=? AND status='scheduled'", nowIso(), live ? 1 : 0, nowIso(), c.id);
    if (!up.changes) throw new Error('a campanha deixou de estar agendada durante a montagem da lista'); // desfaz os destinatários
    await audit(null, 'campaign.sending_started', { orgId: c.org_id, entity: 'campaign', entityId: c.id, detail: { recipients: aud.count, excluded: aud.excluded, live } });
    return aud.count;
  });
}
const NOTE_LIMIT = 'Limite diário de envios da organização atingido: o restante continua amanhã, a partir de 0h (horário de Brasília).';
/** Interrompe o restante de uma campanha em envio (o que não saiu não sai mais), com nota e auditoria. */
async function interrupt(c, { error, note, reason, detail = {} }) {
  await db.run("UPDATE campaign_recipients SET status='cancelled', error=? WHERE campaign_id=? AND status='pending'", error, c.id);
  await db.run("UPDATE outbox SET status='cancelled', error=? WHERE campaign_id=? AND category='marketing' AND status IN ('queued','retry')", error, c.id);
  await db.run("UPDATE message_log SET status='cancelled', error=? WHERE campaign_id=? AND category='marketing' AND status='queued'", error, c.id);
  await db.run("UPDATE campaigns SET status='cancelled', cancelled_at=?, note=?, updated_at=? WHERE id=? AND status='sending'", nowIso(), note, nowIso(), c.id);
  await audit(null, 'campaign.interrupted', { orgId: c.org_id, entity: 'campaign', entityId: c.id, detail: { reason, ...detail } });
}
const EXCLUSION_ERROR = { no_marketing: 'autorização de divulgação retirada', no_channel: 'autorização do canal retirada', no_contact: 'sem e-mail confirmado ou telefone válido' };
/**
 * Um lote de uma campanha em envio, respeitando o limite diário. Devolve quantas mensagens entraram na fila.
 * Não enfileira um lote novo enquanto o anterior ainda está na fila (os avisos transacionais passam na frente).
 */
async function queueBatch(id, now = new Date()) {
  return db.tx(async () => {
    const c = await db.one("SELECT * FROM campaigns WHERE id=? AND status='sending' FOR UPDATE", id);
    if (!c) return 0;
    const live = Number(c.live) === 1;
    const pending = Number((await db.one("SELECT COUNT(*) n FROM campaign_recipients WHERE campaign_id=? AND status='pending'", c.id)).n);
    if (!pending) return 0;
    const ev = await db.one('SELECT * FROM events WHERE id=?', c.event_id);
    if (!ev || ev.status !== 'published') { // evento cancelado ou encerrado no meio do envio: o restante não sai
      await interrupt(c, { error: 'evento sem inscrições abertas', note: 'Envio interrompido automaticamente: o evento deixou de estar com inscrições abertas.', reason: 'event_not_published', detail: { event_status: ev?.status } });
      return 0;
    }
    const org = await db.one('SELECT * FROM organizations WHERE id=?', c.org_id);
    if (org?.status !== 'active') { // organização suspensa (ou de novo em verificação) no meio do envio: o restante não sai
      await interrupt(c, { error: 'organização não ativa', note: 'Envio interrompido automaticamente: a organização deixou de estar ativa na plataforma.', reason: 'org_not_active', detail: { org_status: org?.status } });
      return 0;
    }
    if (live && Number((await db.one("SELECT COUNT(*) n FROM campaign_recipients WHERE campaign_id=? AND status='queued'", c.id)).n) >= BATCH) return 0; // lote anterior ainda na fila
    if (live && !providerReady(c.channel)) {
      await db.run('UPDATE campaigns SET note=? WHERE id=?', `Envio pausado: ${sendBlocker(c.channel) || 'provedor indisponível.'} Assim que for configurado, o envio continua.`, c.id);
      return 0;
    }
    const room = Math.max(0, (await dailyLimit()) - (await usedToday(c.org_id, now)));
    if (!room) { await db.run('UPDATE campaigns SET note=? WHERE id=?', NOTE_LIMIT, c.id); return 0; }
    const rows = await db.all("SELECT r.id rid, u.* FROM campaign_recipients r JOIN users u ON u.id=r.user_id WHERE r.campaign_id=? AND r.status='pending' ORDER BY r.id LIMIT ?", c.id, Math.min(room, BATCH));
    const ctx = await context(c, ev, org);
    const at = now.toISOString();
    let n = 0;
    for (const u of rows) {
      const why = exclusion(u, c.channel); // consentimento de novo ao entrar na fila
      if (why) { await db.run("UPDATE campaign_recipients SET status='cancelled', error=? WHERE id=?", EXCLUSION_ERROR[why], u.rid); continue; }
      const q = await enqueue(c, { userId: u.id, toEmail: u.email, toPhone: toE164(u.phone), msg: render(c, ctx, u), category: 'marketing', live });
      await db.run('UPDATE campaign_recipients SET status=?, queued_at=?, outbox_id=?, message_id=? WHERE id=?', live ? 'queued' : 'local', at, q.outboxId ?? null, q.messageId ?? null, u.rid);
      n++;
    }
    const left = Number((await db.one("SELECT COUNT(*) n FROM campaign_recipients WHERE campaign_id=? AND status='pending'", c.id)).n);
    await db.run('UPDATE campaigns SET note=? WHERE id=?', left && n >= room ? NOTE_LIMIT : null, c.id);
    return n;
  });
}
/** Situação final dos destinatários a partir da fila (enviada, falhou, cancelada). */
async function syncStatuses() {
  await db.run(`UPDATE campaign_recipients r SET status=o.status, error=o.error, sent_at=o.sent_at FROM outbox o
    WHERE r.outbox_id=o.id AND r.status='queued' AND o.status IN ('sent','failed','cancelled')`);
  await db.run(`UPDATE campaign_recipients r SET status=m.status, error=m.error, sent_at=m.sent_at FROM message_log m
    WHERE r.message_id=m.id AND r.status='queued' AND m.status IN ('sent','failed','cancelled')`);
}
async function finish() {
  const done = await db.all(`UPDATE campaigns c SET status='sent', finished_at=?, note=NULL, updated_at=? WHERE status='sending'
    AND NOT EXISTS (SELECT 1 FROM campaign_recipients r WHERE r.campaign_id=c.id AND r.status IN ('pending','queued')) RETURNING id, org_id, share_link_id`, nowIso(), nowIso());
  for (const c of done) await audit(null, 'campaign.finished', { orgId: c.org_id, entity: 'campaign', entityId: c.id, detail: await metrics(c) });
}
let running = false;
/** Agendamento periódico (src/server.js): inicia as agendadas que chegaram na hora e envia os lotes. */
async function processDue({ now = new Date() } = {}) {
  if (running) return { skipped: true };
  running = true; let queued = 0;
  try {
    for (const d of await db.all("SELECT id FROM campaigns WHERE status='scheduled' AND scheduled_at<=? ORDER BY scheduled_at, id LIMIT 20", now.toISOString())) {
      try { await startSending(d.id, now); } catch (e) { console.error('[campanhas] início do envio', d.id, e.message); }
    }
    await syncStatuses();
    for (const s of await db.all("SELECT id, live FROM campaigns WHERE status='sending' ORDER BY started_at, id LIMIT 50")) {
      try { const n = await queueBatch(s.id, now); if (Number(s.live) === 1) queued += n; } catch (e) { console.error('[campanhas] lote', s.id, e.message); }
    }
    await syncStatuses();
    await finish();
  } finally { running = false; }
  if (queued) require('./delivery').kick();
  return { queued };
}
/** Processa logo após a requisição (fora da transação dela). Nos testes, chamado diretamente. */
function kick() {
  if (config.isTest && !process.env.CAMPAIGNS_IN_TESTS) return;
  db.detached(() => { setTimeout(() => { processDue().catch((e) => console.error('[campanhas]', e.message)); }, 500).unref(); });
}
/** Interrompe/cancela: o que ainda não saiu não sai mais. */
async function cancel(c, userId) {
  await db.tx(async () => {
    await db.run("UPDATE campaign_recipients SET status='cancelled', error='envio interrompido' WHERE campaign_id=? AND status='pending'", c.id);
    await db.run("UPDATE outbox SET status='cancelled', error='envio interrompido' WHERE campaign_id=? AND category='marketing' AND status IN ('queued','retry')", c.id);
    await db.run("UPDATE message_log SET status='cancelled', error='envio interrompido' WHERE campaign_id=? AND category='marketing' AND status='queued'", c.id);
    const up = await db.run(`UPDATE campaigns SET status='cancelled', cancelled_by=?, cancelled_at=?, note=NULL, updated_at=? WHERE id=? AND status IN (${CANCELLABLE.map(() => '?').join(',')})`, userId, nowIso(), nowIso(), c.id, ...CANCELLABLE);
    if (!up.changes) throw new UserError('Esta campanha não pode mais ser cancelada.');
  });
  await syncStatuses();
}

// ---------- métricas ----------
async function metrics(c) {
  const r = await db.one(`SELECT COUNT(*) total, COUNT(*) FILTER (WHERE status='pending') pending, COUNT(*) FILTER (WHERE status='queued') queued,
    COUNT(*) FILTER (WHERE status='local') local, COUNT(*) FILTER (WHERE status='sent') sent, COUNT(*) FILTER (WHERE status='failed') failed,
    COUNT(*) FILTER (WHERE status='cancelled') cancelled, COUNT(*) FILTER (WHERE unsubscribed_at IS NOT NULL) unsubscribed FROM campaign_recipients WHERE campaign_id=?`, c.id);
  const sl = c.share_link_id ? await db.one(`SELECT l.clicks, (SELECT COUNT(*) FROM registrations g JOIN orders o ON o.id=g.order_id WHERE o.share_link_id=l.id AND g.status='confirmed') regs
    FROM share_links l WHERE l.id=?`, c.share_link_id) : null;
  return { ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v) || 0])), clicks: Number(sl?.clicks || 0), registrations: Number(sl?.regs || 0) };
}

module.exports = {
  CHANNELS, CHANNELS_IN, STATUS, RECIPIENT_STATUS, EDITABLE, CANCELLABLE, BACK_TO_DRAFT, VARS, LIMITS, SEGMENTS, GENDERS, KIT, EXCLUDED, TZ, MAX_TESTS_PER_DAY, ORG_INACTIVE, PAST_SCOPE,
  setDeps, liveSending, requireApproval, dailyLimit, usedToday, testsToday, dayStartIso, providerReady, sendBlocker, canUsePast, phoneVerified, snapshotVars, version,
  parseAudience, audienceOf, describeAudience, audience, exclusion,
  normText, unknownVars, fill, firstName, fitText, orgName, context, footer, render, oneLine, maskPhone,
  unsubscribeToken, unsubscribeUrl, verifyToken, unsubscribe,
  readForm, validate, create, sendTest, startSending, queueBatch, syncStatuses, processDue, kick, cancel, metrics,
};
