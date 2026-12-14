'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const { db } = h;
const health = require('../src/lib/health');

before(h.start);
after(async () => { health.stop(); await h.stop(); });

async function admin() {
  const c = new h.Client(); await h.login(c, await h.makeAdmin('saude@teste.local')); await c.post('/contexto', { context: 'admin' });
  return c;
}

test('níveis de atenção e formatação', () => {
  assert.equal(health.level(50, [80, 90]), 'ok');
  assert.equal(health.level(84, [80, 90]), 'warn');
  assert.equal(health.level(95, [80, 90]), 'crit');
  assert.equal(health.level(null, [80, 90]), 'ok');
  assert.equal(health.gb(1.5 * 1024 ** 3), '1,5 GB');
  assert.equal(health.gb(135 * 1024 ** 2), '135 MB');
  assert.equal(health.fmtMs(85), '85 ms');
  assert.equal(health.fmtMs(2500), '2,5 s');
  assert.equal(health.duration(130 * 60), '2 h 10 min');
});

test('medição agora: processador, memória, disco, plataforma e banco', async () => {
  const n = await health.current();
  assert.ok(n.cpu >= 0 && n.cpu <= 100, `processador ${n.cpu}`);
  assert.ok(n.mem.total > 0 && n.mem.avail > 0 && n.mem.pct >= 0 && n.mem.pct <= 100);
  assert.ok(n.disk && n.disk.total > 0 && n.disk.pct > 0 && n.disk.pct <= 100);
  assert.ok(n.proc.rss > 0 && n.cores >= 1);
  assert.ok(n.db && n.db.size > 0 && n.db.conns >= 1 && n.db.max_conns >= n.db.conns);
  assert.ok(n.db.pool && n.db.pool.size >= 1);
  assert.ok(['ok', 'warn', 'crit'].includes(n.overall));
  for (const c of n.checks) assert.ok(c.msg && c.tip && ['warn', 'crit'].includes(c.level));
});

test('administração vê a saúde do servidor; quem não é admin não vê', async () => {
  const anon = await new h.Client().get('/admin/saude');
  assert.doesNotMatch(anon.text, /Tempo de resposta/);
  const atleta = new h.Client(); await h.signup(atleta, { name: 'Atleta Curioso', email: 'curioso@teste.local' });
  const r0 = await atleta.get('/admin/saude');
  assert.notEqual(r0.status, 200);
  assert.doesNotMatch(r0.text, /Tempo de resposta/);

  const c = await admin();
  const home = await c.get('/admin');
  assert.match(home.text, /href="\/admin\/saude"/);
  assert.match(home.text, /Servidor normal|Servidor:/);
  const r = await c.get('/admin/saude');
  assert.equal(r.status, 200);
  for (const t of ['Saúde do servidor', 'Agora', 'Processador', 'Memória', 'Disco', 'Tempo de resposta', 'Plataforma', 'Banco de dados', 'Histórico', 'data-health-refresh']) assert.ok(r.text.includes(t), t);
  assert.match(r.text, /aria-current="page">24 horas/);
  assert.match(r.text, /Ainda sem histórico neste período/); // nada gravado ainda
  assert.match(r.text, /aria-current="page"[^>]*>Saúde do servidor/); // item do menu
});

test('histórico: resumo por minuto, gráficos com tabela, intervalos sem dados e limpeza após 30 dias', async () => {
  await db.run(`INSERT INTO server_health(ts, cpu_avg, cpu_max, mem_pct, req_count, resp_p95_ms, resp_max_ms) VALUES(now() - interval '40 days', 10, 20, 30, 5, 100, 120)`);
  // grava o minuto atual com o medidor (como faz o servidor a cada 60 s)
  health.sample(); await new Promise((ok) => { setTimeout(ok, 250); }); health.sample();
  const c = await admin();
  await c.get('/eventos'); await c.get('/'); // requisições contadas no tempo de resposta
  assert.equal(await health.flush(), true);
  assert.equal((await db.one(`SELECT count(*) n FROM server_health WHERE ts < now() - interval '30 days'`)).n, 0, 'linhas com mais de 30 dias apagadas');
  const row = await db.one('SELECT * FROM server_health ORDER BY ts DESC LIMIT 1');
  assert.ok(row.cpu_avg >= 0 && row.mem_pct > 0 && row.rss_mb > 0 && row.disk_pct > 0 && row.req_count >= 2 && row.resp_p95_ms > 0);

  // horas anteriores (com um buraco de 3 horas, como numa atualização da plataforma)
  for (const ago of [600, 590, 580, 400, 390, 120, 60, 30]) {
    await db.run(`INSERT INTO server_health(ts, cpu_avg, cpu_max, mem_pct, req_count, resp_p95_ms, resp_max_ms) VALUES(now() - make_interval(mins => ?::int), ?, ?, ?, ?, ?, ?)`, ago, 20 + ago / 20, 75, 41.5, 30, 180, 950);
  }
  const r = await c.get('/admin/saude?periodo=24h');
  assert.equal(r.status, 200);
  assert.equal((r.text.match(/class="hc-plot"/g) || []).length, 3, 'três gráficos');
  assert.match(r.text, /data-pts="\[\[/);
  assert.match(r.text, /atenção: 70%/);
  assert.match(r.text, /Ver os números em tabela/);
  assert.match(r.text, /pico: 75%/);
  assert.match(r.text, /<th scope="col">Processador \(média\)<\/th>/);
  const d = /class="hc-line" d="([^"]+)"/.exec(r.text)[1];
  assert.ok((d.match(/M/g) || []).length >= 2, 'a linha é interrompida onde faltam dados');

  for (const p of ['1h', '7d', '30d']) {
    const x = await c.get(`/admin/saude?periodo=${p}`);
    assert.equal(x.status, 200, p);
    assert.match(x.text, new RegExp(`periodo=${p}#historico" aria-current="page"`));
  }
  const bad = await c.get('/admin/saude?periodo=__proto__');
  assert.equal(bad.status, 200);
  assert.match(bad.text, /aria-current="page">24 horas/);

  // atualização automática: só o miolo, sem o layout
  const part = await c.get('/admin/saude?parcial=1');
  assert.equal(part.status, 200);
  assert.doesNotMatch(part.text, /<html|<nav class="subnav"/);
  assert.match(part.text, /health-tiles/);
  assert.match(part.text, /class="hc-plot"/);
});

test('alerta quando algum limite é passado', async () => {
  const realLimits = { ...health.LIMITS };
  try {
    health.LIMITS.disk = [0.1, 99.99]; // qualquer disco em uso passa do limite de atenção
    const n = await health.current();
    assert.equal(n.level.disk, 'warn');
    assert.ok(n.checks.some((x) => x.key === 'disk' && /Disco \d+% ocupado/.test(x.msg) && /banco de dados para de gravar/.test(x.tip)));
    const c = await admin();
    const r = await c.get('/admin/saude');
    assert.match(r.text, /Pede atenção/);
    assert.match(r.text, /alert alert-warn/);
    const home = await c.get('/admin');
    assert.match(home.text, /<strong><span aria-hidden="true">!<\/span> Servidor:<\/strong> Disco/);
  } finally { Object.assign(health.LIMITS, realLimits); }
});
