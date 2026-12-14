'use strict';
const fs = require('node:fs');
const express = require('express');
const db = require('../db');
const config = require('../config');
const { html, raw, brl, fmtDateTime, json, UserError, NotFound, nowIso } = require('../lib/util');
const { fmtCnpj, orgDoc } = require('../lib/docs');
const { ORG_STATUS, ownerOf, refreshStatus } = require('../lib/orgs');
const { publicStatus, PUBLIC_STATUS } = require('../lib/events');
const { MODE_LABEL } = require('../lib/payments');
const { audit, sendMail, settings, DEFAULT_SETTINGS } = require('../lib/core');
const { requireAdmin, privatePath, upload, checkFile, store, csrfAfterMultipart } = require('../lib/guards');
const { zonedToUtc, utcToZonedInput } = require('../lib/util');
const { safeLink } = require('../lib/share');
const { csrf, field, badge, table, tip } = require('../views/layout');
const docAnalysis = require('../lib/docAnalysis');
const { statusBadge } = require('../lib/statusLabels');

const r = express.Router();
r.use(requireAdmin);
const nav = (active) => html`<h1>Administração</h1><nav class="subnav" aria-label="Administração">${[['/admin', 'Visão geral'], ['/admin/organizadores', 'Organizadores'], ['/admin/usuarios', 'Usuários'], ['/admin/eventos', 'Eventos'], ['/admin/suporte', 'Suporte'], ['/admin/banners', 'Banners'], ['/admin/campanhas', 'Campanhas'], ['/admin/parametros', 'Parâmetros'], ['/admin/recebimentos', 'Recebimentos e repasses'], ['/admin/visitas', 'Visitas'], ['/admin/saude', 'Saúde do servidor'], ['/admin/integracoes', 'Integrações'], ['/admin/mensagens', 'Mensagens'], ['/admin/auditoria', 'Auditoria']].map(([h, l]) => html`<a href="${h}" ${active === h ? raw('aria-current="page"') : ''}>${l}</a>`)}</nav>`;

// Recebimentos e repasses (regras, ajustes por organização, repasses com comprovante)
r.use(require('./adminReceiving')(nav));
// Central de IA (provedores, funções, limites e uso) — ligada à tela de Integrações
r.use(require('./adminAi')(nav));
// Campanhas dos organizadores: moderação e visão geral dos envios
r.use(require('./adminCampaigns')(nav));
// Saúde do servidor: processador, memória, disco, tempo de resposta e banco, agora e no histórico
const adminHealth = require('./adminHealth');
r.use(adminHealth(nav));

const CMP = { confere: ['Confere', 'ok'], diverge: ['Diverge', 'danger'], nao_encontrado: ['Não encontrado', 'warn'] };
function aiCard(d, a) {
  const x = json(a.result, {});
  return html`<div class="card ai-analysis"><h3>Análise com IA — ${d.original_name} ${statusBadge('analysis', a.status)}</h3>
  <p class="muted"><strong>Sugestão automática — a decisão é de quem analisa.</strong> ${fmtDateTime(a.created_at)} · ${x.provider ? `${require('../lib/ai').providerLabel(x.provider)}${x.used_fallback ? ' (reserva)' : ''} · ` : ''}modelo ${a.model}</p>
  ${a.status === 'done' ? html`<p>Tipo detectado: <strong>${x.tipo_documento}</strong> · legibilidade ${x.legibilidade}</p>
  <p>${Object.entries(x.comparison || {}).map(([k, v]) => html`<span class="ai-field">${docAnalysis.FIELD_LABEL[k] || k}: ${badge(...(CMP[v] || [v, 'muted']))}</span> `)}</p>
  ${x.sinais_problema?.length ? html`<ul class="ai-alerts">${x.sinais_problema.map((t) => html`<li>${badge('Alerta', 'warn')} ${t}</li>`)}</ul>` : ''}
  <p>${x.summary}</p>` : html`<p>${x.reason || 'Sem detalhes.'}</p>`}</div>`;
}

r.get('/', async (req, res) => {
  const c = await db.one(`SELECT (SELECT COUNT(*) FROM users) users, (SELECT COUNT(*) FROM organizations) orgs, (SELECT COUNT(*) FROM organizations WHERE status='verification_pending') pending,
    (SELECT COUNT(*) FROM events WHERE status='published') published, (SELECT COUNT(*) FROM registrations WHERE status='confirmed') regs, (SELECT COALESCE(SUM(total_cents),0) FROM orders WHERE status IN ('paid','partially_refunded')) gross,
    (SELECT COUNT(*) FROM support_tickets WHERE status='open' AND kind='platform') tickets, (SELECT COUNT(*) FROM payment_exceptions WHERE status='open') exc, (SELECT COUNT(*) FROM campaigns WHERE status='pending_approval') camp`);
  const saude = await require('../lib/health').current().catch(() => null);
  res.page({ title: 'Administração', wide: true, body: html`${nav('/admin')}${adminHealth.line(saude)}<section class="kpis">${[['Usuários', c.users], ['Organizadores', c.orgs], ['Verificações pendentes', c.pending], ['Eventos publicados', c.published], ['Inscrições confirmadas', c.regs], ['Volume confirmado', brl(c.gross)], ['Suporte aberto', c.tickets], ['Exceções de pagamento', c.exc]].map(([l, v]) => html`<div class="kpi"><span>${l}</span><strong>${String(v)}</strong></div>`)}</section>
  ${c.pending ? html`<p><a class="btn" href="/admin/organizadores?status=verification_pending">Analisar ${c.pending} verificação(ões)</a></p>` : ''}
  ${c.camp ? html`<p><a class="btn" href="/admin/campanhas#pendentes">Analisar ${c.camp} campanha(s) de organizadores</a></p>` : ''}` });
});

r.get('/organizadores', async (req, res) => {
  const st = req.query.status;
  const orgs = await db.all(`SELECT o.*, (SELECT COUNT(*) FROM documents d WHERE d.org_id=o.id AND d.status='submitted') docs FROM organizations o ${st ? 'WHERE o.status=?' : ''} ORDER BY o.id DESC`, ...(st ? [st] : []));
  res.page({ title: 'Organizadores', wide: true, body: html`${nav('/admin/organizadores')}<form class="inline-filters filters">${field('status', 'Situação', { value: st, options: [['', 'Todas'], ...Object.entries(ORG_STATUS).map(([k, v]) => [k, v.label])] })}<button class="btn">Filtrar</button></form>
  ${table(['Organizador', 'Documento', 'Origem dos dados', 'Situação', 'Docs a analisar', 'Recebimento', ''], orgs.map((o) => [o.trade_name || o.legal_name || '—', orgDoc(o), o.cnpj_source === 'manual' ? badge('Manual', 'warn') : badge('Consulta cadastral', 'info'), badge(ORG_STATUS[o.status].label, ORG_STATUS[o.status].tone), String(o.docs), html`${o.receiver_model ? ({ organizer: 'Conta do organizador', platform: 'Conta da plataforma' })[o.receiver_model] : 'Não escolhido'}${o.mp_status === 'test' ? ' · testes' : ''}`, html`<a href="/admin/organizadores/${o.id}">Analisar</a>`]))}` });
});
r.get('/organizadores/:id', async (req, res) => {
  const o = await db.one('SELECT * FROM organizations WHERE id=?', Number(req.params.id)); if (!o) throw new NotFound();
  const owner = await ownerOf(o.id); const a = json(o.address, {});
  const docs = await db.all('SELECT d.*, u.name reviewer FROM documents d LEFT JOIN users u ON u.id=d.reviewed_by WHERE org_id=? ORDER BY id DESC', o.id);
  const reqs = await db.all("SELECT a.*, u.name, u.email FROM org_access_requests a JOIN users u ON u.id=a.user_id WHERE a.org_id=? AND a.status='pending'", o.id);
  const analyses = {};
  for (const x of await db.all('SELECT DISTINCT ON (a.document_id) a.* FROM document_analyses a JOIN documents d ON d.id=a.document_id WHERE d.org_id=? ORDER BY a.document_id, a.id DESC', o.id)) analyses[x.document_id] = x;
  const hist = await db.all("SELECT l.*, u.name FROM audit_log l LEFT JOIN users u ON u.id=l.user_id WHERE l.org_id=? AND (l.action ILIKE 'admin.%' OR l.action ILIKE 'document.%') ORDER BY l.id DESC LIMIT 30", o.id);
  res.page({ title: o.trade_name, wide: true, body: html`${nav('/admin/organizadores')}<section class="card"><h2>${o.trade_name} ${badge(ORG_STATUS[o.status].label, ORG_STATUS[o.status].tone)}</h2>
  <dl class="defs"><dt>${o.person_type === 'pf' ? 'Nome completo' : 'Razão social'}</dt><dd>${o.legal_name}</dd><dt>${o.person_type === 'pf' ? 'Tipo' : 'Documento'}</dt><dd>${o.person_type === 'pf' ? 'Pessoa física — ' : ''}${orgDoc(o)} — ${o.cnpj_source === 'manual' ? 'informado manualmente: conferir em fonte oficial' : `${o.cnpj_source} em ${fmtDateTime(o.cnpj_checked_at)}`}${o.cnpj_status ? ` · ${o.cnpj_status}` : ''}</dd>
  <dt>Endereço</dt><dd>${a.street || ''} ${a.number || ''} ${a.district || ''} ${a.city}/${a.state} ${a.zip || ''}</dd><dt>Responsável</dt><dd>${owner?.name} — ${owner?.email} ${owner?.email_verified_at ? badge('e-mail confirmado', 'ok') : badge('e-mail pendente', 'warn')}</dd>
  <dt>Atendimento</dt><dd>${o.support_email} · ${o.support_phone}</dd>
  <dt>Recebimento</dt><dd>${await (async () => { const rc = require('../lib/receiving'); const rs = await rc.settings(); return html`${o.receiver_model ? rc.MODELS_ADMIN[o.receiver_model] : 'Forma ainda não escolhida (cobranças reais bloqueadas)'} · comissão ${rc.fmtPct(rc.feePercent(o, rs))}${o.platform_fee_percent != null ? ' (própria)' : ' (padrão)'} · <a href="/admin/recebimentos">Recebimentos e repasses</a>`; })()}</dd></dl></section>
  <section class="card"><h2>Documentos (acesso registrado)</h2>${tip('Abrir um documento gera registro de auditoria. "Enviado" não é "verificado": marque como verificado somente após conferência.')}
  ${table(['Tipo', 'Arquivo', 'Situação', 'Análise', ''], docs.map((d) => [d.kind === 'identity' ? 'Documento do responsável' : 'Comprovante de vínculo', html`<a href="/admin/documentos/${d.id}" target="_blank" rel="noopener">${d.original_name}</a>`, statusBadge('document', d.status), d.reviewed_at ? `${d.reviewer} em ${fmtDateTime(d.reviewed_at)}${d.review_note ? ` — ${d.review_note}` : ''}` : '—',
    html`<form method="post" action="/admin/documentos/${d.id}" class="inline">${csrf(req)}<input name="note" placeholder="Observação" aria-label="Observação"> <button name="decisao" value="verified" class="btn btn-sm">Verificado</button> <button name="decisao" value="rejected" class="btn btn-sm btn-ghost">Recusar</button></form>
    ${docAnalysis.enabled() ? html`<form method="post" action="/admin/documentos/${d.id}/analisar-ia" class="inline">${csrf(req)}<button class="btn btn-sm btn-ghost">Analisar com IA</button></form>` : ''}`]))}
  ${docs.filter((d) => analyses[d.id]).map((d) => aiCard(d, analyses[d.id]))}</section>
  <section class="card"><h2>Decisão sobre a conta</h2><form method="post" action="/admin/organizadores/${o.id}/decisao">${csrf(req)}${field('note', 'Justificativa / orientação ao organizador', { type: 'textarea' })}
  <button name="decisao" value="active" class="btn">Aprovar (ativar)</button> <button name="decisao" value="correction_requested" class="btn btn-ghost">Solicitar correção</button> <button name="decisao" value="suspended" class="btn btn-danger">Suspender</button> ${o.status === 'suspended' ? html`<button name="decisao" value="reactivate" class="btn btn-ghost">Reativar</button>` : ''}</form>
  <p class="muted">Recebimento em produção: cada organização escolhe a forma de recebimento e conecta a conta dela; comissão e formas liberadas em <a href="/admin/recebimentos">Recebimentos e repasses</a>.</p></section>
  ${reqs.length ? html`<section class="card"><h2>Solicitações de acesso</h2>${table(['Pessoa', 'Mensagem', ''], reqs.map((x) => [`${x.name} (${x.email})`, x.message, html`<form method="post" action="/admin/acessos/${x.id}" class="inline">${csrf(req)}<button name="decisao" value="approve" class="btn btn-sm">Aprovar como colaborador</button> <button name="decisao" value="transfer" class="btn btn-sm btn-ghost">Tornar responsável</button> <button name="decisao" value="deny" class="btn btn-sm btn-ghost">Recusar</button></form>`]))}</section>` : ''}
  <section class="card"><h2>Histórico de decisões</h2>${table(['Data', 'Quem', 'Ação', 'Detalhe'], hist.map((h) => [fmtDateTime(h.created_at), h.name || '—', h.action, h.detail || '']))}</section>` });
});
r.get('/documentos/:id', async (req, res) => {
  const d = await db.one('SELECT * FROM documents WHERE id=?', Number(req.params.id)); if (!d) throw new NotFound();
  const p = privatePath(d.storage_key);
  if (!fs.existsSync(p)) throw new NotFound('Arquivo indisponível.');
  await audit(req, 'document.viewed', { orgId: d.org_id, entity: 'document', entityId: d.id });
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', `inline; filename="documento-${d.id}${p.slice(p.lastIndexOf('.'))}"`);
  res.type(d.mime).send(fs.readFileSync(p));
});
r.post('/documentos/:id', async (req, res) => {
  const d = await db.one('SELECT * FROM documents WHERE id=?', Number(req.params.id)); if (!d) throw new NotFound();
  const st = req.body.decisao === 'verified' ? 'verified' : 'rejected';
  await db.run('UPDATE documents SET status=?, reviewed_by=?, reviewed_at=?, review_note=? WHERE id=?', st, req.user.id, nowIso(), req.body.note || null, d.id);
  await audit(req, `document.${st}`, { orgId: d.org_id, entity: 'document', entityId: d.id, detail: { note: req.body.note } });
  res.redirect(303, `/admin/organizadores/${d.org_id}`);
});
r.post('/documentos/:id/analisar-ia', async (req, res) => {
  const d = await db.one('SELECT * FROM documents WHERE id=?', Number(req.params.id)); if (!d) throw new NotFound();
  if (!docAnalysis.enabled()) throw new UserError('Ative a função "Análise de documentos" e um provedor em Integrações › Central de IA.');
  const r0 = await docAnalysis.runForDocument(d.id, { req, userId: req.user.id });
  res.flash(r0.status === 'done' ? 'success' : 'error', r0.status === 'done' ? 'Análise concluída. Confira a sugestão abaixo; a decisão é sua.' : `Documento não analisado: ${r0.reason}`);
  res.redirect(303, `/admin/organizadores/${d.org_id}`);
});
r.post('/organizadores/:id/decisao', async (req, res) => {
  const o = await db.one('SELECT * FROM organizations WHERE id=?', Number(req.params.id)); if (!o) throw new NotFound();
  const d = req.body.decisao; const note = req.body.note || null;
  const owner = await ownerOf(o.id);
  if (d === 'active') {
    if (!owner?.email_verified_at) throw new UserError('O responsável ainda não confirmou o e-mail.');
    if ((await settings()).require_identity_document && !await db.one("SELECT 1 FROM documents WHERE org_id=? AND kind='identity' AND status='verified'", o.id)) throw new UserError('Marque o documento do responsável como verificado antes de aprovar.');
    await db.run("UPDATE organizations SET status='active', status_note=? WHERE id=?", note, o.id);
  } else if (d === 'correction_requested') { if (!note) throw new UserError('Explique o que precisa ser corrigido.'); await db.run("UPDATE organizations SET status='correction_requested', status_note=? WHERE id=?", note, o.id); }
  else if (d === 'suspended') { await db.run("UPDATE organizations SET status='suspended', status_note=? WHERE id=?", note, o.id); }
  else if (d === 'reactivate') { await db.run("UPDATE organizations SET status='verification_pending', status_note=? WHERE id=?", note, o.id); await refreshStatus(o.id); }
  else throw new UserError('Decisão inválida.');
  await audit(req, `admin.org_${d}`, { orgId: o.id, entity: 'organization', entityId: o.id, detail: { note } });
  if (owner) await sendMail(owner.email, `Situação da conta de organizador: ${ORG_STATUS[d === 'reactivate' ? 'verification_pending' : d].label}`, `${o.trade_name}: ${ORG_STATUS[d === 'reactivate' ? 'verification_pending' : d].label}. ${note || ''}`);
  res.redirect(303, `/admin/organizadores/${o.id}`);
});
r.post('/acessos/:id', async (req, res) => {
  const a = await db.one("SELECT * FROM org_access_requests WHERE id=? AND status='pending'", Number(req.params.id)); if (!a) throw new NotFound();
  const d = req.body.decisao;
  await db.tx(async () => {
    await db.run('UPDATE org_access_requests SET status=?, decided_by=?, decided_at=? WHERE id=?', d === 'deny' ? 'denied' : 'approved', req.user.id, nowIso(), a.id);
    if (d === 'approve') await db.run("INSERT INTO org_members(org_id,user_id,role,permissions) VALUES(?,?,'collaborator','[]') ON CONFLICT DO NOTHING", a.org_id, a.user_id);
    if (d === 'transfer') { await db.run("UPDATE org_members SET role='collaborator', permissions='[]' WHERE org_id=? AND role='owner'", a.org_id); await db.run("INSERT INTO org_members(org_id,user_id,role) VALUES(?,?,'owner') ON CONFLICT (org_id,user_id) DO UPDATE SET role='owner'", a.org_id, a.user_id); }
  });
  await audit(req, `admin.access_${d}`, { orgId: a.org_id, entity: 'access_request', entityId: a.id });
  res.redirect(303, `/admin/organizadores/${a.org_id}`);
});

r.get('/usuarios', async (req, res) => {
  const q = req.query.q;
  const us = await db.all(`SELECT * FROM users ${q ? 'WHERE name ILIKE ? OR email ILIKE ?' : ''} ORDER BY id DESC LIMIT 200`, ...(q ? [`%${q}%`, `%${q}%`] : []));
  res.page({ title: 'Usuários', wide: true, body: html`${nav('/admin/usuarios')}<form class="inline-filters filters">${field('q', 'Nome ou e-mail', { value: q })}<button class="btn">Buscar</button></form>
  ${table(['Nome', 'E-mail', 'Confirmado', 'Perfis', 'Situação', ''], await Promise.all(us.map(async (u) => [u.name + (u.is_demo ? ' (demo)' : ''), u.email, u.email_verified_at ? 'Sim' : 'Não', [u.is_admin ? 'Admin' : '', (await db.one('SELECT COUNT(*) n FROM org_members WHERE user_id=?', u.id)).n ? 'Organizador' : '', 'Atleta'].filter(Boolean).join(', '), statusBadge('user', u.status),
    u.id === req.user.id ? html`<span class="muted">Você</span>` : html`<div class="row-actions">
      <form method="post" action="/admin/usuarios/${u.id}" class="inline">${csrf(req)}<button name="acao" value="${u.status === 'active' ? 'suspend' : 'activate'}" class="btn btn-sm btn-ghost">${u.status === 'active' ? 'Suspender' : 'Reativar'}</button></form>
      ${u.is_demo ? '' : u.is_admin
    ? html`<form method="post" action="/admin/usuarios/${u.id}" class="inline" data-confirm="Remover o acesso de administração de ${u.name}?">${csrf(req)}<button name="acao" value="revoke_admin" class="btn btn-sm btn-ghost">Remover administrador</button></form>`
    : html`<form method="post" action="/admin/usuarios/${u.id}" class="inline" data-confirm="Dar acesso total de administração a ${u.name} (${u.email})?">${csrf(req)}<button name="acao" value="grant_admin" class="btn btn-sm" ${u.status === 'active' ? '' : 'disabled'}>Tornar administrador</button></form>`}</div>`])))}
  <p class="muted">Para cadastrar outro administrador: a pessoa cria a conta em <a href="/cadastro">/cadastro</a>, depois você a procura aqui e clica em <strong>Tornar administrador</strong>. O e-mail dela é marcado como confirmado e a mudança fica registrada na auditoria.</p>` });
});
r.post('/usuarios/:id', async (req, res) => {
  const id = Number(req.params.id); if (id === req.user.id) throw new UserError('Não é possível alterar a própria conta.');
  const target = await db.one('SELECT id, name, email, status, is_admin, is_demo FROM users WHERE id=?', id);
  if (!target) throw new UserError('Usuário não encontrado.', 404);
  if (req.body.acao === 'grant_admin' || req.body.acao === 'revoke_admin') {
    const grant = req.body.acao === 'grant_admin';
    if (target.is_demo) throw new UserError('Contas de demonstração não podem ser administradoras.');
    if (grant && target.status !== 'active') throw new UserError('Reative a conta antes de torná-la administradora.');
    await db.tx(async () => {
      if (!grant && (await db.one("SELECT COUNT(*) n FROM users WHERE is_admin=1 AND status='active' AND id<>?", id)).n === 0) throw new UserError('A plataforma precisa de pelo menos um administrador ativo.');
      await db.run('UPDATE users SET is_admin=?, email_verified_at=COALESCE(email_verified_at, ?) WHERE id=?', grant ? 1 : 0, new Date().toISOString(), id);
      if (!grant) await db.run('DELETE FROM sessions WHERE user_id=?', id); // sai de todas as sessões e entra de novo sem o perfil de administração
    });
    await audit(req, grant ? 'admin.granted' : 'admin.revoked', { entity: 'user', entityId: id, detail: { email: target.email } });
    res.flash('success', grant ? `${target.name} agora é administrador. Ao entrar, basta escolher o perfil "Administração" no menu.` : `${target.name} não é mais administrador.`);
    return res.redirect(303, '/admin/usuarios');
  }
  const st = req.body.acao === 'suspend' ? 'suspended' : 'active';
  if (st === 'suspended' && target.is_admin && (await db.one("SELECT COUNT(*) n FROM users WHERE is_admin=1 AND status='active' AND id<>?", id)).n === 0) throw new UserError('Não é possível suspender o último administrador ativo.');
  await db.run('UPDATE users SET status=? WHERE id=?', st, id);
  if (st === 'suspended') await db.run('DELETE FROM sessions WHERE user_id=?', id);
  await audit(req, `admin.user_${st}`, { entity: 'user', entityId: id });
  res.redirect(303, '/admin/usuarios');
});
r.get('/eventos', async (req, res) => {
  const evs = await db.all('SELECT e.*, o.trade_name FROM events e JOIN organizations o ON o.id=e.org_id ORDER BY e.id DESC LIMIT 300');
  const exc = await db.all("SELECT x.*, o.code, e.name FROM payment_exceptions x JOIN orders o ON o.id=x.order_id JOIN events e ON e.id=o.event_id WHERE x.status='open'");
  res.page({ title: 'Eventos', wide: true, body: html`${nav('/admin/eventos')}${table(['Evento', 'Organizador', 'Data', 'Situação'], await Promise.all(evs.map(async (e) => [html`<a href="/e/${e.slug}">${e.name}</a>${e.is_demo ? ' (demo)' : ''}`, e.trade_name, fmtDateTime(e.start_utc, e.timezone), badge(PUBLIC_STATUS[await publicStatus(e)].label, PUBLIC_STATUS[await publicStatus(e)].tone)])))}
  <h2>Exceções de pagamento abertas</h2>${table(['Pedido', 'Evento', 'Motivo'], exc.map((x) => [x.code, x.name, x.reason]), { emptyMsg: 'Nenhuma.' })}` });
});
r.get('/suporte', async (req, res) => {
  const t = await db.all('SELECT t.*, u.name, u.email, o.trade_name FROM support_tickets t JOIN users u ON u.id=t.user_id LEFT JOIN organizations o ON o.id=t.org_id WHERE t.kind=\'platform\' ORDER BY t.status=\'open\' DESC, t.id DESC'); // dúvidas de atletas vão para o organizador do evento (aba Atendente virtual)
  res.page({ title: 'Suporte', wide: true, body: html`${nav('/admin/suporte')}${table(['Data', 'De', 'Assunto', 'Mensagem', 'Resposta'], t.map((x) => [fmtDateTime(x.created_at), `${x.name}${x.trade_name ? ` · ${x.trade_name}` : ''}`, x.subject, x.body, x.status === 'open' ? html`<form method="post" action="/admin/suporte/${x.id}" class="inline">${csrf(req)}<input name="response" required aria-label="Resposta"> <button class="btn btn-sm">Responder</button></form>` : x.response]), { emptyMsg: 'Nenhuma solicitação.' })}` });
});
r.post('/suporte/:id', async (req, res) => {
  const t = await db.one("SELECT t.*, u.email FROM support_tickets t JOIN users u ON u.id=t.user_id WHERE t.id=? AND t.kind='platform'", Number(req.params.id)); if (!t) throw new NotFound();
  await db.run("UPDATE support_tickets SET status='answered', response=? WHERE id=?", String(req.body.response).slice(0, 4000), t.id);
  await sendMail(t.email, `Resposta do suporte: ${t.subject}`, String(req.body.response));
  await audit(req, 'admin.support_answered', { orgId: t.org_id, entity: 'ticket', entityId: t.id });
  res.redirect(303, '/admin/suporte');
});
r.get('/parametros', async (req, res) => {
  const s = await settings();
  res.page({ title: 'Parâmetros', body: html`${nav('/admin/parametros')}<section class="card"><form method="post" action="/admin/parametros">${csrf(req)}
  ${tip('Não há valores comerciais pré-definidos. Configure conforme o contrato da plataforma. A taxa vale para eventos criados após a alteração.')}
  ${field('platform_fee_percent', 'Taxa de serviço padrão (%)', { type: 'number', value: s.platform_fee_percent, attrs: 'step="0.01" min="0" max="50"' })}
  ${field('free_events_fee_percent', 'Taxa para eventos gratuitos (%)', { type: 'number', value: s.free_events_fee_percent, attrs: 'step="0.01" min="0"' })}
  ${field('default_fee_payer', 'Quem paga a taxa por padrão', { value: s.default_fee_payer, options: [['athlete', 'Atleta'], ['organizer', 'Organizador']] })}
  ${field('reservation_minutes', 'Tempo padrão de reserva (min)', { type: 'number', value: s.reservation_minutes, attrs: 'min="5" max="120"' })}
  ${field('publish_requires_active', 'Publicar exige organizador verificado (ativo)', { type: 'checkbox', value: s.publish_requires_active })}
  ${field('require_identity_document', 'Exigir documento oficial do responsável', { type: 'checkbox', value: s.require_identity_document })}
  ${field('commercial_conditions', 'Condições comerciais exibidas na página para organizadores', { type: 'textarea', value: s.commercial_conditions })}
  <fieldset id="campanhas"><legend>Campanhas dos organizadores (e-mail, WhatsApp e SMS)</legend>
  ${field('campaigns_require_approval', 'Campanhas de organizadores precisam de aprovação', { type: 'checkbox', value: s.campaigns_require_approval, hint: 'Recomendado. Com a opção ligada, nenhuma campanha sai antes de ser aprovada em Administração › Campanhas.' })}
  ${field('campaign_daily_limit', 'Limite de mensagens de campanha por organização por dia', { type: 'number', value: s.campaign_daily_limit, attrs: 'min="0" max="100000" step="1"', hint: 'Horário de Brasília. O que passar do limite continua no dia seguinte. 0 = nenhuma mensagem.' })}</fieldset>
  <button class="btn">Salvar parâmetros</button></form></section>` });
});
r.post('/parametros', async (req, res) => {
  const b = req.body; const before = await settings();
  const fee = Number(b.platform_fee_percent); if (!(fee >= 0 && fee <= 50)) throw new UserError('Taxa inválida.');
  await db.setSetting('platform_fee_percent', fee);
  await db.setSetting('free_events_fee_percent', Math.max(0, Number(b.free_events_fee_percent) || 0));
  await db.setSetting('default_fee_payer', b.default_fee_payer === 'organizer' ? 'organizer' : 'athlete');
  await db.setSetting('reservation_minutes', Math.max(5, Math.min(120, Number(b.reservation_minutes) || DEFAULT_SETTINGS.reservation_minutes)));
  await db.setSetting('publish_requires_active', !!b.publish_requires_active);
  await db.setSetting('require_identity_document', !!b.require_identity_document);
  await db.setSetting('commercial_conditions', String(b.commercial_conditions || DEFAULT_SETTINGS.commercial_conditions).slice(0, 2000));
  await db.setSetting('campaigns_require_approval', !!b.campaigns_require_approval);
  const lim = Number(b.campaign_daily_limit);
  await db.setSetting('campaign_daily_limit', b.campaign_daily_limit === undefined || b.campaign_daily_limit === '' || !Number.isFinite(lim) ? DEFAULT_SETTINGS.campaign_daily_limit : Math.max(0, Math.min(100000, Math.floor(lim))));
  await audit(req, 'admin.settings_changed', { detail: { before, after: await settings() } });
  res.flash('success', 'Parâmetros salvos.');
  res.redirect(303, '/admin/parametros');
});
// ---------- Integrações: configuradas pela própria tela ----------
const integrations = require('../lib/integrations');
const delivery = require('../lib/delivery');

function integrationStatus(id) {
  const m = config;
  switch (id) {
    case 'mercadopago': return [MODE_LABEL[m.mp.mode], m.mp.mode === 'mp_live' ? 'ok' : m.mp.mode === 'mp_test' ? 'info' : m.mp.mode === 'simulator' ? 'warn' : 'danger'];
    case 'paypal': return [{ simulator: 'Simulador local (demonstração)', test: 'Sandbox (testes)', live: 'Produção', blocked_undecided: 'Bloqueado: defina quem recebe o dinheiro', disabled: 'Não configurado' }[m.paypal.mode], m.paypal.mode === 'live' ? 'ok' : m.paypal.mode === 'test' ? 'info' : 'warn'];
    case 'picpay': return [{ simulator: 'Simulador local (demonstração)', live: 'Produção', blocked_undecided: 'Bloqueado: defina quem recebe o dinheiro', disabled: 'Não configurado' }[m.picpay.mode], m.picpay.mode === 'live' ? 'ok' : 'warn'];
    case 'payment_methods': {
      const off = payments.unavailableSelected();
      const on = payments.availableMethods();
      if (!m.paymentMethods.length) return ['Nenhum meio selecionado', 'danger'];
      return [`Oferecidos: ${on.map((x) => x.label).join(', ') || 'nenhum'}${off.length ? ` · ${off.length} marcado(s) ainda não pronto(s)` : ''}`, !on.length ? 'danger' : off.length ? 'warn' : 'ok'];
    }
    case 'pix_bank': {
      const v = m.pixBankVerified;
      return {
        disabled: [m.pixBank.bank ? 'Incompleto: faltam credenciais, certificado ou chave Pix' : 'Não configurado', m.pixBank.bank ? 'warn' : 'muted'],
        unverified: ['Configurado, não testado', 'warn'],
        test: [`Funcionando (homologação) desde ${v ? fmtDateTime(v.at) : '—'}`, 'info'],
        live: [`Funcionando desde ${v ? fmtDateTime(v.at) : '—'}`, 'ok'],
        blocked_undecided: ['Testado, mas bloqueado: defina quem recebe o dinheiro', 'warn'],
      }[m.pixBank.mode] || ['—', 'muted'];
    }
    case 'mail': return m.mail.mode === 'smtp' ? [`Enviando por ${m.mail.smtpHost}`, 'ok'] : ['Não configurado: e-mails ficam só registrados', 'warn'];
    case 'messaging': return m.messaging.mode === 'twilio' ? ['Twilio ativo', 'ok'] : ['Desativado', 'muted'];
    case 'google': return [{ live: 'Ativo', simulator: 'Simulador local (demonstração)', disabled: 'Desativado: botão do Google oculto' }[m.google.mode], m.google.mode === 'live' ? 'ok' : 'warn'];
    case 'cnpj': { const p = require('../lib/cnpjProvider').current(); return p ? [`Ativa: ${p.name}`, 'ok'] : [m.cnpj.provider === 'http' ? 'Outro fornecedor sem endereço da API: manual' : 'Manual: dados ficam pendentes de verificação', 'warn']; }
    case 'cep': return m.cep.provider ? ['Ativa: ViaCEP (reserva BrasilAPI)', 'ok'] : ['Desativada: endereço preenchido manualmente', 'muted'];
    case 'youtube': {
      if (m.youtube.enabled !== 'on') return ['Desativado: vídeos ocultos', 'muted'];
      if (!m.youtube.apiKey) return ['Ativo, sem chave: vídeos não conferidos', 'info'];
      // Só mostra "conferida" depois de um teste (ou uso) bem-sucedido desta chave
      const k = require('../lib/youtube').keyCheck();
      if (!k) return ['Ativo, chave configurada (use "Testar chave" para conferir)', 'info'];
      return k.ok ? [`Ativo, chave conferida em ${fmtDateTime(k.at)}`, 'ok'] : ['Chave recusada pelo YouTube: vídeos não conferidos', 'warn'];
    }
    case 'analytics': return m.analytics.ga || m.analytics.metaPixel ? ['Configurado (só com consentimento)', 'ok'] : ['Não configurado', 'muted'];
    default: return ['—', 'muted'];
  }
}

const { integrationField, copyField } = require('../views/integrationField');

r.get('/integracoes', async (req, res) => {
  const open = String(req.query.abrir || '');
  await require('../lib/youtube').loadKeyCheck();
  await require('../lib/ai').loadChecks(); // resultado dos testes dos provedores de IA, para o resumo da Central de IA
  const specs = integrations.SPEC.filter((s) => s.page !== 'ia'); // os de IA ficam na Central de IA
  const groups = [...new Set(integrations.SPEC.map((s) => s.group))];
  const cards = {};
  for (const s of specs) {
    const fields = await integrations.formState(s.id);
    const [label, tone] = integrationStatus(s.id);
    const tests = s.id === 'mail' ? html`<form method="post" action="/admin/integracoes/mail/teste" class="test-form">${csrf(req)}<label for="t-mail">Enviar e-mail de teste para</label><div class="test-row"><input type="email" id="t-mail" name="to" value="${req.user.email}" required><button class="btn btn-ghost">Enviar teste</button></div></form>`
      : s.id === 'messaging' ? html`<form method="post" action="/admin/integracoes/messaging/teste" class="test-form">${csrf(req)}<label for="t-phone">Enviar mensagem de teste para</label><div class="test-row"><input type="tel" id="t-phone" name="to" placeholder="(11) 99999-0000" required><select name="channel" aria-label="Canal"><option value="whatsapp">WhatsApp</option><option value="sms">SMS</option></select><button class="btn btn-ghost">Enviar teste</button></div></form>`
      : s.id === 'cnpj' ? html`<form method="post" action="/admin/integracoes/cnpj/teste" class="test-form">${csrf(req)}<label for="t-cnpj">Testar consulta com o CNPJ</label><div class="test-row"><input type="text" id="t-cnpj" name="cnpj" inputmode="numeric" data-mask="cnpj" required><button class="btn btn-ghost">Testar</button></div></form>`
      : s.id === 'cep' ? html`<form method="post" action="/admin/integracoes/cep/teste" class="test-form">${csrf(req)}<label for="t-cep">Testar consulta com o CEP</label><div class="test-row"><input type="text" id="t-cep" name="cep" inputmode="numeric" value="66010-000" required><button class="btn btn-ghost">Testar</button></div></form>`
      : s.id === 'youtube' ? html`<form method="post" action="/admin/integracoes/youtube/teste" class="test-form">${csrf(req)}<button class="btn btn-ghost">Testar chave</button></form>`
      : s.id === 'pix_bank' ? pixBankPanel(req)
      : s.id === 'mercadopago' ? mpOauthPanel()
      : s.id === 'payment_methods' ? paymentMethodsWarning() : '';
    cards[s.id] = html`<details class="card integration" id="int-${s.id}" ${open === s.id ? 'open' : ''}>
      <summary><span class="int-title">${s.title}</span>${badge(label, tone)}</summary>
      <p class="muted">${s.help.replaceAll('{BASE}', config.baseUrl)}</p>
      <form method="post" action="/admin/integracoes/${s.id}" autocomplete="off" ${s.multipart ? raw('enctype="multipart/form-data"') : ''}>${csrf(req)}${fields.map((f) => integrationField(f))}<button class="btn">Salvar ${s.title}</button></form>
      ${tests}</details>`;
  }
  const wh = await db.all('SELECT * FROM webhook_events ORDER BY id DESC LIMIT 30');
  res.page({ title: 'Integrações', wide: true, body: html`${nav('/admin/integracoes')}
  ${tip('Senhas, tokens e chaves ficam criptografados no banco e nunca aparecem de volta na tela. As alterações valem na hora, sem reiniciar o site, e ficam registradas na auditoria.')}
  ${groups.map((g) => html`<h2 class="int-group">${g}</h2>${g === 'Inteligência artificial' ? aiHubCard() : specs.filter((s) => s.group === g).map((s) => cards[s.id])}`)}
  <section class="card"><h2>Últimos webhooks recebidos</h2>${table(['Data', 'Provedor', 'Recurso', 'Assinatura', 'Resultado'], wh.map((w) => [fmtDateTime(w.received_at), w.provider, w.resource_id, w.signature_ok ? 'válida' : 'inválida', w.result || '—']))}</section>` });
});

/** Cartão de entrada da Central de IA (provedores e funções têm tela própria em /admin/ia). */
function aiHubCard() {
  const [label, tone] = require('./adminAi').summary();
  return html`<section class="card integration" id="int-central-ia"><div class="int-hub"><span class="int-title">Central de IA</span>${badge(label, tone)}</div>
    <p class="muted">Claude (Anthropic), OpenAI, Google Gemini e serviços compatíveis com OpenAI (DeepSeek, Groq, OpenRouter...). Para cada função — análise de documentos, assistente de conteúdo, agente de divulgação e atendente virtual — escolha o provedor principal e o de reserva, ligue ou desligue e defina o limite mensal por organização. Mostra o uso do mês.</p>
    <p><a class="btn" href="/admin/ia">Abrir a Central de IA</a></p></section>`;
}
/** Conexão das contas Mercado Pago dos organizadores (OAuth/marketplace). */
function mpOauthPanel() {
  const ready = require('../lib/mpOauth').ready();
  return html`<div class="alert ${ready ? 'alert-info' : 'alert-warn'}"><strong>Contas dos organizadores (marketplace):</strong>
    ${ready ? 'conexão disponível — organizadores que escolherem "Na minha conta" já podem conectar o Mercado Pago deles.' : `conexão indisponível — preencha o client id e o client secret do aplicativo${config.mp.webhookSecret ? '' : ' e a chave secreta das notificações'}.`}
    Regras (comissão, modelos liberados, retenção automática): <a href="/admin/recebimentos">Recebimentos e repasses</a>.</div>
    ${copyField('mp-redirect', 'URL de redirecionamento para cadastrar no aplicativo do Mercado Pago', require('../lib/mpOauth').redirectUri())}`;
}
function paymentMethodsWarning() {
  const off = payments.unavailableSelected();
  if (!off.length) return '';
  const why = { disabled: 'não configurado', unverified: 'configurado, aguardando a cobrança de teste', blocked_undecided: 'bloqueado até definir quem recebe o dinheiro' };
  const many = off.length > 1;
  return html`<div class="alert alert-warn" role="status"><strong>Atenção:</strong> ${off.map((m, i) => html`${i ? '; ' : ''}${m.label} (${why[m.mode] || 'indisponível'})`)}. ${many ? 'Esses meios estão marcados, mas não aparecem para o atleta até ficarem prontos.' : 'Esse meio está marcado, mas não aparece para o atleta até ficar pronto.'}</div>`;
}
function pixBankPanel(req) {
  const pb = config.pixBank; const p = pixBank.preset(pb); const ep = pixBank.endpoints(pb);
  const ready = pb.mode !== 'disabled';
  const ci = pixBank.certInfo(pb);
  const presets = Object.values(pixBank.PRESETS).map((x) => [x.label, x.production.base, x.sandbox.base, x.production.token, x.scopes || '—', x.certType === 'pfx' ? '.pfx/.p12' : '.crt + .key', x.check ? 'Confira na documentação do banco' : 'Sugestão; confira no portal do banco']);
  return html`
    ${p ? html`<div class="alert ${p.check ? 'alert-warn' : 'alert-info'}"><strong>${p.label}</strong> — ${p.note} Endereços em uso: API <code>${ep.base || '—'}</code>, token <code>${ep.token || '—'}</code>, escopos <code>${ep.scopes || '(nenhum)'}</code>.${p.check ? ' Os endereços sugeridos para este banco não puderam ser confirmados: confira na documentação do banco e corrija nos campos acima se preciso.' : ''}</div>` : ''}
    ${ci ? html`<p class="muted">Certificado: ${ci.subject} — válido até ${fmtDateTime(ci.validTo)}.</p>` : ''}
    ${p ? copyField('pix-webhook', 'Endereço do webhook (o botão "Registrar webhook" já cadastra no banco)', pixBank.webhookUrl(pb)) : html`<p class="muted">Webhook: <code>${config.baseUrl}/webhooks/pix/(banco)</code></p>`}
    <ol class="muted"><li>Preencha os dados acima e salve.</li><li>Testar conexão (confere credenciais e certificado).</li><li>Registrar webhook.</li><li>Gerar a cobrança de teste de R$ 0,01 e pagá-la pelo app de qualquer banco.</li></ol>
    <p class="muted">O status só passa a "Funcionando" quando a cobrança de teste for paga e confirmada pelo banco; antes disso o Pix não aparece para o atleta.</p>
    ${ready ? html`<div class="test-row">
      <form method="post" action="/admin/integracoes/pix_bank/token" class="test-form">${csrf(req)}<button class="btn btn-ghost">Testar conexão</button></form>
      <form method="post" action="/admin/integracoes/pix_bank/webhook" class="test-form">${csrf(req)}<button class="btn btn-ghost">Registrar webhook</button></form>
      <form method="post" action="/admin/integracoes/pix_bank/teste" class="test-form">${csrf(req)}<button class="btn btn-ghost">Gerar cobrança de teste de R$ 0,01</button></form></div>`
    : html`<p class="muted">Preencha banco, client id, certificado e chave Pix e salve para liberar os testes.</p>`}
    <details><summary>Sugestões de cada banco (editáveis nos campos acima)</summary>${table(['Banco', 'API (produção)', 'API (homologação)', 'Token (produção)', 'Escopos', 'Certificado', 'Observação'], presets)}
    <p class="muted">${Object.values(pixBank.COMING_SOON).join(' · ')}</p></details>`;
}
const pixBank = require('../lib/pixBank');
const payments = require('../lib/payments');
const pixBack = (res) => res.redirect(303, '/admin/integracoes?abrir=pix_bank#int-pix_bank');
r.post('/integracoes/pix_bank', upload(1).fields([{ name: 'cert', maxCount: 1 }, { name: 'key', maxCount: 1 }, { name: 'pfx', maxCount: 1 }]), csrfAfterMultipart, async (req, res) => {
  const files = Object.fromEntries(Object.entries(req.files || {}).map(([k, v]) => [k, v[0]]));
  let summary;
  try { summary = await integrations.save('pix_bank', req.body, files); }
  catch (e) { if (!(e instanceof UserError)) throw e; res.flash('error', e.message); return pixBack(res); }
  await audit(req, 'integration.updated', { entity: 'integration', entityId: 'pix_bank', detail: { ...summary, files_sent: Object.keys(files) } });
  res.flash('success', `Pix direto no banco: configuração salva e aplicada.${config.pixBank.mode === 'unverified' ? ' Agora gere a cobrança de teste de R$ 0,01 para liberar o Pix aos atletas.' : ''}`);
  pixBack(res);
});
r.post('/integracoes/pix_bank/token', async (req, res) => {
  let ok = false;
  try { await pixBank.token(config.pixBank, { force: true }); ok = true; res.flash('success', 'Conexão com o banco funcionando: token obtido com o certificado.'); }
  catch (e) { res.flash('error', `Falha no teste: ${pixBank.describeError(e)}`); }
  await audit(req, 'integration.test', { entity: 'integration', entityId: 'pix_bank:token', detail: { ok } });
  pixBack(res);
});
r.post('/integracoes/pix_bank/webhook', async (req, res) => {
  let ok = false;
  try { const url = await pixBank.registerWebhook(); ok = true; res.flash('success', `Webhook registrado no banco: ${url}`); }
  catch (e) { res.flash('error', `Falha ao registrar o webhook: ${pixBank.describeError(e)}`); }
  await audit(req, 'integration.test', { entity: 'integration', entityId: 'pix_bank:webhook', detail: { ok } });
  pixBack(res);
});
r.post('/integracoes/pix_bank/teste', async (req, res) => {
  if (config.pixBank.mode === 'disabled') { res.flash('error', 'Configure e salve o Pix direto no banco antes do teste.'); return pixBack(res); }
  try {
    const c = await pixBank.chargeFor({ isTest: true, amountCents: 1, expiresAt: new Date(Date.now() + 30 * 60000).toISOString(), description: 'Teste de integração IaraRun (R$ 0,01)', userId: req.user.id });
    await audit(req, 'integration.test', { entity: 'integration', entityId: 'pix_bank:cobranca', detail: { txid: c.txid } });
    res.redirect(303, `/admin/integracoes/pix_bank/teste/${c.txid}`);
  } catch (e) {
    await audit(req, 'integration.test', { entity: 'integration', entityId: 'pix_bank:cobranca', detail: { ok: false } });
    res.flash('error', `Falha ao gerar a cobrança de teste: ${pixBank.describeError(e)}`); pixBack(res);
  }
});
r.get('/integracoes/pix_bank/teste/:txid', async (req, res) => {
  const ch = await db.one('SELECT * FROM pix_charges WHERE txid=? AND is_test=1', String(req.params.txid));
  if (!ch) throw new NotFound();
  const v = config.pixBankVerified;
  const done = !!(v && v.txid === ch.txid);
  const box = await require('../views/pixTestCharge').testChargeBox(req, ch, { done, doneText: done ? `Pagamento confirmado pelo banco em ${fmtDateTime(v.at)}. A integração está funcionando.` : '',
    verifyAction: `/admin/integracoes/pix_bank/teste/${ch.txid}/verificar`, newAction: '/admin/integracoes/pix_bank/teste', backHref: '/admin/integracoes?abrir=pix_bank#int-pix_bank', backLabel: 'Voltar às integrações' });
  res.page({ title: 'Cobrança de teste Pix', body: html`${nav('/admin/integracoes')}${box}` });
});
r.post('/integracoes/pix_bank/teste/:txid/verificar', async (req, res) => {
  const txid = String(req.params.txid);
  try {
    const out = await pixBank.checkTestCharge(txid);
    if (out.ok) res.flash('success', `Pagamento de teste confirmado pelo banco. Pix direto no banco: Funcionando.${out.refunded ? ' O R$ 0,01 foi devolvido.' : ''}`);
    else res.flash('warn', out.reason === 'mismatch' ? 'O banco devolveu dados diferentes da cobrança criada (valor ou chave): não confirmado.' : 'O banco ainda não registrou o pagamento desta cobrança.');
    await audit(req, 'integration.test', { entity: 'integration', entityId: 'pix_bank:verificacao', detail: { txid, ok: out.ok } });
  } catch (e) { res.flash('error', `Falha na consulta: ${pixBank.describeError(e)}`); }
  res.redirect(303, `/admin/integracoes/pix_bank/teste/${encodeURIComponent(txid)}`);
});
r.post('/integracoes/youtube/teste', async (req, res) => {
  let ok = false;
  try { await require('../lib/youtube').testKey(); ok = true; res.flash('success', 'Chave da YouTube Data API funcionando.'); }
  catch (e) { res.flash('error', `Falha no teste: ${String(e.message).slice(0, 200)}`); }
  await audit(req, 'integration.test', { entity: 'integration', entityId: 'youtube', detail: { ok } });
  res.redirect(303, '/admin/integracoes?abrir=youtube#int-youtube');
});
// Endereço antigo da integração "Análise de documentos com IA": agora na Central de IA
r.post('/integracoes/doc_ai/teste', (req, res) => res.redirect(303, '/admin/ia?abrir=ai_fn_doc_analysis#int-ai_fn_doc_analysis'));
r.post('/integracoes/mail/teste', async (req, res) => {
  const to = String(req.body.to || '').trim();
  try { await delivery.testEmail(to); res.flash('success', `E-mail de teste enviado para ${to}. Confira a caixa de entrada e o spam.`); }
  catch (e) { res.flash('error', `Falha no envio: ${String(e.message).slice(0, 200)}`); }
  await audit(req, 'integration.test', { entity: 'integration', entityId: 'mail' });
  res.redirect(303, '/admin/integracoes?abrir=mail#int-mail');
});
r.post('/integracoes/messaging/teste', async (req, res) => {
  const channel = req.body.channel === 'sms' ? 'sms' : 'whatsapp';
  try { await delivery.testMessage(channel, req.body.to); res.flash('success', `Mensagem de teste enviada por ${channel === 'sms' ? 'SMS' : 'WhatsApp'}.`); }
  catch (e) { res.flash('error', `Falha no envio: ${String(e.message).slice(0, 200)}`); }
  await audit(req, 'integration.test', { entity: 'integration', entityId: `messaging:${channel}` });
  res.redirect(303, '/admin/integracoes?abrir=messaging#int-messaging');
});
r.post('/integracoes/cnpj/teste', async (req, res) => {
  const lk = await require('../lib/cnpjProvider').lookup(req.body.cnpj);
  if (lk.ok) res.flash('success', `Consulta funcionando (${lk.sourceName}): ${lk.data.legal_name}${lk.data.cnpj_status ? ` — situação ${lk.data.cnpj_status}` : ''}.`);
  else res.flash('error', `Teste da consulta de CNPJ: ${lk.message}`);
  await audit(req, 'integration.test', { entity: 'integration', entityId: 'cnpj', detail: { ok: lk.ok, error: lk.error || null } });
  res.redirect(303, '/admin/integracoes?abrir=cnpj#int-cnpj');
});
r.post('/integracoes/cep/teste', async (req, res) => {
  const lk = await require('../lib/cepProvider').lookup(req.body.cep);
  if (lk.ok) res.flash('success', `Consulta funcionando (${lk.sourceName}): ${[lk.data.street, lk.data.district, `${lk.data.city}/${lk.data.state}`].filter(Boolean).join(', ')}.`);
  else res.flash('error', `Teste da consulta de CEP: ${lk.message}`);
  await audit(req, 'integration.test', { entity: 'integration', entityId: 'cep', detail: { ok: lk.ok, error: lk.error || null } });
  res.redirect(303, '/admin/integracoes?abrir=cep#int-cep');
});
r.post('/integracoes/:id', async (req, res) => {
  const id = String(req.params.id);
  if (!integrations.byId[id]) throw new NotFound();
  const summary = await integrations.save(id, req.body);
  await audit(req, 'integration.updated', { entity: 'integration', entityId: id, detail: summary });
  res.flash('success', `${integrations.byId[id].title}: configuração salva e aplicada.`);
  const page = integrations.byId[id].page === 'ia' ? '/admin/ia' : '/admin/integracoes';
  res.redirect(303, `${page}?abrir=${encodeURIComponent(id)}#int-${id}`);
});

// Mensagens enviadas: só destinatário, assunto e situação (o conteúdo pode ter links de acesso pessoais)
r.get('/mensagens', async (req, res) => {
  const mails = await db.all('SELECT id, to_email, subject, category, status, attempts, error, created_at, sent_at FROM outbox ORDER BY id DESC LIMIT 100');
  const msgs = await db.all('SELECT id, channel, to_phone, category, status, error, created_at, sent_at FROM message_log ORDER BY id DESC LIMIT 100');
  const ST = { local: ['Só registrado (não enviado: sem provedor ou fora de produção)', 'muted'], queued: ['Na fila', 'info'], sending: ['Enviando', 'info'], retry: ['Nova tentativa', 'warn'], sent: ['Enviado', 'ok'], failed: ['Falhou', 'danger'], cancelled: ['Cancelado', 'muted'] };
  const st = (s) => badge(...(ST[s] || [s, 'muted']));
  const maskPhone = (p) => String(p || '').replace(/(\+\d{2})(\d{2})\d+(\d{4})$/, '$1 $2 •••• $3');
  res.page({ title: 'Mensagens', wide: true, body: html`${nav('/admin/mensagens')}
  <section class="card"><h2>E-mails</h2>${table(['Data', 'Para', 'Assunto', 'Tipo', 'Situação', 'Tentativas', 'Erro'], mails.map((m) => [fmtDateTime(m.created_at), m.to_email, m.subject, m.category, st(m.status), String(m.attempts), m.error || '—']), { emptyMsg: 'Nenhum e-mail registrado.' })}
  ${mails.some((m) => m.status === 'failed') ? html`<form method="post" action="/admin/mensagens/reenviar">${csrf(req)}<button class="btn btn-ghost">Tentar de novo os que falharam</button></form>` : ''}</section>
  <section class="card"><h2>SMS e WhatsApp</h2>${table(['Data', 'Canal', 'Para', 'Tipo', 'Situação', 'Erro'], msgs.map((m) => [fmtDateTime(m.created_at), m.channel === 'sms' ? 'SMS' : 'WhatsApp', maskPhone(m.to_phone), m.category, st(m.status), m.error || '—']), { emptyMsg: 'Nenhuma mensagem registrada.' })}</section>` });
});
r.post('/mensagens/reenviar', async (req, res) => {
  const r1 = await db.run("UPDATE outbox SET status='retry', attempts=0 WHERE status='failed'");
  // códigos de confirmação de telefone (category verification) vencem em minutos: não são reenviados
  await db.run(`UPDATE message_log m SET status='queued', attempts=0 FROM users u WHERE u.id=m.user_id AND m.status='failed' AND m.category<>'verification' AND COALESCE((u.notify_prefs::jsonb ->> m.channel), 'false') = 'true'`);
  delivery.kick();
  await audit(req, 'messages.retry', { detail: { emails: r1.changes } });
  res.flash('info', 'Mensagens com falha voltaram para a fila de envio.');
  res.redirect(303, '/admin/mensagens');
});
// ---------- Banners da página inicial ----------
const TZ = 'America/Sao_Paulo';
const bannerState = (b, now = new Date().toISOString()) => (!b.active ? ['Inativo', 'muted'] : b.starts_utc && b.starts_utc > now ? ['Agendado', 'info'] : b.ends_utc && b.ends_utc <= now ? ['Encerrado', 'muted'] : ['No ar', 'ok']);
function bannerForm(req, b = {}) {
  const action = b.id ? `/admin/banners/${b.id}` : '/admin/banners';
  return html`<form method="post" action="${action}" enctype="multipart/form-data" class="card" novalidate>${csrf(req)}<h2>${b.id ? 'Editar banner' : 'Novo banner'}</h2>
    <div class="field"><label for="hb-img">Imagem${b.id ? '' : raw(' <span class="req" aria-hidden="true">*</span>')}</label><input type="file" id="hb-img" name="image" accept="image/png,image/jpeg,image/webp" data-preview="hb-prev" ${b.id ? '' : 'required'}><small class="hint">JPG, PNG ou WEBP até 3 MB. Recomendado 1600×600 (proporção 8:3); o texto fica sobre a parte de baixo.</small>
    <img id="hb-prev" class="cover-prev" alt="Prévia do banner" ${b.image_path ? raw(`src="/media/${b.image_path}"`) : raw('hidden')}></div>
    <div class="row">${field('title', 'Título', { value: b.title, required: true, attrs: 'maxlength="80"', id: 'hb-title' })}${field('subtitle', 'Subtítulo (opcional)', { value: b.subtitle, attrs: 'maxlength="140"', id: 'hb-sub' })}</div>
    <div class="row">${field('link', 'Link (opcional)', { value: b.link, id: 'hb-link', placeholder: '/e/minha-corrida ou https://…', hint: 'Caminho interno começando com "/" ou endereço https://.' })}${field('button_text', 'Texto do botão', { value: b.button_text, id: 'hb-btn', placeholder: 'Inscreva-se', attrs: 'maxlength="30"' })}</div>
    <div class="row">${field('starts_local', 'Início (opcional)', { type: 'datetime-local', value: utcToZonedInput(b.starts_utc, TZ), id: 'hb-start', hint: 'Horário de Brasília.' })}${field('ends_local', 'Fim (opcional)', { type: 'datetime-local', value: utcToZonedInput(b.ends_utc, TZ), id: 'hb-end' })}${field('sort', 'Ordem', { type: 'number', value: b.sort ?? '', id: 'hb-sort', attrs: 'min="0"' })}</div>
    ${field('active', 'Ativo', { type: 'checkbox', value: b.id ? b.active : 1, id: 'hb-active' })}
    <div class="actions"><button class="btn">${b.id ? 'Salvar alterações' : 'Cadastrar banner'}</button>${b.id ? html` <a class="btn btn-ghost" href="/admin/banners">Cancelar</a>` : ''}</div></form>`;
}
r.get('/banners', async (req, res) => {
  const list = await db.all('SELECT * FROM home_banners ORDER BY sort, id');
  const editing = req.query.editar ? list.find((b) => Number(b.id) === Number(req.query.editar)) : null;
  res.page({ title: 'Banners', wide: true, body: html`${nav('/admin/banners')}${tip('Os banners ativos e dentro do período aparecem em carrossel na página inicial, logo abaixo da busca. Sem banners no ar, a área não aparece.')}
  ${table(['', 'Banner', 'Link', 'Período', 'Situação', 'Ordem', ''], list.map((b, i) => { const [l, t] = bannerState(b); return [html`<img class="banner-thumb" src="/media/${b.image_path}" alt="">`, html`<strong>${b.title}</strong>${b.subtitle ? html`<br><span class="muted">${b.subtitle}</span>` : ''}`, b.link || '—', `${b.starts_utc ? fmtDateTime(b.starts_utc, TZ) : 'Imediato'} – ${b.ends_utc ? fmtDateTime(b.ends_utc, TZ) : 'sem fim'}`, badge(l, t),
    html`<form method="post" action="/admin/banners/${b.id}/mover" class="inline">${csrf(req)}<button class="btn btn-ghost btn-sm" name="dir" value="up" ${i === 0 ? 'disabled' : ''} aria-label="Subir ${b.title}">↑</button><button class="btn btn-ghost btn-sm" name="dir" value="down" ${i === list.length - 1 ? 'disabled' : ''} aria-label="Descer ${b.title}">↓</button></form>`,
    html`<div class="row-actions"><a href="/admin/banners?editar=${b.id}#hb-title" aria-label="Editar banner ${b.title}">Editar</a><form method="post" action="/admin/banners/${b.id}/status" class="inline">${csrf(req)}<button class="linklike" aria-label="${b.active ? 'Desativar' : 'Ativar'} banner ${b.title}">${b.active ? 'Desativar' : 'Ativar'}</button></form><form method="post" action="/admin/banners/${b.id}/excluir" class="inline" data-confirm="Excluir o banner ${b.title}?">${csrf(req)}<button class="linklike danger" aria-label="Excluir banner ${b.title}">Excluir</button></form></div>`]; }), { emptyMsg: 'Nenhum banner cadastrado.' })}
  ${await requestsBlock(req)}
  ${bannerForm(req, editing || {})}` });
});

// Pedidos de destaque feitos por organizadores (aba Divulgação do evento)
async function requestsBlock(req) {
  const pend = await db.all(`SELECT q.*, e.name event_name, e.slug, o.trade_name, o.legal_name, u.email requester_email FROM home_banner_requests q JOIN events e ON e.id=q.event_id JOIN organizations o ON o.id=q.org_id LEFT JOIN users u ON u.id=q.requested_by WHERE q.status='pending' ORDER BY q.id`);
  const period = (q) => `${q.starts_utc ? fmtDateTime(q.starts_utc, TZ) : 'Imediato'} – ${q.ends_utc ? fmtDateTime(q.ends_utc, TZ) : 'sem fim'}`;
  return html`<section class="card" id="pedidos"><h2>Pedidos de destaque dos organizadores ${pend.length ? badge(`${pend.length} pendente(s)`, 'warn') : ''}</h2>
  ${pend.length ? html`<ul class="banner-requests">${pend.map((q) => html`<li><img src="/media/${q.image_path}" alt="Imagem proposta para ${q.title}">
    <div><strong>${q.title}</strong>${q.subtitle ? html`<br><span class="muted">${q.subtitle}</span>` : ''}<br><span class="muted">Evento: <a href="/e/${q.slug}" target="_blank" rel="noopener">${q.event_name}</a> · ${q.trade_name || q.legal_name} · ${period(q)} · pedido em ${fmtDateTime(q.created_at, TZ)}</span></div>
    <div class="row-actions"><form method="post" action="/admin/banners-pedidos/${q.id}/aprovar" class="inline">${csrf(req)}<button class="btn btn-sm" aria-label="Aprovar destaque ${q.title}">Aprovar</button></form>
    <form method="post" action="/admin/banners-pedidos/${q.id}/recusar" class="inline">${csrf(req)}<label class="sr-only" for="rq-${q.id}">Motivo da recusa de ${q.title}</label><input id="rq-${q.id}" name="reason" placeholder="Motivo da recusa" maxlength="300" required> <button class="btn btn-ghost btn-sm danger" aria-label="Recusar destaque ${q.title}">Recusar</button></form></div></li>`)}</ul>` : html`<p class="muted">Nenhum pedido pendente. Organizadores pedem destaque na aba Divulgação do evento.</p>`}</section>`;
}
r.post('/banners-pedidos/:id/:acao', async (req, res) => {
  const acao = req.params.acao;
  if (!['aprovar', 'recusar'].includes(acao)) throw new NotFound();
  const q = await db.one("SELECT q.*, e.name event_name, e.slug, e.status event_status FROM home_banner_requests q JOIN events e ON e.id=q.event_id WHERE q.id=?", Number(req.params.id));
  if (!q) throw new NotFound('Pedido não encontrado.');
  if (q.status !== 'pending') throw new UserError('Este pedido já foi analisado.');
  const requester = q.requested_by ? await db.one('SELECT email FROM users WHERE id=?', q.requested_by) : null;
  if (acao === 'aprovar') {
    if (q.event_status === 'draft') throw new UserError('O evento ainda é um rascunho. Aprove o destaque depois que ele for publicado.');
    if (q.event_status === 'cancelled') throw new UserError('O evento foi cancelado: recuse o pedido (o destaque levaria a um evento cancelado).');
    if (q.ends_utc && q.ends_utc <= nowIso()) throw new UserError(`O período pedido já terminou (${fmtDateTime(q.ends_utc, TZ)}): o banner nunca apareceria. Recuse o pedido e oriente o organizador a pedir de novo com outro período.`);
    const bid = await db.tx(async () => {
      const sort = (await db.one('SELECT COALESCE(MAX(sort),0)+1 n FROM home_banners')).n;
      const id = Number((await db.run('INSERT INTO home_banners(image_path,title,subtitle,link,button_text,starts_utc,ends_utc,active,sort,created_by) VALUES(?,?,?,?,?,?,?,1,?,?)', q.image_path, q.title, q.subtitle, `/e/${q.slug}`, 'Ver evento', q.starts_utc, q.ends_utc, sort, req.user.id)).lastInsertRowid);
      const up = await db.run("UPDATE home_banner_requests SET status='approved', banner_id=?, decided_by=?, decided_at=? WHERE id=? AND status='pending'", id, req.user.id, nowIso(), q.id);
      if (!up.changes) throw new UserError('Este pedido já foi analisado.');
      return id;
    });
    await audit(req, 'admin.home_banner_request.approved', { orgId: q.org_id, entity: 'home_banner_request', entityId: q.id, detail: { banner: bid, event: q.event_id } });
    if (requester) await sendMail(requester.email, `Destaque aprovado — ${q.event_name}`, `O pedido de destaque "${q.title}" do evento ${q.event_name} foi aprovado e entra na página inicial ${q.starts_utc ? `a partir de ${fmtDateTime(q.starts_utc, TZ)}` : 'agora'}${q.ends_utc ? ` até ${fmtDateTime(q.ends_utc, TZ)}` : ''}.

${config.baseUrl}/`);
    res.flash('success', 'Pedido aprovado: o banner foi criado e está na lista abaixo.');
  } else {
    const reason = String(req.body.reason || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!reason) throw new UserError('Informe o motivo da recusa.');
    const up = await db.run("UPDATE home_banner_requests SET status='rejected', reason=?, decided_by=?, decided_at=? WHERE id=? AND status='pending'", reason, req.user.id, nowIso(), q.id);
    if (!up.changes) throw new UserError('Este pedido já foi analisado.');
    await audit(req, 'admin.home_banner_request.rejected', { orgId: q.org_id, entity: 'home_banner_request', entityId: q.id, detail: { reason } });
    if (requester) await sendMail(requester.email, `Destaque não aprovado — ${q.event_name}`, `O pedido de destaque "${q.title}" do evento ${q.event_name} não foi aprovado.

Motivo: ${reason}

Você pode enviar um novo pedido na aba Divulgação do evento.`);
    res.flash('success', 'Pedido recusado. O organizador foi avisado por e-mail.');
  }
  res.redirect(303, '/admin/banners#pedidos');
});
function bannerData(req, cur = {}) {
  const b = req.body;
  const title = String(b.title || '').trim().slice(0, 80);
  if (!title) throw new UserError('Informe o título do banner.');
  const starts = zonedToUtc(b.starts_local, TZ), ends = zonedToUtc(b.ends_local, TZ);
  if (starts && ends && ends <= starts) throw new UserError('O fim deve ser depois do início.');
  const img = checkFile(req.file, ['image/png', 'image/jpeg', 'image/webp'], 'Imagem');
  if (!img && !cur.image_path) throw new UserError('Envie a imagem do banner.');
  return { image_path: img ? store(img, { isPrivate: false }) : cur.image_path, title, subtitle: String(b.subtitle || '').trim().slice(0, 140) || null, link: safeLink(b.link), button_text: String(b.button_text || '').trim().slice(0, 30) || null,
    starts_utc: starts, ends_utc: ends, active: b.active ? 1 : 0, sort: b.sort !== undefined && b.sort !== '' ? Math.max(0, Number(b.sort) || 0) : cur.sort ?? null };
}
const bannerUpload = [upload(3).single('image'), (req, res, next) => ((req.headers['content-type'] || '').startsWith('multipart') ? csrfAfterMultipart(req, res, next) : next())];
r.post('/banners', ...bannerUpload, async (req, res) => {
  const d = bannerData(req);
  if (d.sort == null) d.sort = (await db.one('SELECT COALESCE(MAX(sort),0)+1 n FROM home_banners')).n;
  const id = Number((await db.run('INSERT INTO home_banners(image_path,title,subtitle,link,button_text,starts_utc,ends_utc,active,sort,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)', d.image_path, d.title, d.subtitle, d.link, d.button_text, d.starts_utc, d.ends_utc, d.active, d.sort, req.user.id)).lastInsertRowid);
  await audit(req, 'admin.home_banner.created', { entity: 'home_banner', entityId: id, detail: { title: d.title } });
  res.flash('success', 'Banner cadastrado.');
  res.redirect(303, '/admin/banners');
});
const loadBanner = async (req) => { const b = await db.one('SELECT * FROM home_banners WHERE id=?', Number(req.params.id)); if (!b) throw new NotFound('Banner não encontrado.'); return b; };
r.post('/banners/:id', ...bannerUpload, async (req, res) => {
  const cur = await loadBanner(req); const d = bannerData(req, cur);
  await db.run('UPDATE home_banners SET image_path=?, title=?, subtitle=?, link=?, button_text=?, starts_utc=?, ends_utc=?, active=?, sort=?, updated_at=? WHERE id=?', d.image_path, d.title, d.subtitle, d.link, d.button_text, d.starts_utc, d.ends_utc, d.active, d.sort ?? 0, nowIso(), cur.id);
  await audit(req, 'admin.home_banner.updated', { entity: 'home_banner', entityId: cur.id, detail: { title: d.title } });
  res.flash('success', 'Banner atualizado.');
  res.redirect(303, '/admin/banners');
});
r.post('/banners/:id/:acao', async (req, res) => {
  const b = await loadBanner(req); const acao = req.params.acao;
  if (acao === 'status') await db.run('UPDATE home_banners SET active=?, updated_at=? WHERE id=?', b.active ? 0 : 1, nowIso(), b.id);
  else if (acao === 'excluir') await db.run('DELETE FROM home_banners WHERE id=?', b.id);
  else if (acao === 'mover') await db.tx(async () => {
    const list = await db.all('SELECT id FROM home_banners ORDER BY sort, id');
    const i = list.findIndex((x) => Number(x.id) === Number(b.id)); const j = req.body.dir === 'up' ? i - 1 : i + 1;
    if (j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
    for (const [k, x] of list.entries()) await db.run('UPDATE home_banners SET sort=? WHERE id=?', k + 1, x.id);
  });
  else throw new UserError('Ação inválida.');
  await audit(req, `admin.home_banner.${{ status: b.active ? 'deactivated' : 'activated', excluir: 'deleted', mover: 'moved' }[acao]}`, { entity: 'home_banner', entityId: b.id, detail: { title: b.title } });
  res.flash('success', { status: b.active ? 'Banner desativado.' : 'Banner ativado.', excluir: 'Banner excluído.', mover: 'Ordem atualizada.' }[acao]);
  res.redirect(303, '/admin/banners');
});

r.get('/auditoria', async (req, res) => {
  const q = req.query;
  const where = []; const p = [];
  if (q.acao) { where.push('l.action ILIKE ?'); p.push(`%${q.acao}%`); }
  if (q.org) { where.push('l.org_id=?'); p.push(Number(q.org)); }
  const logs = await db.all(`SELECT l.*, u.email FROM audit_log l LEFT JOIN users u ON u.id=l.user_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY l.id DESC LIMIT 300`, ...p);
  res.page({ title: 'Auditoria', wide: true, body: html`${nav('/admin/auditoria')}<form class="inline-filters filters">${field('acao', 'Ação contém', { value: q.acao })}${field('org', 'ID da organização', { value: q.org })}<button class="btn">Filtrar</button></form>
  ${table(['Data', 'Usuário', 'Org.', 'Ação', 'Entidade', 'Detalhe', 'IP'], logs.map((l) => [fmtDateTime(l.created_at), l.email || '—', l.org_id ?? '—', l.action, l.entity ? `${l.entity} ${l.entity_id || ''}` : '—', (l.detail || '').slice(0, 160), l.ip || '—']))}` });
});
r.nav = nav; // usado por outras telas da administração (ex.: Visitas)
module.exports = r;
