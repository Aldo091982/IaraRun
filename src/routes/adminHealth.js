'use strict';
/**
 * Administração › Saúde do servidor: processador, memória, disco, tempo de resposta e banco de dados,
 * agora (a tela se atualiza sozinha a cada 30 s) e no histórico (última hora a 30 dias).
 * Gráficos: SVG para a linha e HTML para os textos (ficam legíveis em qualquer largura); cada gráfico tem
 * a tabela com os mesmos números. Montado dentro de routes/admin.js (requireAdmin já aplicado).
 */
const express = require('express');
const { html, raw } = require('../lib/util');
const { table } = require('../views/layout');
const H = require('../lib/health');

const TZ = 'America/Sao_Paulo';
const ICON = { ok: '✓', warn: '!', crit: '✕' };
const WORD = { ok: 'Normal', warn: 'Atenção', crit: 'Crítico' };
const TONE = { ok: 'ok', warn: 'warn', crit: 'danger' };
const RANK = { ok: 0, warn: 1, crit: 2 };
const worst = (...l) => l.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'ok');
const state = (l) => html`<span class="badge badge-${TONE[l]}"><span aria-hidden="true">${ICON[l]}</span> ${WORD[l]}</span>`;
const pctTxt = (v) => (v == null ? '—' : `${H.num(v, v > 0 && v < 10 ? 1 : 0)}%`);
const hm = new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
const hms = new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit' });
const dm = new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit' });

function tile(label, lvl, value, sub, detail, meter) {
  return html`<div class="health-tile"><div class="health-tile-head"><h3>${label}</h3>${lvl ? state(lvl) : ''}</div>
  <p class="health-value"><strong>${value}</strong>${sub ? html` <span>${sub}</span>` : ''}</p>
  ${meter != null ? html`<div class="meter meter-${lvl || 'ok'}" aria-hidden="true"><span style="width:${Math.max(1, Math.min(100, meter)).toFixed(1)}%"></span></div>` : ''}
  <p class="muted">${detail}</p></div>`;
}

function overview(n) {
  if (n.overall === 'ok') return html`<div class="alert alert-success health-status" role="status"><strong><span aria-hidden="true">✓</span> Tudo certo com o servidor.</strong> Processador, memória, disco, tempo de resposta e banco de dados estão dentro do normal.</div>`;
  return html`<div class="alert alert-${n.overall === 'crit' ? 'error' : 'warn'} health-status" role="status"><strong><span aria-hidden="true">${ICON[n.overall]}</span> ${n.overall === 'crit' ? 'Situação crítica' : 'Pede atenção'}</strong>
  <ul>${n.checks.map((c) => html`<li><strong>${c.msg}</strong> ${c.tip}</li>`)}</ul></div>`;
}

function niceMax(v) {
  if (!(v > 0)) return 100;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

/** Intervalo de um ponto do gráfico, em palavras ("18:10 a 18:20", "14/12 18:00 a 19:00"). */
function rangeOf(h) {
  return (t) => {
    const d = h.mins > 1440 ? `${dm.format(t)} ` : '';
    return h.bucket === 60 ? `${d}${hm.format(t)}` : `${d}${hm.format(t)} a ${hm.format(t + h.bucket * 1000)}`;
  };
}

/** Uma série por gráfico (sem legenda: o título diz o que é), linha de atenção tracejada, último valor na ponta. */
function chart(h, { title, sub, key, peak, peakWord = 'pico', yMax, limit, fmt, tick, extra }) {
  const pts = h.rows.filter((r) => r[key] != null);
  if (!pts.length) return html`<figure class="hc"><figcaption><strong>${title}</strong></figcaption><p class="muted">Sem dados neste período.</p></figure>`;
  const span = h.to - h.from;
  const X = (t) => Math.max(0, Math.min(100, ((t - h.from) / span) * 100));
  const Y = (v) => Math.max(0, Math.min(100, (1 - v / yMax) * 100));
  const segs = []; let cur = [];
  for (const p of pts) { if (cur.length && p.t - cur[cur.length - 1].t > h.bucket * 2500) { segs.push(cur); cur = []; } cur.push(p); }
  segs.push(cur);
  const P = (p) => `${(X(p.t) * 10).toFixed(1)},${(Y(p[key]) * 10).toFixed(1)}`;
  const line = segs.map((s) => `M${s.map(P).join('L')}${s.length === 1 ? 'h1' : ''}`).join('');
  const area = segs.filter((s) => s.length > 1).map((s) => `M${(X(s[0].t) * 10).toFixed(1)},1000L${s.map(P).join('L')}L${(X(s[s.length - 1].t) * 10).toFixed(1)},1000Z`).join('');
  const range = rangeOf(h);
  const last = pts[pts.length - 1];
  const top = Math.max(...pts.map((p) => p[peak] ?? p[key]));
  const data = pts.map((p) => [+X(p.t).toFixed(2), +Y(p[key]).toFixed(2), range(p.t), fmt(p[key]), [peak && p[peak] != null ? `${peakWord}: ${fmt(p[peak])}` : '', extra ? extra(p) : ''].filter(Boolean).join(' · ')]);
  const ticks = [yMax, yMax / 2, 0];
  const xl = (t) => (h.mins > 1440 ? dm.format(t) : hm.format(t));
  const showLimit = limit != null && limit < yMax;
  return html`<figure class="hc">
  <figcaption><strong>${title}</strong> <span class="muted">${sub}, ${h.per}</span></figcaption>
  <div class="hc-chart">
    <div class="hc-y" aria-hidden="true">${ticks.map((v) => html`<span style="top:${Y(v)}%">${tick(v)}</span>`)}</div>
    <div class="hc-plot" tabindex="0" role="img" data-pts="${JSON.stringify(data)}"
      aria-label="${title}, ${h.label.toLowerCase()}: último valor ${fmt(last[key])}, máximo ${fmt(top)}. Setas para a esquerda e a direita percorrem os horários; os mesmos números estão na tabela abaixo dos gráficos.">
      ${ticks.map((v) => html`<i class="hc-grid" style="top:${Y(v)}%"></i>`)}
      ${showLimit ? html`<i class="hc-limit" style="top:${Y(limit)}%"></i><span class="hc-limit-label" style="top:${Y(limit)}%">atenção: ${fmt(limit)}</span>` : ''}
      <svg viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path class="hc-area" d="${area}"/><path class="hc-line" d="${line}" vector-effect="non-scaling-stroke"/></svg>
      <i class="hc-end" style="left:${X(last.t)}%;top:${Y(last[key])}%"></i>
      <i class="hc-x" hidden></i><i class="hc-dot" hidden></i><div class="hc-tip" hidden></div>
    </div>
    <div class="hc-r" aria-hidden="true"><span style="top:${Y(last[key])}%">${fmt(last[key])}</span></div>
  </div>
  <div class="hc-xaxis" aria-hidden="true"><span>${xl(h.from)}</span><span>${xl((h.from + h.to) / 2)}</span><span>${h.mins > 1440 ? 'hoje' : 'agora'}</span></div>
</figure>`;
}

function dataTable(h) {
  const range = rangeOf(h);
  const rows = [...h.rows].reverse().map((r) => [range(r.t), pctTxt(r.cpu), pctTxt(r.cpu_peak), pctTxt(r.mem), H.fmtMs(r.resp), H.fmtMs(r.resp_peak), H.num(r.reqs || 0)]);
  return html`<details class="hc-table" id="saude-tabela"><summary>Ver os números em tabela (${rows.length} ${rows.length === 1 ? 'linha' : 'linhas'}, mais recentes primeiro)</summary>
  ${table(['Horário', 'Processador (média)', 'Processador (pico)', 'Memória em uso', 'Resposta (95% das páginas)', 'Resposta (pior minuto)', 'Requisições'], rows)}</details>`;
}

function region(n, h, period) {
  const L = n.level;
  const load = process.platform === 'win32' ? '' : ` · carga ${H.num(n.load[0], 2)}`;
  const pool = n.db?.pool ? ` · plataforma usando ${n.db.pool.open} de ${n.db.pool.size}${n.db.pool.waiting ? `, ${n.db.pool.waiting} esperando` : ''}` : '';
  const respMax = niceMax(Math.max(100, ...h.rows.map((r) => r.resp || 0)) * 1.15);
  return html`${overview(n)}
  <section aria-labelledby="saude-agora"><h2 id="saude-agora">Agora <small class="health-updated">atualizado às ${hms.format(n.at)}</small></h2>
  <div class="health-tiles">
    ${tile('Processador', L.cpu, pctTxt(n.cpu), 'em uso', `Média dos últimos 5 minutos: ${pctTxt(n.cpu5)} · ${n.cores} ${n.cores > 1 ? 'núcleos' : 'núcleo'}${load}`, n.cpu)}
    ${tile('Memória', L.mem, pctTxt(n.mem.pct), 'em uso', `${H.gb(n.mem.avail)} livres de ${H.gb(n.mem.total)}${n.mem.swapTotal ? ` · swap em uso: ${H.gb(n.mem.swapUsed)} de ${H.gb(n.mem.swapTotal)}` : ''}`, n.mem.pct)}
    ${tile('Disco', L.disk, n.disk ? pctTxt(n.disk.pct) : '—', 'ocupado', n.disk ? `${H.gb(n.disk.free)} livres de ${H.gb(n.disk.total)}` : 'Não foi possível ler o disco.', n.disk?.pct)}
    ${tile('Tempo de resposta', worst(L.resp, L.loop), n.resp.count ? H.fmtMs(n.resp.p95) : '—', n.resp.count ? 'para 95% das páginas' : '', n.resp.count ? `${H.num(n.resp.count)} requisições por minuto · atraso interno: ${n.loop.p99 != null ? H.fmtMs(n.loop.p99) : '—'}` : 'Sem acessos no último minuto.', null)}
    ${tile('Plataforma', null, H.gb(n.proc.rss), 'de memória', `Usa ${pctTxt(n.proc.cpu)} do processador · no ar há ${H.duration(n.proc.uptime)} · servidor ligado há ${H.duration(n.hostUptime)}`, null)}
    ${tile('Banco de dados', L.db, n.db ? H.gb(n.db.size) : '—', n.db ? 'de dados' : '', n.db ? `${n.db.conns} conexões abertas (limite ${n.db.max_conns})${pool}` : 'Não respondeu.', null)}
  </div></section>
  <section id="historico" aria-labelledby="saude-hist"><h2 id="saude-hist">Histórico</h2>
  <nav class="period-tabs" aria-label="Período do histórico">${Object.entries(H.PERIODS).map(([k, p]) => html`<a href="/admin/saude?periodo=${k}#historico" ${k === period ? raw('aria-current="page"') : ''}>${p.label}</a>`)}</nav>
  ${h.rows.length ? html`<div class="health-charts">
    ${chart(h, { title: 'Processador', sub: '% em uso (média)', key: 'cpu', peak: 'cpu_peak', yMax: 100, limit: H.LIMITS.cpu[0], fmt: pctTxt, tick: (v) => `${v}%` })}
    ${chart(h, { title: 'Memória', sub: '% em uso', key: 'mem', peak: 'mem_peak', yMax: 100, limit: H.LIMITS.mem[0], fmt: pctTxt, tick: (v) => `${v}%` })}
    ${chart(h, { title: 'Tempo de resposta', sub: '95% das páginas saíram em até', key: 'resp', peak: 'resp_peak', peakWord: 'pior minuto', yMax: respMax, limit: H.LIMITS.resp[0], fmt: H.fmtMs, tick: H.fmtMs, extra: (r) => `${H.num(r.reqs || 0)} requisições` })}
  </div>${dataTable(h)}` : html`<p class="empty">Ainda sem histórico neste período. O servidor grava um resumo a cada minuto: volte em alguns minutos.</p>`}
  <p class="muted">Quando a plataforma é atualizada ou reiniciada, fica um intervalo sem dados no gráfico. Limites de atenção: processador ${H.LIMITS.cpu[0]}% (média de 5 minutos), memória ${H.LIMITS.mem[0]}%, disco ${H.LIMITS.disk[0]}%, resposta ${H.fmtMs(H.LIMITS.resp[0])}.</p>
  </section>`;
}

/** Linha curta para a Visão geral da administração. */
function line(n) {
  if (!n) return '';
  if (n.overall === 'ok') return html`<p class="health-line"><span class="badge badge-ok"><span aria-hidden="true">✓</span> Servidor normal</span> <a href="/admin/saude">Ver saúde do servidor</a></p>`;
  return html`<div class="alert alert-${n.overall === 'crit' ? 'error' : 'warn'}" role="status"><strong><span aria-hidden="true">${ICON[n.overall]}</span> Servidor:</strong> ${n.checks.map((c) => c.msg).join(' ')} <a href="/admin/saude">Ver saúde do servidor</a></div>`;
}

function adminHealth(nav) {
  const r = express.Router();
  r.get('/saude', async (req, res) => {
    const period = Object.hasOwn(H.PERIODS, String(req.query.periodo)) ? String(req.query.periodo) : '24h';
    const [n, h] = await Promise.all([H.current(), H.history(period)]);
    const body = region(n, h, period);
    res.set('Cache-Control', 'no-store');
    if (req.query.parcial) return res.type('html').send(String(body));
    res.page({ title: 'Saúde do servidor', wide: true, body: html`${nav('/admin/saude')}
    <p class="muted">Como está a máquina onde o site roda. Processador, memória e disco são do servidor inteiro, incluindo outros programas instalados nele. A tela se atualiza sozinha a cada 30 segundos.</p>
    <div id="saude" data-health-refresh="30">${body}</div>` });
  });
  return r;
}
module.exports = adminHealth;
module.exports.line = line;
