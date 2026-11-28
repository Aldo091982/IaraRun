'use strict';
/** Administração › Visitas: visitantes e visualizações do site (estatística própria, anônima e sem cookies). */
const express = require('express');
const { html, raw } = require('../lib/util');
const { requireAdmin } = require('../lib/guards');
const analytics = require('../lib/analytics');

const r = express.Router();
r.use('/visitas', requireAdmin);

const fmt = (n) => Number(n || 0).toLocaleString('pt-BR');
const PERIODS = [[1, 'Hoje'], [7, '7 dias'], [30, '30 dias'], [90, '90 dias'], [365, '12 meses']];
const AREA = { inicio: 'Página inicial', eventos: 'Eventos', acesso: 'Entrar / criar conta', atleta: 'Área do atleta', organizador: 'Área do organizador', outras: 'Outras páginas' };

/** Gráfico de barras simples (visitantes por dia), em SVG acessível. */
function chart(rows) {
  if (rows.length < 2) return '';
  const W = 760, H = 180, pad = 24, max = Math.max(1, ...rows.map((x) => x.visitors));
  const bw = (W - pad * 2) / rows.length;
  const bars = rows.map((x, i) => {
    const h = Math.round(((H - pad * 2) * x.visitors) / max);
    const [y, m, d] = x.dia.split('-');
    return `<rect x="${(pad + i * bw + bw * 0.15).toFixed(1)}" y="${H - pad - h}" width="${(bw * 0.7).toFixed(1)}" height="${h}" rx="2" fill="var(--accent)"><title>${d}/${m}/${y}: ${fmt(x.visitors)} visitantes, ${fmt(x.views)} visualizações</title></rect>`;
  }).join('');
  const first = rows[0].dia.split('-').reverse().slice(0, 2).join('/'); const last = rows[rows.length - 1].dia.split('-').reverse().slice(0, 2).join('/');
  return raw(`<svg class="visits-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Visitantes por dia: máximo de ${fmt(max)} em um dia">
    <line x1="${pad}" y1="${H - pad}" x2="${W - pad}" y2="${H - pad}" stroke="var(--line)"/>${bars}
    <text x="${pad}" y="${H - 6}" font-size="11" fill="var(--muted)">${first}</text><text x="${W - pad}" y="${H - 6}" font-size="11" fill="var(--muted)" text-anchor="end">${last}</text>
    <text x="${pad}" y="14" font-size="11" fill="var(--muted)">máx. ${fmt(max)}/dia</text></svg>`);
}
const list = (rows, cols) => (rows.length
  ? html`<div class="table-wrap"><table><thead><tr>${cols.map(([, l]) => html`<th>${l}</th>`)}</tr></thead><tbody>${rows.map((x) => html`<tr>${cols.map(([k]) => html`<td>${typeof k === 'function' ? k(x) : (typeof x[k] === 'number' ? fmt(x[k]) : x[k])}</td>`)}</tr>`)}</tbody></table></div>`
  : html`<p class="muted">Ainda sem dados neste período.</p>`);

r.get('/visitas', async (req, res) => {
  const days = PERIODS.some(([d]) => d === Number(req.query.dias)) ? Number(req.query.dias) : 30;
  const s = await analytics.summary(days);
  const nav = require('./admin').nav;
  res.page({ title: 'Visitas', wide: true, body: html`${nav ? nav('/admin/visitas') : html`<h1>Administração</h1>`}
  <p class="muted">Contagem própria da plataforma, <strong>anônima e sem cookies</strong>: nenhum dado que identifique a pessoa é guardado. "Visitante" é contado uma vez por dia (o código anônimo muda todo dia). Robôs de busca e prévias de link não entram. A administração não é contada.</p>
  <nav class="period-tabs" aria-label="Período">${PERIODS.map(([d, l]) => html`<a href="/admin/visitas?dias=${d}" ${d === days ? raw('aria-current="page"') : ''}>${l}</a>`)}</nav>
  <section class="kpis"><div class="kpi"><span>Visitantes hoje</span><strong>${fmt(s.today.visitors)}</strong></div><div class="kpi"><span>Visualizações hoje</span><strong>${fmt(s.today.views)}</strong></div>
  <div class="kpi"><span>Visitantes no período</span><strong>${fmt(s.total.visitors)}</strong></div><div class="kpi"><span>Visualizações no período</span><strong>${fmt(s.total.views)}</strong></div>
  <div class="kpi"><span>Páginas por visitante</span><strong>${s.total.visitors ? (s.total.views / s.total.visitors).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) : '—'}</strong></div></section>
  ${days > 1 ? html`<section class="card"><h2>Visitantes por dia</h2>${chart(s.byDay)}</section>` : ''}
  <div class="grid">
  <section class="card"><h2>Páginas mais vistas</h2>${list(s.pages, [[(x) => html`<a href="${x.path}">${x.path}</a>`, 'Página'], ['views', 'Visualizações'], ['visitors', 'Visitantes']])}</section>
  <section class="card"><h2>Eventos mais vistos</h2>${list(s.events, [[(x) => html`<a href="/e/${x.slug}">${x.name || x.slug}</a>`, 'Evento'], ['views', 'Visualizações'], ['visitors', 'Visitantes']])}</section>
  <section class="card"><h2>De onde vieram</h2>${list(s.refs, [['host', 'Site de origem'], ['visitors', 'Visitantes']])}<p class="muted">Visitas sem origem (link digitado, favoritos, aplicativos) não aparecem aqui.</p></section>
  <section class="card"><h2>Aparelho e área</h2>${list(s.devices, [['device', 'Aparelho'], ['visitors', 'Visitantes']])}${list(s.areas.map((x) => ({ ...x, area: AREA[x.area] || x.area })), [['area', 'Área do site'], ['views', 'Visualizações']])}</section>
  </div>` });
});

module.exports = r;
