'use strict';
// Extrato de recebimentos (organizador e administração): uma linha por pedido vendido, com totais.
// Totais só com vendas reais; vendas de teste/demonstração e anteriores ao extrato aparecem à parte.
const { html, brl, fmtDateShort } = require('../lib/util');
const { badge, table, field } = require('./layout');
const R = require('../lib/receiving');

const SHOW_ROWS = 1000; // a tela mostra as mais recentes; totais e CSV usam todas
const stateBadge = (x) => {
  const [l, t] = R.STATE_LABEL[x.state];
  return badge(x.state === 'paid' && x.payout_paid_on ? `${l} em ${x.payout_paid_on.split('-').reverse().join('/')}` : l, t);
};
const minus = (c) => (c ? `− ${brl(c)}` : '—');
const nf = (n) => Number(n).toLocaleString('pt-BR');

function dueCell(x) {
  if (x.nature !== 'real') return '—';
  if (x.holder === 'platform') return x.adjust ? `A devolver: ${brl(x.adjust)}` : x.expected ? fmtDateShort(x.expected) : 'a combinar';
  return x.due_to_platform ? `Devido: ${brl(x.due_to_platform)}` : x.retained ? `Retido: ${brl(x.retained)}` : '—';
}
function statementTable(st, { emptyMsg = 'Nenhuma venda paga no período.', csvHref } = {}) {
  const rows = st.rows.slice(0, SHOW_ROWS);
  const more = st.rows.length > rows.length ? html`<p class="muted" role="status">Mostrando as ${nf(rows.length)} vendas mais recentes de ${nf(st.rows.length)}. Os totais acima consideram todas; ${csvHref ? html`<a href="${csvHref}">exporte o CSV</a>` : 'exporte o CSV'} para ver a lista completa.</p>` : '';
  return html`${more}${table(['Pago em', 'Pedido', 'Evento', 'Onde caiu o dinheiro', 'Meio', 'Valor pago', 'Reembolsos', 'Taxa do meio', 'Taxa de serviço', 'Comissão', 'Líquido do organizador', 'Repasse previsto / devido', 'Situação'],
    rows.map((x) => [x.paid_at ? fmtDateShort(x.paid_at) : '—', x.code, x.event_name, R.holderLabel(x.holder), R.PROVIDER_LABEL[x.provider] || x.provider || '—', brl(x.gross), minus(x.refunded),
      x.gateway == null ? html`<span class="muted">não informada</span>` : minus(x.gateway), minus(x.service), html`${minus(x.commission)} <small class="muted">(${R.fmtPct(x.platform_fee_percent)})</small>`,
      html`<strong>${brl(x.net)}</strong>`, dueCell(x), stateBadge(x)]), { emptyMsg })}`;
}
/** admin: true troca o texto voltado ao organizador ("vendas na sua conta") pelo da administração. */
function statementTotals(t, { admin = false } = {}) {
  const items = [['Vendas', brl(t.gross)], ['Reembolsos', minus(t.refunded)], ['Taxas do meio de pagamento', minus(t.gateway)], ['Taxa de serviço', minus(t.service)], ['Comissão da plataforma', minus(t.commission)], ['Líquido do organizador', brl(t.net)],
    ['A repassar pela plataforma (pendente)', brl(t.payout_cents)], ['Já repassado pela plataforma', brl(t.paid_out)],
    [admin ? 'Devido à plataforma (vendas na conta do organizador e acertos)' : 'Devido à plataforma (vendas na sua conta e acertos)', brl(t.due_to_platform)], ['Retido automaticamente no Mercado Pago', brl(t.retained)]];
  const apart = [
    t.test_count ? `${nf(t.test_count)} venda(s) de teste ou demonstração (${brl(t.test_gross)}): sem valor real, fora dos totais e dos repasses` : '',
    t.legacy_count ? `${nf(t.legacy_count)} venda(s) anteriores a este extrato (${brl(t.legacy_gross)}): acerto feito à parte, fora dos totais e dos repasses` : '',
  ].filter(Boolean);
  return html`<section class="kpis" aria-label="Totais do extrato">${items.map(([l, v]) => html`<div class="kpi"><span>${l}</span><strong>${v}</strong></div>`)}</section>
    ${apart.length ? html`<p class="muted">${apart.join(' · ')}.</p>` : ''}`;
}
const periodForm = (action, p, extra = '') => html`<form class="inline-filters filters" method="get" action="${action}">${extra}${field('de', 'Pago de', { type: 'date', value: p.de, id: 'per-de' })}${field('ate', 'até', { type: 'date', value: p.ate, id: 'per-ate' })}<button class="btn">Filtrar</button></form>`;
const query = (p, more = {}) => { const q = new URLSearchParams(Object.entries({ ...more, de: p.de, ate: p.ate }).filter(([, v]) => v)).toString(); return q ? `?${q}` : ''; };

module.exports = { statementTable, statementTotals, stateBadge, periodForm, query, SHOW_ROWS };
