'use strict';
/**
 * Saúde do servidor (Administração › Saúde do servidor).
 * - Processador, memória e disco são da MÁQUINA inteira (inclui outros programas do servidor), lidos do
 *   Linux (/proc) com reserva no módulo os do Node (Windows/macOS no desenvolvimento).
 * - Mede a cada 10 s (só em memória) e grava 1 linha por minuto em server_health, guardada por 30 dias.
 * - Tempo de resposta: duração de cada requisição (sem arquivos estáticos), resumida por minuto.
 * - Atraso interno: quanto a plataforma demorou para voltar a atender (event loop); alto = algo travando.
 */
const os = require('node:os');
const fs = require('node:fs');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const db = require('../db');
const config = require('../config');

const SAMPLE_MS = 10_000;
const FLUSH_MS = 60_000;
const KEEP_DAYS = 30;
const MB = 1024 * 1024;
/** Limites [atenção, crítico]. Processador: média dos últimos 5 minutos (picos curtos são normais). */
const LIMITS = { cpu: [70, 90], mem: [80, 90], disk: [80, 90], loop: [200, 1000], resp: [1500, 4000] };
const level = (v, [warn, crit]) => (v == null || Number.isNaN(v) ? 'ok' : v >= crit ? 'crit' : v >= warn ? 'warn' : 'ok');
const clamp = (v) => Math.max(0, Math.min(100, v));
const avg = (a) => { const x = a.filter((v) => v != null); return x.length ? x.reduce((s, v) => s + v, 0) / x.length : null; };
const max = (a) => { const x = a.filter((v) => v != null); return x.length ? Math.max(...x) : null; };
function pct(a, p) { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; }
const cores = () => (os.availableParallelism ? os.availableParallelism() : os.cpus().length) || 1;

function readCpu() {
  try {
    const f = fs.readFileSync('/proc/stat', 'utf8').split('\n', 1)[0].trim().split(/\s+/).slice(1, 9).map(Number);
    const [user, nice, system, idle, iowait = 0, irq = 0, softirq = 0, steal = 0] = f;
    return { total: user + nice + system + idle + iowait + irq + softirq + steal, idle: idle + iowait };
  } catch {
    let total = 0; let idle = 0;
    for (const c of os.cpus()) { const t = c.times; total += t.user + t.nice + t.sys + t.idle + t.irq; idle += t.idle; }
    return { total, idle };
  }
}
function readMem() {
  try {
    const m = {};
    for (const l of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) { const x = /^(\w+):\s+(\d+)/.exec(l); if (x) m[x[1]] = Number(x[2]) * 1024; }
    if (m.MemTotal && m.MemAvailable != null) return { total: m.MemTotal, avail: m.MemAvailable, swapTotal: m.SwapTotal || 0, swapUsed: Math.max(0, (m.SwapTotal || 0) - (m.SwapFree || 0)) };
  } catch { /* fora do Linux */ }
  return { total: os.totalmem(), avail: os.freemem(), swapTotal: 0, swapUsed: 0 };
}
/** Disco onde a plataforma está instalada (mesma conta do comando df). */
async function readDisk() {
  try {
    const s = await fs.promises.statfs(config.root);
    const used = (s.blocks - s.bfree) * s.bsize; const free = s.bavail * s.bsize; const total = s.blocks * s.bsize;
    return { total, free, pct: used + free ? (100 * used) / (used + free) : null };
  } catch { return null; }
}

// ---------- requisições (middleware) ----------
let reqTimes = []; let reqCount = 0; let reqSince = Date.now();
function track(req, res, next) {
  const t0 = process.hrtime.bigint();
  res.on('finish', () => { reqCount += 1; if (reqTimes.length < 20000) reqTimes.push(Number(process.hrtime.bigint() - t0) / 1e6); });
  next();
}
function takeRequests() {
  const r = { count: reqCount, p95: pct(reqTimes, 95), max: max(reqTimes), minutes: Math.max(1, (Date.now() - reqSince) / 60000) };
  reqTimes = []; reqCount = 0; reqSince = Date.now();
  return r;
}

// ---------- amostras ----------
const samples = []; // últimos 10 minutos (uma a cada 10 s)
let prev = null; let loop = null; let lastResp = null; let lastFlush = Date.now(); let flushes = 0; let timers = [];

function sample() {
  const at = Date.now(); const cpu = readCpu(); const proc = process.cpuUsage(); const mem = readMem();
  let cpuPct = null; let procCpu = null;
  if (prev) {
    const dt = cpu.total - prev.cpu.total;
    if (dt > 0) cpuPct = clamp(100 * (1 - (cpu.idle - prev.cpu.idle) / dt));
    const el = (at - prev.at) * 1000; // µs
    if (el > 0) procCpu = clamp((100 * (proc.user - prev.proc.user + proc.system - prev.proc.system)) / (el * cores()));
  }
  prev = { at, cpu, proc };
  let loopP99 = null; let loopMax = null;
  if (loop && loop.count > 0) { loopP99 = loop.percentile(99) / 1e6; loopMax = loop.max / 1e6; loop.reset(); }
  const s = { at, cpu: cpuPct, procCpu, memTotal: mem.total, memAvail: mem.avail, memPct: mem.total ? clamp(100 * (1 - mem.avail / mem.total)) : null, swapTotal: mem.swapTotal, swapUsed: mem.swapUsed, rss: process.memoryUsage.rss(), loopP99, loopMax };
  if (cpuPct != null) { samples.push(s); while (samples.length > 60) samples.shift(); }
  return s;
}

/** Grava o resumo do último minuto (chamado a cada 60 s; nos testes, direto). */
async function flush() {
  const now = Date.now();
  const s = samples.filter((x) => x.at > lastFlush - 1000);
  lastFlush = now;
  const r = takeRequests();
  lastResp = { at: now, count: Math.round(r.count / r.minutes), p95: r.p95, max: r.max };
  if (!s.length) return false;
  const disk = await readDisk(); const last = s[s.length - 1];
  await db.detached(() => db.run(`INSERT INTO server_health(ts, cpu_avg, cpu_max, proc_cpu, mem_pct, mem_avail_mb, swap_used_mb, rss_mb, loop_p99_ms, req_count, resp_p95_ms, resp_max_ms, disk_pct, disk_free_mb)
    VALUES(now(),?,?,?,?,?,?,?,?,?,?,?,?,?)`, avg(s.map((x) => x.cpu)), max(s.map((x) => x.cpu)), avg(s.map((x) => x.procCpu)), avg(s.map((x) => x.memPct)),
  Math.round(last.memAvail / MB), Math.round(last.swapUsed / MB), Math.round(last.rss / MB), max(s.map((x) => x.loopP99)), r.count, r.p95, r.max,
  disk?.pct ?? null, disk ? Math.round(disk.free / MB) : null));
  flushes += 1;
  if (flushes % 60 === 1) await db.detached(() => db.run(`DELETE FROM server_health WHERE ts < now() - make_interval(days => ?::int)`, KEEP_DAYS));
  return true;
}

function start() {
  if (timers.length) return;
  loop = monitorEventLoopDelay({ resolution: 20 }); loop.enable();
  sample();
  const err = (e) => console.error('saúde do servidor', e.message);
  timers = [setInterval(() => { try { sample(); } catch (e) { err(e); } }, SAMPLE_MS), setInterval(() => { flush().catch(err); }, FLUSH_MS)];
  timers.forEach((t) => t.unref());
}
function stop() { timers.forEach(clearInterval); timers = []; if (loop) { loop.disable(); loop = null; } }

const MSG = {
  cpu: (n) => [`Processador ocupado: média de ${Math.round(n.cpu5)}% nos últimos 5 minutos.`, 'Se ficar assim por horas o site fica lento. Veja se é a plataforma (quadro "Plataforma") ou outro programa do servidor; se for movimento real, contrate mais processadores.'],
  mem: (n) => [`Memória quase toda em uso: ${Math.round(n.mem.pct)}%.`, 'Com a memória cheia o servidor passa a usar o disco (swap) e tudo fica lento. Desligue programas que não são usados no servidor ou aumente a memória.'],
  disk: (n) => [`Disco ${Math.round(n.disk.pct)}% ocupado (${gb(n.disk.free)} livres).`, 'Com o disco cheio o banco de dados para de gravar inscrições e pagamentos. Apague backups e arquivos antigos ou aumente o disco.'],
  loop: (n) => [`A plataforma chegou a demorar ${Math.round(n.loop.p99)} ms para voltar a atender.`, 'Algo está travando o atendimento. Se repetir, avise o suporte técnico com o horário.'],
  resp: (n) => [`Páginas lentas: 95% saíram em até ${fmtMs(n.resp.p95)} no último minuto.`, 'Confira o processador e o banco de dados nesta tela. Se continuar, avise o suporte técnico com o horário.'],
};

/** Situação agora: valores, nível de cada item e mensagens para quem administra. */
async function current() {
  let s = samples[samples.length - 1];
  if (!s || Date.now() - s.at > 3 * SAMPLE_MS) { // medidor parado (testes ou recém-iniciado): mede na hora
    if (!prev || Date.now() - prev.at > 3 * SAMPLE_MS) { sample(); await new Promise((ok) => { setTimeout(ok, 300); }); }
    s = sample();
  }
  const recent = samples.filter((x) => x.at > Date.now() - 5 * 60000);
  const cpu5 = avg(recent.map((x) => x.cpu)) ?? s.cpu;
  const resp = lastResp && Date.now() - lastResp.at < 3 * FLUSH_MS ? lastResp : (() => { const m = Math.max(1, (Date.now() - reqSince) / 60000); return { count: Math.round(reqCount / m), p95: pct(reqTimes, 95), max: max(reqTimes) }; })();
  const [disk, dbi] = await Promise.all([readDisk(), db.detached(() => db.one(`SELECT pg_database_size(current_database()) AS size, (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()) AS conns, current_setting('max_connections')::int AS max_conns`)).catch(() => null)]);
  const n = {
    at: s.at, cores: cores(), load: os.loadavg(), hostUptime: os.uptime(),
    cpu: s.cpu, cpu5,
    mem: { total: s.memTotal, avail: s.memAvail, pct: s.memPct, swapTotal: s.swapTotal, swapUsed: s.swapUsed },
    disk,
    proc: { rss: s.rss, cpu: avg(recent.map((x) => x.procCpu)) ?? s.procCpu, uptime: process.uptime(), node: process.version },
    loop: { p99: max(recent.map((x) => x.loopP99)), max: max(recent.map((x) => x.loopMax)) },
    resp,
    db: dbi ? { ...dbi, pool: db.poolStats() } : null,
  };
  n.level = {
    cpu: level(cpu5, LIMITS.cpu), mem: level(n.mem.pct, LIMITS.mem), disk: level(disk?.pct, LIMITS.disk),
    loop: level(n.loop.p99, LIMITS.loop), resp: resp.count >= 20 ? level(resp.p95, LIMITS.resp) : 'ok', db: dbi ? 'ok' : 'crit',
  };
  n.checks = Object.entries(n.level).filter(([, l]) => l !== 'ok').map(([k, l]) => {
    const [msg, tip] = k === 'db' ? ['Não foi possível consultar o banco de dados.', 'Sem o banco o site não funciona. Avise o suporte técnico imediatamente.'] : MSG[k](n);
    return { key: k, level: l, msg, tip };
  });
  n.overall = n.checks.some((c) => c.level === 'crit') ? 'crit' : n.checks.length ? 'warn' : 'ok';
  return n;
}

/** Histórico agrupado para os gráficos. */
const PERIODS = {
  '1h': { label: 'Última hora', mins: 60, bucket: 60, per: 'por minuto' },
  '24h': { label: '24 horas', mins: 1440, bucket: 600, per: 'a cada 10 minutos' },
  '7d': { label: '7 dias', mins: 7 * 1440, bucket: 3600, per: 'por hora' },
  '30d': { label: '30 dias', mins: 30 * 1440, bucket: 6 * 3600, per: 'a cada 6 horas' },
};
async function history(period) {
  const p = PERIODS[period] || PERIODS['24h'];
  const rows = await db.all(`SELECT to_timestamp(floor(extract(epoch FROM ts) / ?::double precision) * ?::double precision) AS b,
      avg(cpu_avg) AS cpu, max(cpu_max) AS cpu_peak, avg(mem_pct) AS mem, max(mem_pct) AS mem_peak,
      avg(resp_p95_ms) FILTER (WHERE req_count > 0) AS resp, max(resp_p95_ms) AS resp_peak, sum(req_count) AS reqs, count(*) AS minutes
    FROM server_health WHERE ts > now() - make_interval(mins => ?::int) GROUP BY 1 ORDER BY 1`, p.bucket, p.bucket, p.mins);
  const to = Date.now();
  return { ...p, from: to - p.mins * 60000, to, rows: rows.map((r) => ({ ...r, t: new Date(r.b).getTime() })) };
}

// ---------- formatação ----------
const num = (v, d = 0) => Number(v).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });
const gb = (b) => (b >= 1024 * MB ? `${num(b / (1024 * MB), 1)} GB` : `${num(b / MB)} MB`);
const fmtMs = (ms) => (ms == null ? '—' : ms >= 1000 ? `${num(ms / 1000, 1)} s` : `${num(ms)} ms`);
function duration(sec) {
  const m = Math.floor(sec / 60); const h = Math.floor(m / 60); const d = Math.floor(h / 24);
  return d >= 1 ? `${d} dia${d > 1 ? 's' : ''} e ${h % 24} h` : h >= 1 ? `${h} h ${m % 60} min` : `${Math.max(m, 0)} min`;
}

module.exports = { start, stop, sample, flush, track, current, history, PERIODS, LIMITS, level, gb, fmtMs, num, duration };
