'use strict';
/**
 * Estatísticas de acesso próprias, sem cookies e sem dados pessoais.
 * - Conta visualizações de páginas (GET que devolve HTML com sucesso), fora das áreas técnicas e da administração.
 * - "Visitante" = código anônimo do dia: HMAC(segredo do servidor + data) de IP + navegador. O código muda todo dia
 *   e não pode ser revertido para o IP; nada é gravado que identifique a pessoa (LGPD).
 * - Robôs conhecidos (buscadores, prévias de link, monitoramento) não entram.
 * - Retenção: 400 dias (limpeza automática uma vez por dia).
 */
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');

const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|telegram|discord|skype|embedly|quora|pinterest|vkshare|bingpreview|lighthouse|pagespeed|headless|phantom|curl|wget|python-requests|axios|node-fetch|go-http|java\/|okhttp|monitor|uptime|pingdom|statuscake/i;
const SKIP = /^\/(static|media|webhooks|api|admin|dev|sw\.js|manifest\.webmanifest|favicon|robots\.txt|sitemap|l\/)/;
const RETENTION_DAYS = 400;

/**
 * A tabela page_views vem da migração 018 (src/db.js), aplicada ao abrir o banco. Antes ela era criada aqui, na
 * hora; a migração usa os mesmos comandos com "IF NOT EXISTS", então a produção (que já tinha a tabela) migra sem
 * erro. Isto só garante que o banco foi aberto (e migrado) antes de usar a tabela.
 */
const ensureTable = () => db.open();

const secret = () => String(process.env.SETTINGS_ENCRYPTION_KEY || process.env.SESSION_SECRET || 'iararun-analytics');
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }); // AAAA-MM-DD no horário de Brasília
function visitorCode(ip, ua, day) {
  const daySalt = crypto.createHmac('sha256', secret()).update(`analytics:${day}`).digest();
  return crypto.createHmac('sha256', daySalt).update(`${ip}|${ua}`).digest('base64url').slice(0, 22);
}
function areaOf(path) {
  if (path.startsWith('/organizador')) return 'organizador';
  if (path.startsWith('/minha-conta')) return 'atleta';
  if (path.startsWith('/e/') || path === '/eventos') return 'eventos';
  if (path === '/') return 'inicio';
  if (/^\/(entrar|cadastro|recuperar-acesso)/.test(path)) return 'acesso';
  return 'outras';
}
function refHost(req) {
  const r = req.get('referer');
  if (!r) return null;
  try {
    const h = new URL(r).hostname.toLowerCase().replace(/^www\./, '');
    const own = (() => { try { return new URL(config.baseUrl).hostname.replace(/^www\./, ''); } catch { return ''; } })();
    if (!h || h === own || h.endsWith('.' + own) || h === 'localhost') return null;
    return h.slice(0, 120);
  } catch { return null; }
}

/**
 * Endereço que fica gravado: números e códigos viram marcadores, para a visita não ficar ligada a uma inscrição, um
 * ingresso, um pedido ou um evento do painel (ex.: /minha-conta/ingressos/123 → /minha-conta/ingressos/:id,
 * /k/<código do QR> → /k/:codigo, /pedido/P1A2B3 → /pedido/:codigo). Páginas públicas de evento (/e/<nome>) ficam iguais.
 */
const TOKENISH = /^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_-]{16,}$/;
function cleanPath(p) {
  const parts = String(p || '/').slice(0, 200).split('/');
  if ((parts[1] === 'k' || parts[1] === 'pedido') && parts.length > 2) parts[2] = ':codigo'; // QR Code do ingresso e código do pedido
  const priv = ['minha-conta', 'organizador', 'contexto'].includes(parts[1]); // áreas da conta: qualquer código também
  return parts.map((s, i) => (/^\d+$/.test(s) ? ':id' : priv && i > 1 && TOKENISH.test(s) ? ':codigo' : s)).join('/');
}
/**
 * Só conta navegações de verdade: pedidos feitos por scripts ou pelo app instalado em segundo plano (ex.: o service
 * worker guardando os ingressos para uso sem internet) não são visitas.
 */
function isNavigation(req) {
  if (req.get('x-ticket-prefetch')) return false;
  const mode = req.get('sec-fetch-mode');
  return !mode || mode === 'navigate';
}

let lastPrune = '';
async function record(req) {
  const day = today();
  const ua = String(req.get('user-agent') || '');
  const path = cleanPath(req.path);
  const slug = (/^\/e\/([^/]+)/.exec(path) || [])[1] || null;
  await ensureTable();
  await db.run('INSERT INTO page_views(day,path,area,event_slug,visitor,ref_host,device) VALUES(?,?,?,?,?,?,?)',
    day, path, areaOf(path), slug, visitorCode(req.ip || '', ua, day), refHost(req), /mobi|android|iphone|ipad|ipod/i.test(ua) ? 'celular' : 'computador');
  if (lastPrune !== day) { lastPrune = day; await db.run(`DELETE FROM page_views WHERE day < (CURRENT_DATE - INTERVAL '${RETENTION_DAYS} days')`); }
}

/** Middleware: registra a visualização depois que a resposta HTML foi enviada (não atrasa a página). */
function middleware(req, res, next) {
  if (req.method !== 'GET' || SKIP.test(req.path) || config.isTest) return next();
  const ua = String(req.get('user-agent') || '');
  if (!ua || BOT.test(ua) || !isNavigation(req)) return next();
  res.on('finish', () => {
    if (res.statusCode !== 200 || !/text\/html/.test(String(res.get('content-type') || ''))) return;
    db.detached(() => { record(req).catch((e) => console.error('[visitas]', e.message)); });
  });
  next();
}

/** Resumo para a administração. days = período (1 = hoje). */
async function summary(days) {
  await ensureTable();
  const d = Math.max(1, Math.min(400, Number(days) || 30));
  const since = `CURRENT_DATE - INTERVAL '${d - 1} days'`;
  const one = async (sql) => (await db.one(sql)) || {};
  const tot = await one(`SELECT COUNT(*)::int views, COUNT(DISTINCT (day, visitor))::int visitors FROM page_views WHERE day >= ${since}`);
  const today_ = await one('SELECT COUNT(*)::int views, COUNT(DISTINCT visitor)::int visitors FROM page_views WHERE day = CURRENT_DATE');
  const byDay = await db.all(`SELECT to_char(g.dia,'YYYY-MM-DD') AS dia, COALESCE(v.views,0)::int AS views, COALESCE(v.visitors,0)::int AS visitors
    FROM generate_series((${since})::timestamp, CURRENT_DATE::timestamp, INTERVAL '1 day') AS g(dia)
    LEFT JOIN (SELECT pv.day AS dia, COUNT(*) AS views, COUNT(DISTINCT pv.visitor) AS visitors FROM page_views pv WHERE pv.day >= ${since} GROUP BY pv.day) v ON v.dia = g.dia::date ORDER BY g.dia`);
  const pages = await db.all(`SELECT path, COUNT(*)::int views, COUNT(DISTINCT (day, visitor))::int visitors FROM page_views WHERE day >= ${since} GROUP BY path ORDER BY views DESC LIMIT 15`);
  const events = await db.all(`SELECT p.event_slug slug, e.name, COUNT(*)::int views, COUNT(DISTINCT (p.day, p.visitor))::int visitors FROM page_views p LEFT JOIN events e ON e.slug = p.event_slug
    WHERE p.day >= ${since} AND p.event_slug IS NOT NULL GROUP BY p.event_slug, e.name ORDER BY views DESC LIMIT 10`);
  const refs = await db.all(`SELECT ref_host host, COUNT(DISTINCT (day, visitor))::int visitors FROM page_views WHERE day >= ${since} AND ref_host IS NOT NULL GROUP BY ref_host ORDER BY visitors DESC LIMIT 10`);
  const devices = await db.all(`SELECT device, COUNT(DISTINCT (day, visitor))::int visitors FROM page_views WHERE day >= ${since} GROUP BY device ORDER BY visitors DESC`);
  const areas = await db.all(`SELECT area, COUNT(*)::int views FROM page_views WHERE day >= ${since} GROUP BY area ORDER BY views DESC`);
  return { days: d, total: tot, today: today_, byDay, pages, events, refs, devices, areas };
}

module.exports = { middleware, summary, visitorCode, ensureTable, cleanPath, isNavigation, BOT };
