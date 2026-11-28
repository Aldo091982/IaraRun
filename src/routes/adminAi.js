'use strict';
/**
 * Administração › Integrações › Central de IA (/admin/ia): provedores de IA (Claude, OpenAI, Gemini e
 * compatível com OpenAI), com chave secreta, modelo, ativo, "Testar" e "Listar modelos"; funções
 * (análise de documentos, assistente de conteúdo, agente de divulgação, atendente virtual) com provedor
 * principal e de reserva, liga/desliga e limite mensal por organização; uso do mês.
 * As configurações usam o mesmo mecanismo das integrações (settings "integration:<id>", segredos
 * cifrados que nunca voltam para a tela). Montado dentro de routes/admin.js (requireAdmin já aplicado).
 */
const express = require('express');
const db = require('../db');
const config = require('../config');
const { html, fmtDateTime, UserError, NotFound } = require('../lib/util');
const { audit } = require('../lib/core');
const integrations = require('../lib/integrations');
const ai = require('../lib/ai');
const { csrf, badge, table, tip } = require('../views/layout');
const { integrationField } = require('../views/integrationField');

const PROVIDER_SPECS = () => integrations.SPEC.filter((s) => s.page === 'ia' && s.provider);
const FEATURE_SPECS = () => integrations.SPEC.filter((s) => s.page === 'ia' && s.feature);
const back = (res, id) => res.redirect(303, `/admin/ia?abrir=${encodeURIComponent(id)}#int-${id}`);
const OUTCOME = { ok: 'sucesso', pending: 'em andamento', limit: 'bloqueada pelo limite', refusal: 'recusa', max_tokens: 'resposta cortada', invalid_output: 'resposta ilegível', auth: 'chave inválida', rate_limit: 'limite do provedor', quota: 'sem crédito', timeout: 'tempo esgotado', network: 'sem conexão', server: 'provedor fora do ar', bad_request: 'pedido recusado', unknown: 'falha', aborted: 'cancelada' };

/** Situação do provedor para o selo do cartão. */
function providerStatus(p) {
  const c = config.ai[p];
  const miss = ai.missingFor(p);
  const touched = p === 'compat' ? c.baseUrl || c.apiKey || c.model : c.apiKey || (p !== 'anthropic' && c.model);
  if (miss.length) return touched ? [`Incompleto: falta ${miss.join(' e ')}`, 'warn'] : ['Não configurado', 'muted'];
  if (c.enabled !== 'on') return ['Inativo', 'muted'];
  const k = ai.lastCheck(p);
  if (!k) return ['Configurado, ainda não testado', 'info'];
  return k.ok ? [`Pronto — testado em ${fmtDateTime(k.at)}`, 'ok'] : ['Último teste falhou', 'danger'];
}
/** Situação da função para o selo do cartão. */
function featureStatus(f) {
  const fc = config.ai.fn[f];
  if (!ai.featureEnabled(f)) return ['Desativada', 'muted'];
  const chain = ai.chainFor(f);
  const ready = chain.filter(ai.isActive);
  if (!ready.length) return ['Ativada sem provedor pronto: não funciona', 'warn'];
  if (ready[0] !== chain[0]) return [`Ativa só com a reserva (${ai.providerLabel(ready[0])}): principal indisponível`, 'warn'];
  // "pronto" só depois de um teste bem-sucedido da configuração atual do provedor principal
  const k = ai.lastCheck(chain[0]);
  if (!k) return [`Ativa: ${ai.providerLabel(chain[0])} (ainda não testado — use "Testar conexão" no provedor)`, 'warn'];
  if (!k.ok) return [`Ativa, mas o último teste de ${ai.providerLabel(chain[0])} falhou`, 'warn'];
  return [`Ativa: ${ai.providerLabel(chain[0])}${fc.fallback && fc.fallback !== fc.primary ? ` · reserva ${ai.providerLabel(fc.fallback)}` : ''}`, 'ok'];
}
const TOKENS_HINT = 'Token é a unidade em que os provedores medem e cobram o texto: cerca de 4 caracteres, ou 3/4 de uma palavra em português. Uma página de regulamento tem uns 600 a 800 tokens; uma resposta curta do atendente, uns 100 a 200 (modelos que "pensam" antes de responder também cobram esse raciocínio como tokens de saída). O preço por milhão de tokens de entrada e de saída está no site de cada provedor.';

/** Uso do mês por função e provedor (sem conteúdo: só contagens, tokens e tempo). */
async function monthUsage(since) {
  return db.all(`SELECT feature, provider,
      COUNT(*) FILTER (WHERE outcome<>'limit') calls, COUNT(*) FILTER (WHERE ok=1) ok_calls,
      COUNT(*) FILTER (WHERE ok=0 AND outcome<>'limit') failed, COUNT(*) FILTER (WHERE outcome='limit') blocked,
      COUNT(*) FILTER (WHERE used_fallback=1 AND ok=1) fallback_calls,
      COALESCE(SUM(input_tokens),0) tin, COALESCE(SUM(output_tokens),0) tout, ROUND(AVG(ms) FILTER (WHERE ok=1)) avg_ms
    FROM ai_usage WHERE created_at>=? GROUP BY feature, provider ORDER BY feature, provider`, since);
}

module.exports = function adminAi(nav) {
  const r = express.Router();

  r.get('/ia', async (req, res) => {
    const open = String(req.query.abrir || '');
    await ai.loadChecks();
    const since = ai.monthStartIso();
    const usage = await monthUsage(since);
    const byOrg = await db.all(`SELECT u.org_id, u.feature, COALESCE(o.trade_name, o.legal_name) org_name,
        COUNT(*) FILTER (WHERE u.attempt=1 AND u.outcome<>'limit') calls, COUNT(*) FILTER (WHERE u.outcome='limit') blocked
      FROM ai_usage u LEFT JOIN organizations o ON o.id=u.org_id WHERE u.created_at>=? AND u.org_id IS NOT NULL
      GROUP BY u.org_id, u.feature, o.trade_name, o.legal_name ORDER BY calls DESC LIMIT 20`, since);
    const recent = await db.all('SELECT u.*, COALESCE(o.trade_name, o.legal_name) org_name FROM ai_usage u LEFT JOIN organizations o ON o.id=u.org_id ORDER BY u.id DESC LIMIT 15');
    const label = (f) => ai.FEATURES[f]?.label || (f === 'teste' ? 'Teste de conexão' : f);
    const sum = (rows, k) => rows.reduce((a, x) => a + Number(x[k] || 0), 0);

    const providerCards = [];
    for (const s of PROVIDER_SPECS()) {
      const p = s.provider;
      const cached = ai.cachedModels(p);
      const fields = (await integrations.formState(s.id)).map((f) => (f.datalist && cached ? { ...f, list: `models-${p}` } : f));
      const [lb, tone] = providerStatus(p);
      const k = ai.lastCheck(p);
      const usedBy = ai.FEATURE_IDS.filter(ai.featureEnabled).flatMap((f) => { const fc = config.ai.fn[f]; return fc.primary === p ? [`${label(f)} (principal)`] : fc.fallback === p ? [`${label(f)} (reserva)`] : []; });
      providerCards.push(html`<details class="card integration" id="int-${s.id}" ${open === s.id ? 'open' : ''}>
        <summary><span class="int-title">${s.title}</span>${badge(lb, tone)}</summary>
        <p class="muted">${s.help}</p>
        ${k && !k.ok ? html`<div class="alert alert-warn">Último teste (${fmtDateTime(k.at)}): ${k.message}</div>` : ''}
        <p class="muted">Usado pelas funções ativadas: ${usedBy.length ? usedBy.join(', ') : 'nenhuma'}.</p>
        <form method="post" action="/admin/ia/${s.id}" autocomplete="off">${csrf(req)}${fields.map((f) => integrationField(f, { prefix: s.id }))}<button class="btn">Salvar ${s.title.replace(/ \(.*/, '')}</button></form>
        ${cached ? html`<datalist id="models-${p}">${cached.models.map((m) => html`<option value="${m}"></option>`)}</datalist>
          <details class="ai-models"><summary>Modelos disponíveis na conta (${String(cached.models.length)}, consultado em ${fmtDateTime(cached.at)})</summary><p class="muted">${cached.models.join(' · ') || 'Nenhum modelo listado.'}</p></details>` : ''}
        <div class="test-form"><form method="post" action="/admin/ia/${s.id}/teste" class="inline">${csrf(req)}<button class="btn btn-ghost">Testar conexão</button></form>
          <form method="post" action="/admin/ia/${s.id}/modelos" class="inline">${csrf(req)}<button class="btn btn-ghost">Listar modelos</button></form>
          <small class="hint">O teste faz uma chamada mínima (poucos tokens, com custo irrisório) e não envia dados de ninguém.</small></div>
      </details>`);
    }

    const featureCards = [];
    for (const s of FEATURE_SPECS()) {
      const f = s.feature;
      const fields = await integrations.formState(s.id);
      const [lb, tone] = featureStatus(f);
      const used = ai.consumersOf(f);
      const u = usage.filter((x) => x.feature === f);
      featureCards.push(html`<details class="card integration" id="int-${s.id}" ${open === s.id ? 'open' : ''}>
        <summary><span class="int-title">${s.title}</span>${badge(lb, tone)}</summary>
        <p class="muted">${ai.FEATURES[f].help}</p>
        <p>${used.length ? html`Usada por: ${used.join('; ')}.` : html`${badge('Sem tela ainda', 'muted')} Nenhuma tela da plataforma usa esta função por enquanto: ativá-la só deixa a configuração pronta.`}</p>
        <p class="muted">Uso neste mês: ${String(sum(u, 'calls'))} chamada(s) — ${String(sum(u, 'ok_calls'))} com sucesso, ${String(sum(u, 'failed'))} com falha, ${String(sum(u, 'blocked'))} bloqueada(s) pelo limite${sum(u, 'fallback_calls') ? `, ${sum(u, 'fallback_calls')} pela reserva` : ''}.</p>
        <form method="post" action="/admin/ia/${s.id}" autocomplete="off">${csrf(req)}${fields.map((x) => integrationField(x, { prefix: s.id }))}<button class="btn">Salvar ${s.title}</button></form>
      </details>`);
    }

    const card = html`<section class="card"><h2>Uso neste mês</h2>
      <p class="muted">Desde ${fmtDateTime(since)} (horário de Brasília). Só contagens, tokens informados pelos provedores e tempo de resposta: o conteúdo enviado e recebido não é guardado. O custo em dinheiro aparece no painel de cada provedor. "Pela reserva" conta as chamadas atendidas por um provedor que não é o principal da função.</p>
      ${table(['Função', 'Provedor', 'Chamadas', 'Sucesso', 'Falhas', 'Pela reserva', 'Bloqueadas pelo limite', 'Tokens de entrada', 'Tokens de saída', 'Tempo médio'], usage.map((x) => [label(x.feature), ai.providerLabel(x.provider), String(x.calls), String(x.ok_calls), String(x.failed), String(x.fallback_calls), String(x.blocked), Number(x.tin).toLocaleString('pt-BR'), Number(x.tout).toLocaleString('pt-BR'), x.avg_ms != null ? `${(Number(x.avg_ms) / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s` : '—']), { emptyMsg: 'Nenhuma chamada de IA neste mês.' })}
      <p class="hint">${TOKENS_HINT}</p>
      <h3>Por organização</h3>
      ${table(['Organização', 'Função', 'Chamadas no mês', 'Limite', 'Bloqueadas'], byOrg.map((x) => { const lim = Number(config.ai.fn[x.feature]?.limit) || 0; return [x.org_name || `Organização ${x.org_id}`, label(x.feature), String(x.calls), lim ? String(lim) : 'sem limite', String(x.blocked)]; }), { emptyMsg: 'Nenhum uso por organização neste mês.' })}
      ${ai.FEATURE_IDS.some((f) => Number(config.ai.fn[f]?.globalLimit) > 0) ? html`<p class="muted">Teto total da plataforma neste mês: ${ai.FEATURE_IDS.filter((f) => Number(config.ai.fn[f]?.globalLimit) > 0).map((f) => `${label(f)} ${Number(config.ai.fn[f].globalLimit).toLocaleString('pt-BR')}`).join(' · ')}.</p>` : ''}
      <h3>Últimas chamadas</h3>
      ${table(['Data', 'Função', 'Provedor', 'Modelo', 'Organização', 'Resultado', 'Tempo'], recent.map((x) => [fmtDateTime(x.created_at), label(x.feature), ai.providerLabel(x.provider), x.model || '—', x.org_name || '—', html`${x.ok === 1 ? badge('Sucesso', 'ok') : x.ok === 0 ? badge(OUTCOME[x.outcome] || x.outcome, x.outcome === 'limit' ? 'warn' : 'danger') : badge('Em andamento', 'info')}${Number(x.used_fallback) === 1 ? ' (reserva)' : ''}`, x.ms != null ? `${(x.ms / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s` : '—']), { emptyMsg: 'Nenhuma chamada registrada.' })}</section>`;

    res.page({ title: 'Central de IA', wide: true, body: html`${nav('/admin/integracoes')}
      <p class="muted"><a href="/admin/integracoes">Integrações</a> › Central de IA</p>
      <h2>Central de IA</h2>
      <div class="alert alert-warn" role="note"><strong>Custo e privacidade.</strong> Cada chamada é cobrada pelo provedor na conta de vocês, por tokens de entrada (o que é enviado) e de saída (o que a IA escreve). Token é um pedaço de texto: cerca de 4 caracteres, ou 3/4 de uma palavra em português; uma página de regulamento tem uns 600 a 800 tokens, e arquivos e imagens pesam bastante. Use o limite mensal por organização e o teto total da plataforma em cada função e acompanhe o uso abaixo.
        O texto do pedido e os arquivos saem da plataforma para o provedor escolhido, que pode processá-los fora do Brasil: ative só as funções descritas na <a href="/legal/privacy" target="_blank">Política de Privacidade</a>, envie o mínimo necessário e prefira planos em que o provedor não use os dados para treinar modelos.
        Textos gerados por IA aparecem marcados como tal e precisam ser revisados por uma pessoa antes de publicar ou enviar; a IA não aprova, recusa, publica nem envia nada sozinha.</div>
      ${tip('Chaves ficam criptografadas no banco e nunca voltam para a tela nem vão para o navegador. Cada função usa o provedor principal; a reserva entra só se o principal falhar por rede, tempo esgotado, instabilidade (HTTP 5xx), limite ou crédito do provedor, recusa do modelo, resposta ilegível ou cortada pelo limite de tamanho, ou arquivo que ele não aceita. Chave inválida ou modelo inexistente não acionam a reserva: corrija a configuração. Um provedor só aparece como pronto depois de "Testar conexão" com sucesso.')}
      <h2 class="int-group">Provedores</h2>${providerCards}
      <h2 class="int-group">Funções</h2>${featureCards}
      ${card}` });
  });

  const specFor = (id) => { const s = integrations.byId[id]; if (!s || s.page !== 'ia') throw new NotFound(); return s; };

  r.post('/ia/:id', async (req, res) => {
    const s = specFor(String(req.params.id));
    try {
      const summary = await integrations.save(s.id, req.body);
      await audit(req, 'integration.updated', { entity: 'integration', entityId: s.id, detail: summary });
      res.flash('success', `${s.title}: configuração salva e aplicada.`);
    } catch (e) { if (!(e instanceof UserError)) throw e; res.flash('error', e.message); }
    back(res, s.id);
  });
  r.post('/ia/:id/teste', async (req, res) => {
    const s = specFor(String(req.params.id)); if (!s.provider) throw new NotFound();
    let ok = false;
    try {
      const t = await ai.testProvider(s.provider); ok = true;
      res.flash('success', `Conexão com ${ai.providerLabel(s.provider)} funcionando: o modelo ${t.model} respondeu em ${(t.ms / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s.`);
    } catch (e) { res.flash('error', `Falha no teste: ${String(e.message).slice(0, 220)}`); }
    await audit(req, 'integration.test', { entity: 'integration', entityId: s.id, detail: { ok } });
    back(res, s.id);
  });
  r.post('/ia/:id/modelos', async (req, res) => {
    const s = specFor(String(req.params.id)); if (!s.provider) throw new NotFound();
    let ok = false;
    try {
      const list = await ai.listModels(s.provider); ok = true;
      res.flash('success', list.length ? `${list.length} modelo(s) encontrados. Comece a digitar no campo "Modelo" para escolher um da lista e salve.` : 'O provedor não listou nenhum modelo para esta chave.');
    } catch (e) { res.flash('error', `Não foi possível listar os modelos: ${String(e.message).slice(0, 220)}`); }
    await audit(req, 'integration.test', { entity: 'integration', entityId: `${s.id}:modelos`, detail: { ok } });
    back(res, s.id);
  });
  return r;
};

/**
 * Resumo para o cartão "Central de IA" da tela de Integrações (chame ai.loadChecks() antes).
 * "Pronto" = configurado, ativo e com o último teste da configuração atual bem-sucedido, como no cartão do provedor.
 */
module.exports.summary = function summary() {
  const active = ai.PROVIDER_IDS.filter(ai.isActive);
  const ok = active.filter((p) => ai.lastCheck(p)?.ok);
  const failed = active.filter((p) => ai.lastCheck(p) && !ai.lastCheck(p).ok);
  const untested = active.filter((p) => !ai.lastCheck(p));
  const on = ai.FEATURE_IDS.filter(ai.featureEnabled);
  const broken = on.filter((f) => !ai.featureReady(f));
  const label = [`${ok.length} provedor(es) pronto(s)`, failed.length ? `${failed.length} com teste falho` : '', untested.length ? `${untested.length} ainda não testado(s)` : '',
    `${on.length} função(ões) ativada(s)`, broken.length ? `${broken.length} sem provedor` : ''].filter(Boolean).join(' · ');
  return [label, broken.length || failed.length || untested.length ? 'warn' : on.length ? 'ok' : 'muted'];
};
