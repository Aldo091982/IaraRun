'use strict';
const express = require('express');
const db = require('../db');
const config = require('../config');
const { html, raw, brl, fmtDateTime, fmtDuration, fmtPace, parseDuration, json, UserError, nowIso, toCsv, maskCpf, randomToken } = require('../lib/util');
const { fmtCpf } = require('../lib/docs');
const { assertCan, can, eventForOrg } = require('../lib/orgs');
const { publicStatus, PUBLIC_STATUS, eventStats } = require('../lib/events');
const { cancelRegistration } = require('../lib/orders');
const kitStock = require('../lib/kitStock');
const kitPickup = require('../lib/kitPickup');
const payments = require('../lib/payments');
const results = require('../lib/results');
const { audit, sendMail } = require('../lib/core');
const { requireOrg, upload, csrfAfterMultipart } = require('../lib/guards');
const { csrf, field, badge, table, tip, empty, errorsBox, ASSET_V } = require('../views/layout');
const share = require('../lib/share');
const ai = require('../lib/ai');
const promoAgent = require('../lib/promoAgent');
const attendant = require('../lib/attendant');
const QRCode = require('qrcode');

const r = express.Router();
r.use((req, res, next) => (req.path.startsWith('/cadastro') ? next('router') : next()));
r.use(requireOrg);

const REG_STATUS = { reserved: ['Reservada (aguardando pagamento)', 'warn'], confirmed: ['Confirmada', 'ok'], cancelled: ['Cancelada', 'muted'], refunded: ['Reembolsada', 'muted'], expired: ['Reserva expirada', 'muted'] };
const REQ_TYPE = { cancel: 'Cancelamento com reembolso', modality: 'Troca de modalidade', shirt: 'Troca de camiseta', transfer: 'Transferência de titularidade' };
async function ev(req, p) { const e = await eventForOrg(Number(req.params.id), req.org.id); if (p) assertCan(req.member, p, e.id); else if (req.member.eventIds && !req.member.eventIds.includes(e.id)) assertCan(req.member, '__none__', e.id); return e; }
const tabs = async (req, e, active) => html`<p><a href="/organizador/eventos">← Eventos</a></p><div class="org-head"><div><h1>${e.name}</h1><p class="muted">${fmtDateTime(e.start_utc, e.timezone)} · ${e.city || ''}/${e.state || ''}</p></div>${badge(PUBLIC_STATUS[await publicStatus(e)].label, PUBLIC_STATUS[await publicStatus(e)].tone)}</div>
<nav class="subnav" aria-label="Evento">${[['', 'Visão geral', null], ['/inscritos', 'Inscritos', 'registrations'], ['/solicitacoes', 'Solicitações', 'registrations'], ['/comunicacao', 'Comunicação', 'communication'], ['/divulgacao', 'Divulgação', 'communication'], ['/campanhas', 'Campanhas', 'communication'], ['/atendente', 'Atendente virtual', 'registrations'], ['/checkin', 'Kits e check-in', 'kits'], ['/estoque', 'Estoque do kit', 'kits'], ['/resultados', 'Resultados', 'timing']].filter(([, , p]) => !p || can(req.member, p, e.id)).map(([h, l]) => html`<a href="/organizador/eventos/${e.id}${h}" ${active === h ? raw('aria-current="page"') : ''}>${l}</a>`)}</nav>`;

r.get('/eventos/:id', async (req, res) => {
  const e = await ev(req); const s = await eventStats(e.id);
  const mods = await db.all('SELECT m.*, (SELECT COUNT(*) FROM registrations g WHERE g.modality_id=m.id AND g.status=\'confirmed\') n FROM modalities m WHERE event_id=?', e.id);
  const exc = await db.all("SELECT x.*, o.code FROM payment_exceptions x JOIN orders o ON o.id=x.order_id WHERE o.event_id=? AND x.status='open'", e.id);
  const stock = (await kitStock.stockRows(e.id)).flatMap((g) => g.rows.map((x) => ({ ...x, kit: g.kit.name })));
  const funnel = await db.one(`SELECT COUNT(*) started, SUM(CASE WHEN status IN ('paid','free') THEN 1 ELSE 0 END) done, SUM(CASE WHEN status='expired' THEN 1 ELSE 0 END) abandoned, SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) pending FROM orders WHERE event_id=? AND kind='registration'`, e.id);
  res.page({ title: e.name, wide: true, body: html`${await tabs(req, e, '')}
  ${exc.length ? html`<div class="alert alert-error"><strong>${exc.length} exceção(ões) de pagamento para resolver:</strong><ul>${exc.map((x) => html`<li>Pedido ${x.code}: ${x.reason}</li>`)}</ul>${can(req.member, 'finance', e.id) ? html`<a href="/organizador/eventos/${e.id}/solicitacoes">Resolver</a>` : ''}</div>` : ''}
  <section class="kpis"><div class="kpi"><span>Confirmadas</span><strong>${s.confirmed}</strong></div><div class="kpi"><span>Reservas em pagamento</span><strong>${s.reserved}</strong></div><div class="kpi"><span>Receita bruta confirmada</span><strong>${can(req.member, 'finance', e.id) ? brl(s.gross) : '—'}</strong></div><div class="kpi"><span>Cancel./reembolsos</span><strong>${s.cancelled}</strong></div><div class="kpi"><span>Kits entregues</span><strong>${s.kits_delivered}</strong></div><div class="kpi"><span>Solicitações abertas</span><strong>${s.open_requests}</strong></div></section>
  <p class="muted">Atualizado em ${fmtDateTime(nowIso(), e.timezone)} (recarregue para atualizar).</p>
  <div class="cols"><section class="card col-main"><h2>Vagas por modalidade</h2>${table(['Modalidade', 'Confirmadas', 'Limite'], mods.map((m) => [m.name, String(m.n), m.capacity ?? 'Sem limite']))}
  <h2>Estoque do kit</h2>${table(['Kit', 'Item', 'Reservado/vendido', 'Estoque', 'Disponível'], stock.map((x) => [x.kit, x.label, String(x.used), x.stock ?? 'Sem controle', html`${x.available ?? '—'} ${x.level ? badge(...x.level) : ''}`]), { emptyMsg: 'Nenhum kit com estoque cadastrado.' })}
  ${can(req.member, 'kits', e.id) ? html`<p><a href="/organizador/eventos/${e.id}/estoque">Gerenciar estoque do kit →</a></p>` : ''}
  <h2>Conversão</h2><p class="muted">Pedidos iniciados no período do evento. "Abandono" = reserva expirada sem pagamento; difere de "pagamento pendente" (aguardando confirmação do provedor).</p>
  ${table(['Pedidos iniciados', 'Concluídos', 'Pendentes', 'Abandonados', 'Conversão'], [[String(funnel.started || 0), String(funnel.done || 0), String(funnel.pending || 0), String(funnel.abandoned || 0), funnel.started ? `${Math.round((funnel.done / funnel.started) * 100)}%` : '—']])}</section>
  <aside class="col-side card"><h2>Ações</h2>
  ${can(req.member, 'events', e.id) ? html`<p><a class="btn btn-block" href="/organizador/eventos/${e.id}/editar">Editar evento</a></p><p><a class="btn btn-ghost btn-block" href="/e/${e.slug}" target="_blank">Ver página pública</a></p>
  ${e.status === 'published' ? html`<form method="post" action="/organizador/eventos/${e.id}/status">${csrf(req)}<input type="hidden" name="status" value="closed"><button class="btn btn-ghost btn-block">Encerrar inscrições</button></form>` : ''}
  ${e.status === 'closed' ? html`<form method="post" action="/organizador/eventos/${e.id}/status">${csrf(req)}<input type="hidden" name="status" value="published"><button class="btn btn-ghost btn-block">Reabrir inscrições</button></form>` : ''}
  ${['published', 'closed'].includes(e.status) ? html`<form method="post" action="/organizador/eventos/${e.id}/status">${csrf(req)}<input type="hidden" name="status" value="completed"><button class="btn btn-ghost btn-block">Marcar como concluído</button></form>` : ''}
  <form method="post" action="/organizador/eventos/${e.id}/duplicar">${csrf(req)}<button class="btn btn-ghost btn-block">Duplicar como rascunho</button></form>
  ${e.status !== 'cancelled' ? html`<form method="post" action="/organizador/eventos/${e.id}/status" data-confirm="Cancelar o evento? Inscritos serão avisados.">${csrf(req)}<input type="hidden" name="status" value="cancelled"><button class="btn btn-danger btn-block">Cancelar evento</button></form>` : ''}` : html`<p class="muted">Seu perfil não edita o evento.</p>`}</aside></div>` });
});

// ---------- Inscritos ----------
async function regQuery(e, q) {
  const where = ['g.event_id=?']; const p = [e.id];
  if (q.status) { where.push('g.status=?'); p.push(q.status); }
  if (q.modalidade) { where.push('g.modality_id=?'); p.push(Number(q.modalidade)); }
  if (q.q) { where.push('(g.name ILIKE ? OR g.bib=? OR g.cpf ILIKE ? OR o.code=?)'); p.push(`%${q.q}%`, q.q, `%${String(q.q).replace(/\D/g, '') || '§'}%`, q.q); }
  return await db.all(`SELECT g.*, m.name modality, c.name category, k.name kit, o.code, o.status order_status, o.total_cents, (SELECT picked_at FROM kit_pickups WHERE registration_id=g.id) picked FROM registrations g JOIN orders o ON o.id=g.order_id JOIN modalities m ON m.id=g.modality_id LEFT JOIN categories c ON c.id=g.category_id LEFT JOIN kits k ON k.id=g.kit_id WHERE ${where.join(' AND ')} ORDER BY g.id DESC LIMIT 1000`, ...p);
}
r.get('/eventos/:id/inscritos', async (req, res) => {
  const e = await ev(req, 'registrations'); const q = req.query;
  const rows = await regQuery(e, q); const mods = await db.all('SELECT id,name FROM modalities WHERE event_id=?', e.id);
  const donations = rows.some((g) => g.donation_item);
  res.page({ title: 'Inscritos', wide: true, body: html`${await tabs(req, e, '/inscritos')}
  <form class="filters inline-filters">${field('q', 'Nome, CPF, nº ou pedido', { value: q.q })}${field('status', 'Situação', { value: q.status, options: [['', 'Todas'], ...Object.entries(REG_STATUS).map(([k, v]) => [k, v[0]])] })}${field('modalidade', 'Modalidade', { value: q.modalidade, options: [['', 'Todas'], ...mods.map((m) => [m.id, m.name])] })}<button class="btn">Filtrar</button>
  <a class="btn btn-ghost" href="/organizador/eventos/${e.id}/inscritos.csv?${new URLSearchParams(q)}">Exportar CSV</a></form>
  <p class="muted">${rows.length} registro(s). CPFs mascarados na listagem; a exportação completa é registrada em auditoria.</p>
  ${donations ? html`<p class="muted">Inscrições por doação de alimento: confira e receba o item na retirada do kit (coluna "Doação").</p>` : ''}
  ${table(['Nº', 'Nome', 'CPF', 'Modalidade', 'Categoria', 'Kit/camiseta', ...(donations ? ['Doação'] : []), 'Pedido', 'Situação', 'Kit'], rows.map((g) => [g.bib || '—', g.name + (g.guardian_name ? ` (resp.: ${g.guardian_name})` : ''), maskCpf(g.cpf), g.modality, g.category || '—', `${g.kit || '—'} ${g.kit_size || ''}`, ...(donations ? [g.donation_item || '—'] : []), g.code, badge(...REG_STATUS[g.status]), g.picked ? html`<a href="/organizador/eventos/${e.id}/retiradas/${g.id}" aria-label="Comprovante da retirada do kit de ${g.name}">${badge('Entregue', 'ok')}</a>` : '—']))}` });
});
r.get('/eventos/:id/inscritos.csv', async (req, res) => {
  const e = await ev(req, 'registrations');
  const rows = await regQuery(e, req.query);
  const qs = await db.all('SELECT * FROM questions WHERE event_id=?', e.id);
  await audit(req, 'export.registrations', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { count: rows.length } });
  res.type('text/csv').attachment(`inscritos-${e.slug}.csv`).send(toCsv(rows, [
    { label: 'Número', key: 'bib' }, { label: 'Nome', key: 'name' }, { label: 'CPF', value: (g) => fmtCpf(g.cpf) }, { label: 'Nascimento', key: 'birth_date' }, { label: 'Sexo', key: 'gender' }, { label: 'E-mail', key: 'email' },
    { label: 'Responsável', key: 'guardian_name' }, { label: 'Modalidade', key: 'modality' }, { label: 'Categoria', key: 'category' }, { label: 'Kit', key: 'kit' }, { label: 'Camiseta', key: 'kit_size' }, { label: 'Equipe', key: 'team_name' },
    { label: 'Pedido', key: 'code' }, { label: 'Situação', value: (g) => REG_STATUS[g.status][0] }, { label: 'Valor', value: (g) => (g.price_cents / 100).toFixed(2) }, { label: 'Doação (item)', key: 'donation_item' }, { label: 'Regulamento (versão)', key: 'regulation_version' }, { label: 'Aceite em', key: 'regulation_accepted_at' },
    ...qs.map((q) => ({ label: `${q.label} (v${q.version})`, value: (g) => json(g.answers, {})[q.id]?.value ?? '' }))]));
});

// ---------- Solicitações, reembolsos e exceções ----------
r.get('/eventos/:id/solicitacoes', async (req, res) => {
  const e = await ev(req, 'registrations');
  const reqs = await db.all("SELECT q.*, g.name, g.bib, g.price_cents, o.code, o.status order_status FROM requests q JOIN registrations g ON g.id=q.registration_id JOIN orders o ON o.id=g.order_id WHERE g.event_id=? ORDER BY q.status='open' DESC, q.id DESC", e.id);
  const exc = await db.all("SELECT x.*, o.code, o.total_cents FROM payment_exceptions x JOIN orders o ON o.id=x.order_id WHERE o.event_id=? ORDER BY x.status='open' DESC, x.id DESC", e.id);
  const fin = can(req.member, 'finance', e.id);
  res.page({ title: 'Solicitações', wide: true, body: html`${await tabs(req, e, '/solicitacoes')}
  <section class="card"><h2>Solicitações dos atletas</h2>${tip('Cancelamentos com reembolso exigem permissão financeira. O valor é estornado pelo provedor de pagamento e a vaga volta ao estoque.')}
  ${table(['Data', 'Atleta', 'Tipo', 'Detalhes', 'Situação', 'Decisão'], reqs.map((q) => [fmtDateTime(q.created_at, e.timezone), `${q.name} (${q.bib || q.code})`, REQ_TYPE[q.type] || q.type, `${q.reason || ''} ${q.type !== 'cancel' ? JSON.stringify(json(q.payload)) : ''}`,
    q.status === 'open' ? badge('Aberta', 'warn') : badge(`${q.status === 'approved' ? 'Aprovada' : 'Recusada'}${q.refund_cents ? ` · reembolso ${brl(q.refund_cents)}` : ''}`, q.status === 'approved' ? 'ok' : 'muted'),
    q.status === 'open' ? html`<form method="post" action="/organizador/eventos/${e.id}/solicitacoes/${q.id}" class="stack">${csrf(req)}${q.type === 'cancel' ? field('refund', 'Valor do reembolso (R$)', { value: (q.price_cents / 100).toFixed(2).replace('.', ','), id: `rf-${q.id}` }) : ''}${field('response', 'Resposta ao atleta', { id: `rs-${q.id}` })}
      <button name="decisao" value="approve" class="btn btn-sm" ${q.type === 'cancel' && !fin ? 'disabled' : ''}>Aprovar</button> <button name="decisao" value="deny" class="btn btn-sm btn-ghost">Recusar</button></form>` : q.response || '']), { emptyMsg: 'Nenhuma solicitação.' })}</section>
  <section class="card"><h2>Exceções de pagamento</h2><p class="muted">Ex.: pagamento aprovado após a reserva expirar, sem vaga disponível. A inscrição não foi confirmada para não ultrapassar a capacidade.</p>
  ${table(['Pedido', 'Motivo', 'Situação', ''], exc.map((x) => [x.code, x.reason, x.status === 'open' ? badge('Aberta', 'danger') : badge(x.resolution || 'Resolvida', 'ok'),
    x.status === 'open' && fin ? html`<form method="post" action="/organizador/eventos/${e.id}/excecoes/${x.id}" class="inline">${csrf(req)}<button name="acao" value="refund" class="btn btn-sm">Reembolsar integralmente</button> <button name="acao" value="force" class="btn btn-sm btn-ghost" data-confirm="Confirmar mesmo assim? Isso pode exceder a capacidade planejada.">Confirmar acima do limite</button></form>` : '']), { emptyMsg: 'Nenhuma exceção.' })}</section>` });
});
r.post('/eventos/:id/solicitacoes/:rid', async (req, res) => {
  const e = await ev(req, 'registrations');
  const q = await db.one("SELECT q.*, g.order_id, g.price_cents, g.event_id FROM requests q JOIN registrations g ON g.id=q.registration_id WHERE q.id=? AND g.event_id=? AND q.status='open'", Number(req.params.rid), e.id);
  if (!q) throw new UserError('Solicitação não encontrada.');
  const approve = req.body.decisao === 'approve';
  let refundCents = null;
  if (approve && q.type === 'cancel') {
    assertCan(req.member, 'finance', e.id);
    const order = await db.one('SELECT * FROM orders WHERE id=?', q.order_id);
    refundCents = Math.max(0, Math.round(Number(String(req.body.refund || '0').replace(/\./g, '').replace(',', '.')) * 100));
    if (refundCents > 0) await payments.refund(order, refundCents, req);
    await cancelRegistration(q.registration_id, refundCents > 0 ? 'refunded' : 'cancelled');
  }
  if (approve && q.type === 'shirt') { const pl = json(q.payload); await db.run('UPDATE registrations SET kit_size=? WHERE id=?', pl.kit_size, q.registration_id); }
  if (approve && q.type === 'transfer') {
    // Novo titular: QR Code novo (o antigo, as impressões e as cópias salvas no aparelho deixam de valer na retirada)
    // e quem fez a inscrição deixa de ver o ingresso (transferred_at). O novo titular vê pelo e-mail confirmado.
    const pl = json(q.payload); const email = String(pl.email || '').trim().toLowerCase() || null;
    await db.run('UPDATE registrations SET name=?, cpf=?, birth_date=?, gender=?, email=?, user_id=NULL, qr_token=?, transferred_at=? WHERE id=?', pl.name, pl.cpf, pl.birth_date, pl.gender, email, randomToken(18), nowIso(), q.registration_id);
    if (email) await sendMail(email, `Inscrição transferida para você — ${e.name}`, `Olá, ${String(pl.name || '').replace(/\s+/g, ' ').trim().slice(0, 80)}!\n\nA inscrição em ${e.name} foi transferida para o seu nome, a pedido do titular anterior, e aprovada pela organização do evento.\n\nPara ver o ingresso com o QR Code de retirada do kit, entre no site com este e-mail (${email}) — se ainda não tem conta, crie uma gratuitamente e confirme o e-mail — e abra:\n${config.baseUrl}/minha-conta/ingressos/${q.registration_id}\n\nO QR Code anterior deixou de valer.`);
  }
  await db.run('UPDATE requests SET status=?, response=?, decided_by=?, decided_at=?, refund_cents=? WHERE id=?', approve ? 'approved' : 'denied', req.body.response || null, req.user.id, nowIso(), refundCents, q.id);
  const u = await db.one('SELECT email FROM users WHERE id=?', q.user_id);
  await sendMail(u.email, `Sua solicitação foi ${approve ? 'aprovada' : 'recusada'} — ${e.name}`, `${REQ_TYPE[q.type]}: ${approve ? 'aprovada' : 'recusada'}. ${req.body.response || ''}${refundCents ? ` Reembolso de ${brl(refundCents)} solicitado ao provedor de pagamento; o prazo de estorno depende do meio de pagamento.` : ''}`);
  await audit(req, 'request.decided', { orgId: req.org.id, entity: 'request', entityId: q.id, detail: { approve, refundCents } });
  res.redirect(303, `/organizador/eventos/${e.id}/solicitacoes`);
});
r.post('/eventos/:id/excecoes/:xid', async (req, res) => {
  const e = await ev(req, 'finance');
  const x = await db.one("SELECT x.*, o.id oid FROM payment_exceptions x JOIN orders o ON o.id=x.order_id WHERE x.id=? AND o.event_id=? AND x.status='open'", Number(req.params.xid), e.id);
  if (!x) throw new UserError('Exceção não encontrada.');
  const order = await db.one('SELECT * FROM orders WHERE id=?', x.oid);
  if (req.body.acao === 'refund') {
    // pedido em exceção: status temporário para permitir o estorno
    await db.run("UPDATE orders SET status='paid' WHERE id=?", order.id);
    let rf;
    try { rf = await payments.refund({ ...order, status: 'paid' }, order.total_cents, req); }
    catch (e) { await db.run('UPDATE orders SET status=? WHERE id=?', order.status, order.id); throw e; } // nada foi devolvido
    await db.run("UPDATE registrations SET status='refunded', cancelled_at=? WHERE order_id=?", nowIso(), order.id);
    // Pix em processamento no banco: a consulta periódica confirma (ou abre nova exceção se o banco não devolver)
    await db.run("UPDATE payment_exceptions SET status='resolved', resolution=? WHERE id=?", rf?.pending ? 'Devolução Pix solicitada (em processamento no banco)' : 'Reembolsado', x.id);
  } else {
    await db.tx(async () => {
      await db.run("UPDATE orders SET status='paid', paid_at=? WHERE id=?", nowIso(), order.id);
      await db.run("UPDATE registrations SET status='confirmed', confirmed_at=? WHERE order_id=?", nowIso(), order.id);
      await db.run("UPDATE order_items SET status='paid' WHERE order_id=?", order.id);
      for (const g of await db.all('SELECT * FROM registrations WHERE order_id=? AND bib IS NULL', order.id)) { const max = (await db.one("SELECT MAX(CAST(bib AS INTEGER)) m FROM registrations WHERE event_id=? AND bib ~ '^[0-9]+$'", e.id)).m || 0; await db.run('UPDATE registrations SET bib=? WHERE id=?', String(max + 1), g.id); }
      await db.run("UPDATE payment_exceptions SET status='resolved', resolution='Confirmado acima do limite pelo organizador' WHERE id=?", x.id);
    });
  }
  await audit(req, 'payment_exception.resolved', { orgId: req.org.id, entity: 'order', entityId: order.id, detail: { acao: req.body.acao } });
  res.redirect(303, `/organizador/eventos/${e.id}/solicitacoes`);
});

// ---------- Comunicação ----------
// ---------- Divulgação: links rápidos com banner e descrição ----------
const PRESETS = {
  instagram: { label: 'Instagram', utm_source: 'instagram', utm_medium: 'social' },
  whatsapp: { label: 'WhatsApp', utm_source: 'whatsapp', utm_medium: 'mensagem' },
  facebook: { label: 'Facebook', utm_source: 'facebook', utm_medium: 'social' },
  assessoria: { label: 'Assessoria esportiva', utm_source: 'assessoria', utm_medium: 'parceria' },
  cartaz: { label: 'Cartaz / QR Code', utm_source: 'cartaz', utm_medium: 'qrcode' },
};
const link404 = () => new UserError('Link não encontrado.', 404);
r.get('/eventos/:id/divulgacao', async (req, res) => {
  const e = await ev(req, 'communication');
  await share.defaultLink(e, req.user.id);
  const links = await db.all(`SELECT l.*, (SELECT COUNT(*) FROM registrations g JOIN orders o ON o.id=g.order_id WHERE o.share_link_id=l.id AND g.status='confirmed') regs
    FROM share_links l WHERE l.event_id=? AND NOT EXISTS (SELECT 1 FROM campaigns c WHERE c.share_link_id=l.id) ORDER BY l.is_default DESC, l.id`, e.id);
  const coupons = await db.all('SELECT code FROM coupons WHERE event_id=? AND active=1 ORDER BY code', e.id);
  const meta = share.eventMeta(e); const text = share.shortText(e);
  const host = new URL(require('../config').baseUrl).host;
  const published = e.status !== 'draft';
  res.page({ title: 'Divulgação', wide: true, body: html`${await tabs(req, e, '/divulgacao')}
  ${published ? '' : html`<div class="alert alert-warn">O evento ainda é um rascunho: os links só funcionam depois da publicação.</div>`}
  <div class="share-top"><section class="card"><h2>Como o link aparece no WhatsApp</h2>
    <figure class="wa-preview"><figcaption class="sr-only">Prévia do link no WhatsApp</figcaption><div class="wa-bubble"><div class="wa-card"><img src="${meta.image}" alt="" loading="lazy"><div class="wa-card-text"><strong>${e.name}</strong><span>${text}</span><small>${host}</small></div></div><p class="wa-link">${share.shortUrl(links[0])}</p></div></figure>
    <p class="muted">Banner: ${e.share_banner_path ? 'banner de compartilhamento' : e.cover_path ? 'capa do evento (cadastre um banner 1200×630 para melhor resultado)' : 'imagem padrão da plataforma'}. <a href="/organizador/eventos/${e.id}/editar?etapa=1">Alterar banner e texto</a></p>
    <p class="muted">Depois de trocar o banner, o WhatsApp e o Facebook podem levar algumas horas para atualizar prévias já enviadas.</p></section>
  <section class="card"><h2>Criar link rápido</h2><p>Use um link para cada canal e veja de onde vêm os cliques e as inscrições.</p>
    <form method="post" action="/organizador/eventos/${e.id}/divulgacao" class="quick-presets">${csrf(req)}<p class="hint">Sugestões rápidas (cria na hora):</p><div class="chip-row">${Object.entries(PRESETS).map(([k, p]) => html`<button class="btn btn-ghost btn-sm" name="preset" value="${k}">${p.label}</button>`)}</div></form>
    <details ${req.query.novo ? 'open' : ''}><summary>Personalizar link</summary><form method="post" action="/organizador/eventos/${e.id}/divulgacao" novalidate>${csrf(req)}
    <div class="row">${field('label', 'Nome do link', { required: true, placeholder: 'Ex.: Stories do Instagram', attrs: 'maxlength="60"', id: 'sl-label' })}${field('destination', 'Abrir em', { options: [['event', 'Página do evento'], ['registration', 'Formulário de inscrição']], id: 'sl-dest' })}</div>
    ${field('coupon_code', 'Cupom pré-preenchido (opcional)', { id: 'sl-coupon', options: [['', 'Nenhum'], ...coupons.map((c) => [c.code, c.code])], hint: coupons.length ? 'O cupom já vem preenchido na inscrição.' : 'Cadastre cupons na etapa Pagamentos do evento.' })}
    <div class="row">${field('utm_source', 'utm_source (opcional)', { id: 'sl-src', placeholder: 'instagram' })}${field('utm_medium', 'utm_medium', { id: 'sl-med', placeholder: 'social' })}${field('utm_campaign', 'utm_campaign', { id: 'sl-camp', placeholder: 'lote-1' })}</div>
    <button class="btn">Criar link</button></form></details></section></div>
  ${await agentBlock(req, e, links.find((l) => l.is_default) || links[0])}
  ${await highlightBlock(req, e)}
  <section class="card"><h2>Seus links</h2>${links.length ? html`<ul class="share-links">${links.map((l) => { const url = share.shortUrl(l); return html`<li class="share-link ${l.active ? '' : 'is-off'}">
    <div class="sl-head"><strong>${l.label}</strong> ${l.is_default ? badge('Padrão', 'info') : ''} ${l.active ? '' : badge('Desativado', 'muted')}
      <span class="muted">${l.destination === 'registration' ? 'Abre a inscrição' : 'Abre a página do evento'}${l.coupon_code ? ` · cupom ${l.coupon_code}` : ''}${l.utm_source ? ` · ${[l.utm_source, l.utm_medium, l.utm_campaign].filter(Boolean).join(' / ')}` : ''}</span></div>
    <div class="sl-url"><input value="${url}" readonly aria-label="Link curto ${l.label}" onfocus="this.select()"><button type="button" class="btn btn-sm" data-copy="${url}">Copiar</button></div>
    <div class="sl-stats"><span><strong>${String(l.clicks)}</strong> clique(s)</span><span><strong>${String(l.regs)}</strong> inscrição(ões) confirmada(s)</span></div>
    ${l.active ? html`<div class="share-buttons" role="group" aria-label="Compartilhar ${l.label}">${share.shareTargets(url, e.name, text).map(([k, lb, href]) => html`<a class="share-btn share-${k}" href="${href}" rel="noopener" target="_blank">${lb}</a>`)}
      <a class="share-btn" href="/organizador/eventos/${e.id}/divulgacao/${l.id}/qr.png" download="qrcode-${l.code}.png">QR Code (PNG)</a></div>` : ''}
    <form method="post" action="/organizador/eventos/${e.id}/divulgacao/${l.id}/status" class="inline">${csrf(req)}<button class="linklike ${l.active ? 'danger' : ''}">${l.active ? 'Desativar link' : 'Reativar link'}</button></form></li>`; })}</ul>` : empty('Nenhum link criado.')}
  <p class="muted">Cliques contam uma vez a cada 30 minutos por pessoa; robôs das redes que geram a prévia não contam. Inscrições contam quando o pedido feito a partir do link é confirmado. Os links das campanhas (e-mail, WhatsApp e SMS) aparecem com os resultados na aba <a href="/organizador/eventos/${e.id}/campanhas">Campanhas</a>.</p></section>` });
});
// Pedido de destaque na página inicial (analisado pela administração em Administração › Banners)
const HL_STATUS = { pending: ['Aguardando análise', 'warn'], approved: ['Aprovado', 'ok'], rejected: ['Recusado', 'danger'] };
const HL_TZ = 'America/Sao_Paulo';
async function highlightBlock(req, e) {
  const list = await db.all('SELECT * FROM home_banner_requests WHERE event_id=? ORDER BY id DESC LIMIT 10', e.id);
  const pending = list.some((q) => q.status === 'pending');
  return html`<section class="card" id="destaque"><h2>Pedir destaque na página inicial</h2>
  <p>Peça para o evento aparecer no carrossel da página inicial. A administração da plataforma analisa o pedido e você recebe a resposta por e-mail.</p>
  ${list.length ? html`<ul class="banner-requests">${list.map((q) => html`<li><img src="/media/${q.image_path}" alt=""><div><strong>${q.title}</strong> ${badge(...HL_STATUS[q.status])}<br><span class="muted">Pedido em ${fmtDateTime(q.created_at, HL_TZ)} · ${q.starts_utc ? fmtDateTime(q.starts_utc, HL_TZ) : 'Imediato'} – ${q.ends_utc ? fmtDateTime(q.ends_utc, HL_TZ) : 'sem fim'}</span>${q.status === 'rejected' && q.reason ? html`<br><span>Motivo: ${q.reason}</span>` : ''}</div></li>`)}</ul>` : ''}
  ${e.status === 'draft' ? html`<p class="muted">Publique o evento para pedir destaque.</p>` : e.status === 'cancelled' ? html`<p class="muted">Evento cancelado: não é possível pedir destaque.</p>` : pending ? html`<p class="muted">Há um pedido aguardando análise. Aguarde a resposta para enviar outro.</p>` : html`<form method="post" action="/organizador/eventos/${e.id}/divulgacao/destaque" enctype="multipart/form-data" novalidate>${csrf(req)}
    <div class="field"><label for="hl-img">Imagem <span class="req" aria-hidden="true">*</span></label><input type="file" id="hl-img" name="image" accept="image/png,image/jpeg" required data-preview="hl-prev" aria-describedby="hl-img-hint"><small class="hint" id="hl-img-hint">JPG ou PNG até 3 MB. Recomendado 1600×600 (proporção 8:3); o texto fica sobre a parte de baixo.</small><img id="hl-prev" class="cover-prev" alt="Prévia do destaque" hidden></div>
    <div class="row">${field('title', 'Título', { required: true, value: e.name, attrs: 'maxlength="80"', id: 'hl-title' })}${field('subtitle', 'Subtítulo (opcional)', { attrs: 'maxlength="140"', id: 'hl-sub' })}</div>
    <div class="row">${field('starts_local', 'Início (opcional)', { type: 'datetime-local', id: 'hl-start', hint: 'Horário de Brasília. Em branco: a partir da aprovação.' })}${field('ends_local', 'Fim (opcional)', { type: 'datetime-local', id: 'hl-end', hint: 'Em branco: até a data do evento.' })}</div>
    <button class="btn">Enviar pedido</button></form>`}</section>`;
}
r.post('/eventos/:id/divulgacao/destaque', upload(3).single('image'), (req, res, next) => ((req.headers['content-type'] || '').startsWith('multipart') ? csrfAfterMultipart(req, res, next) : next()), async (req, res) => {
  const e = await ev(req, 'communication');
  const { checkFile, store } = require('../lib/guards');
  const { zonedToUtc } = require('../lib/util');
  if (e.status === 'draft') throw new UserError('Publique o evento antes de pedir destaque.');
  if (e.status === 'cancelled') throw new UserError('Evento cancelado não pode ter destaque na página inicial.');
  if (await db.one("SELECT 1 FROM home_banner_requests WHERE event_id=? AND status='pending'", e.id)) throw new UserError('Já há um pedido de destaque aguardando análise para este evento.');
  const b = req.body;
  const title = String(b.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!title) throw new UserError('Informe o título do destaque.');
  const starts = zonedToUtc(b.starts_local, HL_TZ);
  const ends = zonedToUtc(b.ends_local, HL_TZ) || e.start_utc || null;
  if (starts && ends && ends <= starts) throw new UserError('O fim deve ser depois do início.');
  if (ends && ends <= new Date().toISOString()) throw new UserError('O fim do período já passou.');
  const img = checkFile(req.file, ['image/png', 'image/jpeg'], 'Imagem do destaque');
  if (!img) throw new UserError('Envie a imagem do destaque.');
  const id = Number((await db.run('INSERT INTO home_banner_requests(event_id,org_id,image_path,title,subtitle,starts_utc,ends_utc,requested_by) VALUES(?,?,?,?,?,?,?,?)', e.id, req.org.id, store(img, { isPrivate: false }), title, String(b.subtitle || '').replace(/\s+/g, ' ').trim().slice(0, 140) || null, starts, ends, req.user.id)).lastInsertRowid);
  await audit(req, 'home_banner_request.created', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { request: id, title } });
  res.flash('success', 'Pedido de destaque enviado. Você receberá a resposta por e-mail.');
  res.redirect(303, `/organizador/eventos/${e.id}/divulgacao#destaque`);
});
r.post('/eventos/:id/divulgacao', async (req, res) => {
  const e = await ev(req, 'communication');
  const data = PRESETS[req.body.preset] ? { ...PRESETS[req.body.preset], utm_campaign: e.slug.slice(0, 60) } : req.body;
  const l = await share.createLink(e, data, req.user.id);
  await audit(req, 'share_link.created', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { link: l.id, code: l.code, label: l.label } });
  res.flash('success', `Link "${l.label}" criado: ${share.shortUrl(l)}`);
  res.redirect(303, `/organizador/eventos/${e.id}/divulgacao`);
});
r.post('/eventos/:id/divulgacao/:lid/status', async (req, res) => {
  const e = await ev(req, 'communication');
  const l = await db.one('SELECT * FROM share_links WHERE id=? AND event_id=?', Number(req.params.lid), e.id);
  if (!l) throw link404();
  await db.run('UPDATE share_links SET active=? WHERE id=?', l.active ? 0 : 1, l.id);
  await audit(req, l.active ? 'share_link.deactivated' : 'share_link.activated', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { link: l.id } });
  res.flash('success', l.active ? 'Link desativado: quem abrir verá uma página de link indisponível.' : 'Link reativado.');
  res.redirect(303, `/organizador/eventos/${e.id}/divulgacao`);
});
r.get('/eventos/:id/divulgacao/:lid/qr.png', async (req, res) => {
  const e = await ev(req, 'communication');
  const l = await db.one('SELECT * FROM share_links WHERE id=? AND event_id=?', Number(req.params.lid), e.id);
  if (!l) throw link404();
  const png = await QRCode.toBuffer(share.shortUrl(l), { type: 'png', width: 1024, margin: 2, errorCorrectionLevel: 'M', color: { dark: '#2a0f33', light: '#ffffff' } });
  res.type('png').attachment(`qrcode-${e.slug}-${l.code}.png`).set('Cache-Control', 'private, no-store').send(png);
});

// ---------- Agente de divulgação (IA): rascunhos para Instagram, WhatsApp, e-mail e X ----------
const AI_DRAFT_BADGE = 'Gerado por IA — revise antes de publicar ou enviar';
/** Funções de IA do organizador só para organização ativa (verificada pela plataforma). null = pode usar. */
const aiOrgBlock = (org) => (org?.status === 'active' ? null : 'As funções de inteligência artificial ficam disponíveis depois que a plataforma verificar e ativar a sua organização.');
/** Por que o agente de divulgação não gera agora (null = pode gerar). Distingue desativado de indisponível. */
function promoBlock(org) {
  if (!ai.featureEnabled('promo')) return 'A administração da plataforma não ativou o agente de divulgação.';
  if (!ai.featureReady('promo')) return 'O agente de divulgação está temporariamente indisponível na plataforma. Tente mais tarde.';
  return aiOrgBlock(org);
}
/** Aviso de espera dos botões que chamam a IA (public/js/app.js: form[data-busy]). */
const BUSY = 'Gerando com IA… pode levar até 2 minutos. Não feche a página.';
const busyHint = () => html`<p class="hint busy-hint" data-busy-status aria-live="polite">Pode levar até 2 minutos.</p>`;
function draftItem(req, e, d) {
  const base = `/organizador/eventos/${e.id}/divulgacao/rascunhos/${d.id}`;
  const enc = encodeURIComponent;
  const camp = promoAgent.campaignHref(e, d);
  const opens = d.kind === 'whatsapp' ? [['Abrir no WhatsApp', `https://wa.me/?text=${enc(d.text)}`]]
    : d.kind === 'x' ? [['Abrir no X', `https://twitter.com/intent/tweet?text=${enc(d.text)}`]]
    : d.kind === 'email' ? [['Abrir no programa de e-mail', `mailto:?subject=${enc(d.subject || e.name)}&body=${enc(d.text)}`]] : [];
  return html`<article class="ai-draft" id="rascunho-${d.id}" aria-labelledby="dr-h-${d.id}">
  <header class="ai-draft-head"><h3 id="dr-h-${d.id}">${promoAgent.CHANNELS[d.kind] || d.kind}</h3>${badge(AI_DRAFT_BADGE, 'info')}${d.edited_at ? html` ${badge('Editado', 'muted')}` : ''}
    <span class="muted">Tom ${promoAgent.TONES[d.tone]?.label?.toLowerCase() || '—'} · ${fmtDateTime(d.created_at)}${d.author ? ` · ${d.author}` : ''}${d.provider ? ` · ${ai.providerLabel(d.provider)}` : ''}</span></header>
  <form method="post" action="${base}">${csrf(req)}
    ${d.kind === 'email' ? field('subject', 'Assunto', { value: d.subject, id: `dr-s-${d.id}`, attrs: 'maxlength="150"' }) : ''}
    ${field('text', d.kind === 'email' ? 'Texto do e-mail' : 'Texto', { type: 'textarea', rows: d.kind === 'x' ? 3 : 7, value: d.text, id: `dr-t-${d.id}`, attrs: `maxlength="6000"${d.kind === 'x' ? ' data-x-count' : ''}`, hint: d.kind === 'x' ? `${promoAgent.xLength(d.text)} de ${promoAgent.X_MAX} caracteres (no X, cada link conta 23).` : '' })}
    <div class="ai-draft-actions"><button class="btn btn-sm">Salvar edição</button>
      <button type="button" class="btn btn-ghost btn-sm" data-copy-from="dr-t-${d.id}" data-copied="Texto copiado!">Copiar texto</button>
      ${d.kind === 'email' ? html`<button type="button" class="btn btn-ghost btn-sm" data-copy-from="dr-s-${d.id}" data-copied="Assunto copiado!">Copiar assunto</button>` : ''}
      ${opens.map(([l, href]) => html`<a class="btn btn-ghost btn-sm" href="${href}" rel="noopener" target="_blank">${l}</a>`)}
      ${camp ? html`<a class="btn btn-ghost btn-sm" href="${camp}">Usar em uma campanha</a>` : ''}</div></form>
  <form method="post" action="${base}/excluir" class="inline" data-confirm="Excluir este rascunho?">${csrf(req)}<button class="linklike danger" aria-label="Excluir rascunho de ${promoAgent.CHANNELS[d.kind] || d.kind}">Excluir rascunho</button></form></article>`;
}
async function agentBlock(req, e, link) {
  const blocked = promoBlock(req.org);
  const drafts = await db.all('SELECT d.*, u.name author FROM ai_drafts d LEFT JOIN users u ON u.id=d.created_by WHERE d.event_id=? AND d.org_id=? ORDER BY d.id DESC LIMIT 20', e.id, req.org.id);
  const url = link ? share.shortUrl(link) : null;
  if (blocked && !drafts.length) return html`<section class="card" id="agente"><h2>Agente de divulgação</h2><p class="muted">Sugere textos para Instagram, WhatsApp, e-mail e X com inteligência artificial. Indisponível: ${blocked}</p></section>`;
  return html`<section class="card" id="agente"><h2>Agente de divulgação ${badge('IA', 'info')}</h2>
  <p>Sugere textos para as redes e mensagens usando só os dados públicos do evento (nome, data, local, modalidades, lotes e kits) e o link curto padrão${url ? html` <code>${url}</code>` : ''}, que conta cliques e inscrições em "Seus links".</p>
  <p class="muted">Os textos são gerados por inteligência artificial e ficam salvos aqui como rascunho. Nada é publicado nem enviado automaticamente: revise, edite e copie (ou abra no aplicativo e envie você mesmo).</p>
  ${!blocked ? html`<form method="post" action="/organizador/eventos/${e.id}/divulgacao/agente" class="ai-agent-form" data-busy="${BUSY}">${csrf(req)}
    <fieldset class="chip-checks"><legend>Canais</legend>${Object.entries(promoAgent.CHANNELS).map(([k, l]) => html`<label class="check"><input type="checkbox" name="canais" value="${k}" checked> ${l}</label>`)}</fieldset>
    <div class="row">${field('tom', 'Tom', { options: Object.entries(promoAgent.TONES).map(([k, t]) => [k, t.label]), value: 'animado', id: 'ag-tom' })}
    ${field('destaque', 'Destaque (opcional)', { type: 'textarea', rows: 2, id: 'ag-destaque', attrs: 'maxlength="300"', hint: 'Ex.: "últimos dias do 1º lote". Escreva só informações verdadeiras: a IA usa o que você informar.' })}</div>
    <button class="btn">Gerar sugestões</button>${busyHint()}</form>` : html`<p class="muted">Geração indisponível no momento: ${blocked} Os rascunhos abaixo continuam disponíveis.</p>`}
  ${e.status === 'draft' ? html`<p class="hint">O evento ainda é rascunho: o link só funciona depois da publicação.</p>` : ''}
  ${drafts.length ? html`<h3 class="ai-drafts-title">Rascunhos (${String(drafts.length)})</h3><div class="ai-drafts">${drafts.map((d) => draftItem(req, e, d))}</div>` : ''}</section>`;
}
r.post('/eventos/:id/divulgacao/agente', async (req, res) => {
  const e = await ev(req, 'communication');
  const blocked = promoBlock(req.org);
  if (blocked) throw new UserError(blocked);
  const channels = [].concat(req.body.canais || []).flatMap((s) => String(s).split(','));
  try {
    const out = await promoAgent.generate(e, { channels, tone: req.body.tom, highlight: req.body.destaque, userId: req.user.id, orgId: req.org.id });
    await audit(req, 'promo.ai_generated', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { drafts: out.drafts.map((d) => d.id), channels: out.drafts.map((d) => d.kind), tone: req.body.tom, provider: out.provider, model: out.model } });
    res.flash('success', `${out.drafts.length} rascunho(s) gerado(s) por IA. Revise e ajuste antes de publicar ou enviar.`);
  } catch (err) {
    if (!(err instanceof ai.AIError) && !err.userMessage) throw err;
    res.flash('error', err instanceof ai.AIError ? `Não foi possível gerar os textos. ${ai.userMessage(err)}` : err.userMessage);
  }
  res.redirect(303, `/organizador/eventos/${e.id}/divulgacao#agente`);
});
async function draftOf(req, e) {
  const d = await db.one('SELECT * FROM ai_drafts WHERE id=? AND event_id=? AND org_id=?', Number(req.params.did), e.id, req.org.id);
  if (!d) throw new UserError('Rascunho não encontrado.', 404);
  return d;
}
r.post('/eventos/:id/divulgacao/rascunhos/:did', async (req, res) => {
  const e = await ev(req, 'communication'); const d = await draftOf(req, e);
  const text = String(req.body.text ?? '').replace(/\r\n/g, '\n').trim().slice(0, 6000);
  if (!text) throw new UserError('O texto não pode ficar vazio. Para descartar, use "Excluir rascunho".');
  const subject = d.kind === 'email' ? String(req.body.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 150) || null : null;
  await db.run('UPDATE ai_drafts SET text=?, subject=?, edited_at=? WHERE id=?', text, subject, nowIso(), d.id);
  await audit(req, 'promo.ai_draft_edited', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { draft: d.id } });
  res.flash('success', 'Rascunho salvo.');
  res.redirect(303, `/organizador/eventos/${e.id}/divulgacao#rascunho-${d.id}`);
});
r.post('/eventos/:id/divulgacao/rascunhos/:did/excluir', async (req, res) => {
  const e = await ev(req, 'communication'); const d = await draftOf(req, e);
  await db.run('DELETE FROM ai_drafts WHERE id=?', d.id);
  await audit(req, 'promo.ai_draft_deleted', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { draft: d.id } });
  res.flash('success', 'Rascunho excluído.');
  res.redirect(303, `/organizador/eventos/${e.id}/divulgacao#agente`);
});

// ---------- Atendente virtual (IA) da página do evento: liga/desliga, mensagens e histórico de perguntas ----------
const CHAT_OUTCOME = { answered: ['Respondida', 'ok'], unknown: ['Sem resposta nos dados', 'warn'], limit: ['Limite do mês', 'danger'], error: ['Falha', 'danger'] };
r.get('/eventos/:id/atendente', async (req, res) => {
  const e = await ev(req, 'registrations');
  const fnOn = ai.featureEnabled('support'); const ready = ai.featureReady('support');
  const logs = await db.all('SELECT * FROM ai_chat_log WHERE event_id=? ORDER BY id DESC LIMIT 200', e.id);
  const st = await db.one("SELECT COUNT(*) n, COUNT(*) FILTER (WHERE outcome='unknown') unknown, COUNT(*) FILTER (WHERE outcome IN ('limit','error')) failed FROM ai_chat_log WHERE event_id=?", e.id);
  const tickets = await db.all("SELECT t.*, u.email user_email FROM support_tickets t LEFT JOIN users u ON u.id=t.user_id WHERE t.kind='event' AND t.event_id=? AND t.org_id=? ORDER BY t.status='open' DESC, t.id DESC LIMIT 100", e.id, req.org.id);
  const orgBlock = aiOrgBlock(req.org);
  const fnBadge = ready ? badge('Disponível na plataforma', 'ok') : fnOn ? badge('Ativado pela administração, mas sem provedor de IA pronto', 'warn') : badge('Desativado pela administração da plataforma', 'muted');
  const evBadge = e.ai_chat_enabled ? (ready ? badge('Ligado: aparece na página do evento', 'ok') : badge('Ligado, mas indisponível na plataforma', 'warn')) : badge('Desligado', 'muted');
  const canEdit = can(req.member, 'events', e.id);
  res.page({ title: 'Atendente virtual', wide: true, body: html`${await tabs(req, e, '/atendente')}
  <section class="card"><h2>Atendente virtual ${badge('IA', 'info')}</h2>
    <p>Responde dúvidas na página pública do evento usando <strong>apenas</strong> as informações publicadas: descrição, data, local, modalidades, lotes e preços, kits, retirada, percurso, regulamento, políticas, perguntas frequentes e contatos de atendimento. Quando não encontra a resposta, diz que não sabe e oferece "Falar com o organizador": a mensagem chega aqui embaixo.</p>
    <p>Plataforma: ${fnBadge} · Este evento: ${evBadge}</p>
    <form method="post" action="/organizador/eventos/${e.id}/atendente/status" class="inline">${csrf(req)}${e.ai_chat_enabled
      ? html`<input type="hidden" name="ligar" value="0"><button class="btn btn-ghost">Desligar o atendente virtual</button>`
      : html`<input type="hidden" name="ligar" value="1"><button class="btn" ${fnOn && !orgBlock ? '' : 'disabled'}>Ligar o atendente virtual</button>`}</form>
    ${orgBlock ? html`<p class="hint">${orgBlock}</p>` : ''}
    ${e.ai_chat_enabled && ready ? html` <a class="btn btn-ghost" href="/e/${e.slug}#atendente" target="_blank">Ver na página do evento</a>` : ''}
    <ul class="ai-facts">
      <li>A página mostra o aviso fixo: "${attendant.NOTICE}"</li>
      <li>O atendente não faz inscrições, não cancela, não reembolsa e não abre exceções.</li>
      <li>As respostas são geradas por inteligência artificial a partir das informações publicadas: mantenha a página e o regulamento completos e atualizados.</li>
      <li>Perguntas e respostas ficam guardadas por ${String(attendant.RETENTION_DAYS)} dias, sem nada que identifique quem perguntou (CPF, e-mail e telefone digitados são removidos).</li>
    </ul></section>
  <section class="card" id="chamados"><h2>Mensagens para o organizador</h2>
    <p class="muted">Pedidos de "Falar com o organizador" feitos pela página do evento. A resposta é enviada por e-mail para o contato informado, que autorizou o envio.</p>
    ${table(['Data', 'Contato', 'Mensagem', 'Situação', 'Resposta'], tickets.map((t) => [fmtDateTime(t.created_at, e.timezone), t.user_email || t.contact_email || '—', t.body,
      t.status === 'open' ? badge('Aberta', 'warn') : badge('Respondida', 'ok'),
      t.status === 'open' ? html`<form method="post" action="/organizador/eventos/${e.id}/atendente/chamados/${t.id}" class="stack">${csrf(req)}${field('resposta', 'Resposta', { type: 'textarea', rows: 3, required: true, id: `tk-${t.id}`, attrs: 'maxlength="4000"' })}<button class="btn btn-sm">Responder por e-mail</button></form>` : t.response || '—']), { emptyMsg: 'Nenhuma mensagem recebida.' })}</section>
  <section class="card" id="historico"><h2>Perguntas recebidas</h2>
    <p>${String(st.n)} pergunta(s) nos últimos ${String(attendant.RETENTION_DAYS)} dias · ${String(st.unknown)} sem resposta nas informações publicadas${st.failed ? ` · ${st.failed} não respondida(s) por limite ou falha` : ''}.</p>
    ${tip(html`Perguntas sem resposta mostram o que falta na página do evento. Complete a descrição, o percurso, a retirada de kits ou as perguntas frequentes${canEdit ? html` (<a href="/organizador/eventos/${e.id}/editar?etapa=7">etapa 7 do evento</a>)` : ''}.`)}
    <p class="muted">Respostas marcadas com "IA" foram escritas pela inteligência artificial; as demais são avisos fixos da plataforma (limite do mês, falha técnica ou "não sei responder").</p>
    ${table(['Data', 'Pergunta', 'Resposta', 'Resultado'], logs.map((x) => [fmtDateTime(x.created_at, e.timezone), x.question,
      html`${attendant.fromAi(x.outcome, x.answer) ? html`${badge('IA', 'info')} ` : ''}${x.answer || '—'}`, badge(...(CHAT_OUTCOME[x.outcome] || [x.outcome, 'muted']))]), { emptyMsg: 'Nenhuma pergunta recebida ainda.' })}</section>` });
});
r.post('/eventos/:id/atendente/status', async (req, res) => {
  const e = await ev(req, 'registrations');
  const on = req.body.ligar === '1';
  if (on && !ai.featureEnabled('support')) throw new UserError('O atendente virtual está desativado pela administração da plataforma.');
  if (on && aiOrgBlock(req.org)) throw new UserError(aiOrgBlock(req.org));
  await db.run('UPDATE events SET ai_chat_enabled=?, updated_at=? WHERE id=? AND org_id=?', on ? 1 : 0, nowIso(), e.id, req.org.id);
  await audit(req, on ? 'event.ai_chat_enabled' : 'event.ai_chat_disabled', { orgId: req.org.id, entity: 'event', entityId: e.id });
  res.flash('success', on ? (ai.featureReady('support') ? 'Atendente virtual ligado: já aparece na página do evento.' : 'Atendente virtual ligado. Ele aparece na página quando a administração deixar um provedor de IA pronto.') : 'Atendente virtual desligado.');
  res.redirect(303, `/organizador/eventos/${e.id}/atendente`);
});
r.post('/eventos/:id/atendente/chamados/:tid', async (req, res) => {
  const e = await ev(req, 'registrations');
  const t = await db.one("SELECT t.*, u.email user_email FROM support_tickets t LEFT JOIN users u ON u.id=t.user_id WHERE t.id=? AND t.kind='event' AND t.event_id=? AND t.org_id=? AND t.status='open'", Number(req.params.tid), e.id, req.org.id);
  if (!t) throw new UserError('Mensagem não encontrada ou já respondida.', 404);
  const answer = String(req.body.resposta || '').replace(/\r\n/g, '\n').trim().slice(0, 4000);
  if (!answer) throw new UserError('Escreva a resposta.');
  const to = t.user_email || t.contact_email;
  await db.run("UPDATE support_tickets SET status='answered', response=?, answered_by=?, answered_at=? WHERE id=?", answer, req.user.id, nowIso(), t.id);
  if (to) await sendMail(to, `Resposta da organização — ${e.name}`, `${answer}\n\n---\nSua mensagem:\n${t.body}\n\nEvento: ${config.baseUrl}/e/${e.slug}`);
  await audit(req, 'event_ticket.answered', { orgId: req.org.id, entity: 'ticket', entityId: t.id, detail: { event: e.id } });
  res.flash('success', 'Resposta enviada por e-mail.');
  res.redirect(303, `/organizador/eventos/${e.id}/atendente#chamados`);
});

r.get('/eventos/:id/comunicacao', async (req, res) => {
  const e = await ev(req, 'communication'); const mods = await db.all('SELECT id,name FROM modalities WHERE event_id=?', e.id);
  const sent = await db.all("SELECT * FROM audit_log WHERE org_id=? AND action='communication.sent' AND entity_id=? ORDER BY id DESC LIMIT 20", req.org.id, String(e.id));
  res.page({ title: 'Comunicação', wide: true, body: html`${await tabs(req, e, '/comunicacao')}<section class="card"><h2>Aviso aos inscritos confirmados</h2>
  ${tip('Use para informações operacionais do evento (alterações, retirada de kit, resultados). Respeita as preferências de notificação dos atletas. Para divulgação (promoção do evento), use a aba Campanhas: só recebe quem autorizou.')}
  <form method="post" action="/organizador/eventos/${e.id}/comunicacao">${csrf(req)}${field('modality_id', 'Destinatários', { options: [['', 'Todos os confirmados'], ...mods.map((m) => [m.id, `Somente ${m.name}`])] })}${field('subject', 'Assunto', { required: true })}${field('body', 'Mensagem', { type: 'textarea', rows: 6, required: true })}${config.messaging.mode === 'twilio' ? field('also_phone', 'Também enviar por WhatsApp/SMS para quem autorizou esse tipo de aviso', { type: 'checkbox' }) : ''}<button class="btn">Enviar</button></form></section>
  <section class="card"><h2>Histórico</h2>${table(['Data', 'Assunto', 'Destinatários'], sent.map((s) => { const d = json(s.detail); return [fmtDateTime(s.created_at), d.subject, String(d.count)]; }))}</section>` });
});
r.post('/eventos/:id/comunicacao', async (req, res) => {
  const e = await ev(req, 'communication');
  if (!req.body.subject || !req.body.body) throw new UserError('Informe assunto e mensagem.');
  const list = await db.all(`SELECT DISTINCT COALESCE(g.email, u.email) email FROM registrations g JOIN users u ON u.id=g.buyer_user_id WHERE g.event_id=? AND g.status='confirmed' ${req.body.modality_id ? 'AND g.modality_id=?' : ''}`, e.id, ...(req.body.modality_id ? [Number(req.body.modality_id)] : []));
  let n = 0; for (const x of list) if (x.email && await sendMail(x.email, `[${e.name}] ${req.body.subject}`, req.body.body, 'event_updates')) n++;
  let m = 0;
  if (req.body.also_phone) {
    const users = await db.all(`SELECT DISTINCT g.buyer_user_id id FROM registrations g WHERE g.event_id=? AND g.status='confirmed' ${req.body.modality_id ? 'AND g.modality_id=?' : ''}`, e.id, ...(req.body.modality_id ? [Number(req.body.modality_id)] : []));
    const prefsOk = async (id) => { const u = await db.one('SELECT notify_prefs FROM users WHERE id=?', id); return json(u?.notify_prefs, {}).event_updates !== false; };
    for (const x of users) if (await prefsOk(x.id)) m += await require('../lib/delivery').queueUserMessage(x.id, `[${e.name}] ${req.body.subject}: ${req.body.body}`.slice(0, 1400), { category: 'event_updates' });
  }
  await audit(req, 'communication.sent', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { subject: req.body.subject, count: n, phone: m } });
  res.flash('success', `Mensagem enviada para ${n} destinatário(s) por e-mail${m ? ` e ${m} por WhatsApp/SMS` : ''}.`);
  res.redirect(303, `/organizador/eventos/${e.id}/comunicacao`);
});

// ---------- Kits e check-in (interface móvel) ----------
async function findRegs(e, q) {
  const t = String(q || '').trim(); if (!t) return [];
  const tok = t.includes('/k/') ? t.split('/k/').pop() : t;
  return await db.all(`SELECT g.*, m.name modality, k.name kit, o.status order_status, kp.picked_at picked, kp.method picked_method, kp.third_party_name picked_third, kp.donation_received picked_donation, ou.name picked_by, pp.name picked_point, ka.status ack_status, ka.answered_role ack_role
    FROM registrations g JOIN modalities m ON m.id=g.modality_id LEFT JOIN kits k ON k.id=g.kit_id JOIN orders o ON o.id=g.order_id
    LEFT JOIN kit_pickups kp ON kp.registration_id=g.id LEFT JOIN users ou ON ou.id=kp.operator_id LEFT JOIN pickup_points pp ON pp.id=kp.point_id LEFT JOIN kit_acks ka ON ka.pickup_id=kp.id
    WHERE g.event_id=? AND (g.qr_token=? OR g.bib=? OR g.name ILIKE ? OR (length(?)>=4 AND g.cpf ILIKE ?)) ORDER BY g.name LIMIT 30`, e.id, tok, t, `%${t}%`, t.replace(/\D/g, ''), `%${t.replace(/\D/g, '') || '§'}%`);
}
const wantsJson = (req) => /application\/json/.test(req.get('accept') || '');
/** Leitor de QR Code pela câmera (public/js/scanner.js). Sem JavaScript fica escondido e vale a busca abaixo. */
// done: entrega com assinatura que acabou de ser registrada (o leitor reabre mostrando o aviso e o link do comprovante)
const scannerBlock = (req, e, point, done) => html`<div class="scanner-launch" data-scanner hidden data-lookup="/organizador/eventos/${e.id}/checkin/consulta" data-csrf="${req.csrfToken || ''}" data-point="${point}" data-jsqr="/static/vendor/jsqr/jsQR.js?v=${ASSET_V}"${req.query.leitor === '1' ? raw(' data-autostart="1"') : ''}${done ? html` data-done-msg="${done.msg}" data-done-receipt="${done.receipt}"` : ''}>
  <button type="button" class="btn btn-lg btn-block btn-xl" data-scanner-open><span aria-hidden="true">📷</span> Ler QR Code com a câmera</button>
  <p class="hint" data-scanner-support>A imagem da câmera fica só neste aparelho: apenas o código lido é consultado.</p></div>
<div class="scanner" data-scanner-overlay hidden role="dialog" aria-modal="true" aria-labelledby="scanner-title">
  <div class="scanner-bar"><h2 id="scanner-title">Leitor de QR Code</h2><button type="button" class="btn btn-ghost" data-scanner-close>Fechar</button></div>
  <div class="scanner-view"><video data-scanner-video playsinline muted autoplay aria-hidden="true"></video><div class="scanner-frame" aria-hidden="true"></div></div>
  <div class="scanner-tools"><button type="button" class="btn btn-ghost" data-scanner-torch hidden aria-pressed="false">Lanterna</button><button type="button" class="btn btn-ghost" data-scanner-switch hidden>Trocar câmera</button><button type="button" class="btn btn-ghost" data-scanner-retry hidden>Abrir a câmera de novo</button></div>
  <p class="scanner-msg" data-scanner-msg role="status">Aponte a câmera para o QR Code do ingresso.</p>
  <div class="scanner-result" data-scanner-result></div>
  <p class="sr-only" data-scanner-live aria-live="assertive"></p></div>`;
r.get('/eventos/:id/checkin', async (req, res) => {
  const e = await ev(req, 'kits'); const pts = await db.all('SELECT * FROM pickup_points WHERE event_id=?', e.id);
  const list = await findRegs(e, req.query.q);
  const t = await kitPickup.totals(e.id);
  const point = req.query.ponto || req.cookies.ponto || '';
  const mode = kitPickup.modeOf(e); const sign = kitPickup.needsSignature(mode);
  let done = null;
  if (req.query.leitor === '1' && req.query.entregue) {
    const k = await db.one('SELECT g.id, g.name, k.method FROM kit_pickups k JOIN registrations g ON g.id=k.registration_id WHERE g.id=? AND g.event_id=?', Number(req.query.entregue) || 0, e.id);
    if (k) done = { msg: kitPickup.deliveredText(k.name, k.method), receipt: `/organizador/eventos/${e.id}/retiradas/${k.id}` };
  }
  res.page({ title: 'Kits e check-in', scripts: ['/static/js/scanner.js'], body: html`${await tabs(req, e, '/checkin')}
  <section class="card mobile-op"><p>${t.given}/${t.total} kits entregues · ${t.present} check-ins de presença${t.donations ? html` · <strong>Doações recebidas: ${t.donations_received} de ${t.donations}</strong>` : ''}</p>
  <p class="muted">Confirmação da entrega: <strong>${kitPickup.MODES[mode].label}</strong>${can(req.member, 'events', e.id) ? html` (<a href="/organizador/eventos/${e.id}/editar?etapa=7#confirmacao-kit">alterar</a>)` : ''}${kitPickup.needsAck(mode) || t.ack_pending || t.ack_contested ? html` · aceites pendentes: ${t.ack_pending}${t.ack_contested ? html` · <span class="err">problemas informados: ${t.ack_contested}</span>` : ''}` : ''}</p>
  <p><a href="/organizador/eventos/${e.id}/retiradas">Retiradas e comprovantes →</a></p>
  ${scannerBlock(req, e, point, done)}
  <form method="get" class="op-search">${pts.length ? field('ponto', 'Ponto de retirada', { value: point, options: pts.map((p) => [p.id, p.name]) }) : ''}${field('q', 'QR Code, número, nome ou CPF', { value: req.query.q, attrs: 'autofocus autocomplete="off"', hint: 'Leitores de QR Code funcionam como teclado: posicione o cursor aqui e leia o código.' })}<button class="btn btn-block">Buscar</button></form>
  ${req.query.q && !list.length ? empty('Nenhuma inscrição encontrada.') : ''}
  ${await Promise.all(list.map(async (g) => html`<article class="op-card ${g.picked ? 'is-done' : ''}"><h3>${g.name} <small>nº ${g.bib || '—'}</small></h3>
    <p>${g.modality} · ${g.kit || 'sem kit'} ${g.kit_size ? `· camiseta ${g.kit_size}` : ''}</p><p>CPF ${maskCpf(g.cpf)} ${g.guardian_name ? `· responsável: ${g.guardian_name}` : ''}</p>
    <p>${badge(...REG_STATUS[g.status])} ${g.picked ? badge(`Kit entregue em ${fmtDateTime(g.picked, e.timezone)}`, 'ok') : ''} ${g.ack_status ? badge(...kitPickup.ackLabel(g.ack_status, g.ack_role)) : ''}</p>
    ${g.picked ? html`<p class="muted">Por ${g.picked_by}${g.picked_point ? ` (${g.picked_point})` : ''}${g.picked_third ? ` · retirado por ${g.picked_third}` : ''} · ${kitPickup.METHOD[g.picked_method] || kitPickup.METHOD.staff} · <a href="/organizador/eventos/${e.id}/retiradas/${g.id}">Ver comprovante</a></p>` : ''}
    ${!g.donation_item ? '' : !g.picked ? html`<p class="donation-tag"><span aria-hidden="true">🥫</span> Inscrição por doação: receber ${g.donation_item}</p>`
      : g.picked_donation === 1 ? html`<p>${badge(`Doação recebida (${g.donation_item})`, 'ok')}</p>`
      : html`<p>${badge(`Doação não recebida (${g.donation_item})`, 'warn')} <a href="/organizador/eventos/${e.id}/retiradas/${g.id}">registrar no comprovante</a></p>`}
    ${(await db.all('SELECT i.*, v.label, p.name FROM order_items i JOIN product_variants v ON v.id=i.variant_id JOIN products p ON p.id=v.product_id WHERE i.order_id=? AND i.status=\'paid\'', g.order_id)).map((i) => html`<p>Produto extra: ${i.qty}× ${i.name} (${i.label}) ${i.picked_up_at ? badge('entregue', 'ok') : ''}</p>`)}
    ${g.status === 'confirmed' && !g.picked ? (sign ? html`<p><a class="btn btn-lg btn-block btn-xl" href="/organizador/eventos/${e.id}/checkin/${g.id}/entrega${point ? `?ponto=${encodeURIComponent(point)}` : ''}">Entregar kit (com assinatura)</a></p>`
      : html`<form method="post" action="/organizador/eventos/${e.id}/checkin/${g.id}/kit" class="stack">${csrf(req)}<input type="hidden" name="ponto" value="${point}">
      ${g.donation_item ? field('donation_received', `Doação: ${g.donation_item} — recebida?`, { type: 'checkbox', id: `dn-${g.id}`, hint: 'Marque se a pessoa entregou a doação agora.' }) : ''}
      ${e.allow_third_party_pickup ? html`<details class="third-details"><summary>Retirado por outra pessoa</summary>${field('third_name', 'Nome de quem retira', { id: `tn-${g.id}` })}${field('third_doc', 'Documento de quem retira', { id: `td-${g.id}` })}</details>` : ''}
      <button class="btn btn-lg btn-block btn-xl">Entregar kit</button></form>`) : ''}
    ${g.status === 'confirmed' ? html`<form method="post" action="/organizador/eventos/${e.id}/checkin/${g.id}/presenca">${csrf(req)}<input type="hidden" name="ponto" value="${point}"><button class="btn btn-ghost btn-block">Registrar check-in de presença</button></form>` : html`<p class="err">Inscrição não confirmada: não entregar kit.</p>`}</article>`))}</section>` });
});
r.post('/eventos/:id/checkin/:gid/kit', async (req, res) => {
  const asJson = wantsJson(req); // leitor de QR Code (fetch): responde em JSON e a câmera continua aberta
  let e, out;
  try {
    e = await ev(req, 'kits');
    out = await kitPickup.deliver(req, e, Number(req.params.gid), req.body);
  } catch (err) {
    if (asJson && err.expose) return res.status(err.status || 400).json({ ok: false, error: err.message });
    throw err;
  }
  await audit(req, 'kit.delivered', { orgId: req.org.id, entity: 'registration', entityId: out.g.id, detail: { point: out.point, third: !!out.third, method: out.method, ack: out.ack, donation: out.donation } });
  try { await kitPickup.notifyDelivered(e, out); } catch (err) { console.error('aviso de kit retirado', err.message); }
  const msg = kitPickup.deliveredText(out.g.name, out.method);
  if (out.point) res.setCookie('ponto', String(out.point), { maxAge: 864e5 });
  if (asJson) return res.json({ ok: true, message: msg, receiptUrl: `/organizador/eventos/${e.id}/retiradas/${out.g.id}` });
  res.flash('success', msg);
  // voltando para o leitor: o aviso de entrega aparece dentro dele (senão ficaria escondido atrás da câmera)
  res.redirect(303, `/organizador/eventos/${e.id}/checkin${kitPickup.truthy(req.body.leitor) ? `?leitor=1&entregue=${out.g.id}` : ''}`);
});
r.post('/eventos/:id/checkin/:gid/presenca', async (req, res) => {
  const asJson = wantsJson(req);
  try {
    const e = await ev(req, 'kits');
    const g = await db.one("SELECT * FROM registrations WHERE id=? AND event_id=? AND status='confirmed'", Number(req.params.gid), e.id);
    if (!g) throw new UserError('Inscrição não confirmada.');
    const point = (await db.one('SELECT id FROM pickup_points WHERE id=? AND event_id=?', Number(req.body.ponto) || 0, e.id))?.id ?? null;
    const r0 = await db.run('INSERT INTO checkins(registration_id,operator_id,point_id) VALUES(?,?,?) ON CONFLICT DO NOTHING', g.id, req.user.id, point);
    if (!r0.changes) throw new UserError('Check-in de presença já registrado para este atleta.', 409);
    await audit(req, 'checkin.registered', { orgId: req.org.id, entity: 'registration', entityId: g.id });
    if (asJson) return res.json({ ok: true, message: `Check-in de ${g.name} registrado.` });
    res.flash('success', `Check-in de ${g.name} registrado.`);
    res.redirect(303, `/organizador/eventos/${e.id}/checkin`);
  } catch (err) {
    if (asJson && err.expose) return res.status(err.status || 400).json({ ok: false, error: err.message });
    throw err;
  }
});

// ---------- Resultados ----------
const VSTATUS = { draft: ['Rascunho', 'muted'], preliminary: ['Preliminar publicado', 'warn'], official: ['Oficial publicado', 'ok'], superseded: ['Substituída', 'muted'] };
r.get('/eventos/:id/resultados', async (req, res) => {
  const e = await ev(req, 'timing');
  const versions = await db.all('SELECT * FROM result_versions WHERE event_id=? ORDER BY version DESC', e.id);
  const reviews = await db.all('SELECT v.*, g.name, g.bib FROM result_reviews v JOIN registrations g ON g.id=v.registration_id WHERE v.event_id=? ORDER BY v.status=\'open\' DESC, v.id DESC', e.id);
  const sel = versions.find((v) => v.id === Number(req.query.versao)) || versions[0];
  const rows = sel ? await results.versionRows(sel.id) : [];
  res.page({ title: 'Resultados', wide: true, body: html`${await tabs(req, e, '/resultados')}
  <section class="card"><h2>Importar resultados</h2>${tip('Envie o CSV do modelo ou a planilha exportada pela cronometragem (no Excel: Salvar como → CSV; separador ";", "," ou tabulação). Colunas reconhecidas: número de peito (numero_peito, peito, num, bib), tempo (tempo_liquido/chip, tempo_bruto) e situação (opcional: CONCLUIU, DNF, DNS, DSQ). A classificação geral, por sexo e por categoria é calculada automaticamente. Confira a prévia. Nada é salvo antes da sua confirmação. Integração direta com cronometragem por API: etapa seguinte (veja /api/docs).')}
  <p><a class="btn btn-ghost btn-sm" href="/organizador/eventos/${e.id}/resultados/modelo.csv">Baixar modelo CSV</a></p>
  <form method="post" action="/organizador/eventos/${e.id}/resultados/previa" enctype="multipart/form-data">${csrf(req)}<div class="field"><label for="file">Arquivo CSV</label><input type="file" id="file" name="file" accept=".csv,.txt,.tsv,text/csv,text/plain" required></div><button class="btn">Ver prévia</button></form></section>
  <section class="card"><h2>Versões</h2>${table(['Versão', 'Situação', 'Observação', 'Criada', 'Publicada', 'Ações'], versions.map((v) => [String(v.version), badge(...VSTATUS[v.status]), v.note || '—', fmtDateTime(v.created_at, e.timezone), fmtDateTime(v.published_at, e.timezone),
    html`<a href="?versao=${v.id}">Ver</a> ${['draft', 'preliminary'].includes(v.status) ? html`<form method="post" action="/organizador/eventos/${e.id}/resultados/${v.id}/publicar" class="inline">${csrf(req)}${v.status === 'draft' ? html`<button name="status" value="preliminary" class="btn btn-sm btn-ghost">Publicar preliminar</button>` : ''} <button name="status" value="official" class="btn btn-sm">Publicar oficial</button></form>` : ''}`]), { emptyMsg: 'Nenhuma importação ainda.' })}</section>
  ${sel ? html`<section class="card"><h2>Versão ${sel.version}</h2>${table(['Pos.', 'Nº', 'Nome', 'Modalidade', 'Sexo (pos.)', 'Categoria (pos.)', 'Bruto', 'Líquido', 'Ritmo', 'Situação'], rows.map((x) => [x.rank_overall ?? '—', x.bib, x.name, x.modality_name, `${x.gender || '—'} (${x.rank_gender ?? '—'})`, `${x.category_name || '—'} (${x.rank_category ?? '—'})`, fmtDuration(x.gun_s), fmtDuration(x.net_s), fmtPace(x.pace_s_km), results.RESULT_STATUS[x.status]]))}
    <details><summary>Corrigir um resultado (gera nova versão)</summary><form method="post" action="/organizador/eventos/${e.id}/resultados/${sel.id}/corrigir">${csrf(req)}<div class="row">${field('bib', 'Número de peito', { required: true })}${field('gun', 'Tempo bruto', { placeholder: 'hh:mm:ss' })}${field('net', 'Tempo líquido', { placeholder: 'hh:mm:ss' })}${field('status', 'Situação', { options: Object.entries(results.RESULT_STATUS) })}</div>${field('note', 'Motivo da correção', { required: true })}<button class="btn btn-sm">Gerar versão corrigida</button></form></details></section>` : ''}
  <section class="card"><h2>Pedidos de revisão dos atletas</h2>${table(['Data', 'Atleta', 'Mensagem', 'Situação', 'Resposta'], reviews.map((v) => [fmtDateTime(v.created_at, e.timezone), `${v.name} (${v.bib})`, v.message, v.status === 'open' ? badge('Aberto', 'warn') : badge('Respondido', 'ok'),
    v.status === 'open' ? html`<form method="post" action="/organizador/eventos/${e.id}/resultados/revisao/${v.id}" class="inline">${csrf(req)}<input name="response" aria-label="Resposta" required> <button class="btn btn-sm">Responder</button></form>` : v.response]), { emptyMsg: 'Nenhum pedido de revisão.' })}</section>` });
});
r.get('/eventos/:id/resultados/modelo.csv', async (req, res) => { await ev(req, 'timing'); res.type('text/csv').attachment('modelo-resultados.csv').send(results.TEMPLATE_CSV); });
r.post('/eventos/:id/resultados/previa', upload(5).single('file'), csrfAfterMultipart, async (req, res) => {
  const e = await ev(req, 'timing');
  const text = req.file ? req.file.buffer.toString('utf8') : String(req.body.csv || '');
  const pv = await results.preview(e.id, text);
  const bad = pv.rows.filter((x) => x.errors.length);
  res.page({ title: 'Prévia da importação', wide: true, body: html`${await tabs(req, e, '/resultados')}<section class="card"><h2>Prévia da importação</h2>${errorsBox(pv.errors)}
  <p>${pv.rows.length} linha(s): ${badge(`${pv.valid} válidas`, 'ok')} ${bad.length ? badge(`${bad.length} com erro`, 'danger') : ''}</p>
  ${bad.length ? html`<h3>Relatório de erros</h3>${table(['Linha', 'Nº', 'Erros'], bad.map((x) => [String(x.line), x.bib, x.errors.join('; ')]))}` : ''}
  ${table(['Linha', 'Nº', 'Nome', 'Modalidade', 'Bruto', 'Líquido', 'Situação', 'Validação'], pv.rows.slice(0, 300).map((x) => [String(x.line), x.bib, x.name, x.modality_name || '—', fmtDuration(x.gun_s), fmtDuration(x.net_s), results.RESULT_STATUS[x.status] || '—', x.errors.length ? badge('Erro', 'danger') : badge('OK', 'ok')]))}
  ${pv.valid ? html`<form method="post" action="/organizador/eventos/${e.id}/resultados/salvar">${csrf(req)}<textarea name="csv" hidden>${text}</textarea>${field('note', 'Observação da versão', { value: 'Importação de planilha' })}
  ${bad.length ? field('ignore_errors', `Salvar somente as ${pv.valid} linhas válidas (as linhas com erro serão descartadas)`, { type: 'checkbox', required: true }) : ''}<button class="btn">Salvar como nova versão (rascunho)</button> <a href="/organizador/eventos/${e.id}/resultados">Cancelar</a></form>` : ''}</section>` });
});
r.post('/eventos/:id/resultados/salvar', async (req, res) => {
  const e = await ev(req, 'timing');
  const pv = await results.preview(e.id, String(req.body.csv || ''));
  const bad = pv.rows.filter((x) => x.errors.length);
  if (bad.length && !req.body.ignore_errors) throw new UserError('Há linhas com erro. Corrija o arquivo ou confirme salvar somente as válidas.');
  const valid = pv.rows.filter((x) => !x.errors.length);
  if (!valid.length) throw new UserError('Nenhuma linha válida.');
  const vid = await results.saveVersion(e.id, valid, req.user.id, req.body.note);
  await audit(req, 'results.imported', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { version: vid, rows: valid.length, discarded: bad.length } });
  res.flash('success', 'Versão salva como rascunho. Revise e publique como preliminar ou oficial.');
  res.redirect(303, `/organizador/eventos/${e.id}/resultados?versao=${vid}`);
});
r.post('/eventos/:id/resultados/:vid/publicar', async (req, res) => {
  const e = await ev(req, 'timing');
  const v = await db.one('SELECT * FROM result_versions WHERE id=? AND event_id=?', Number(req.params.vid), e.id);
  if (!v) throw new UserError('Versão não encontrada.', 404);
  const status = req.body.status === 'official' ? 'official' : 'preliminary';
  await results.publish(v.id, status);
  const emails = await db.all("SELECT DISTINCT u.email FROM registrations g JOIN users u ON u.id=g.buyer_user_id WHERE g.event_id=? AND g.status='confirmed'", e.id);
  for (const x of emails) await sendMail(x.email, `Resultados ${status === 'official' ? 'oficiais' : 'preliminares'} — ${e.name}`, `Os resultados foram publicados: ${config.baseUrl}/e/${e.slug}/resultados${status === 'preliminary' ? `\nVocê pode solicitar revisão em até ${e.review_days} dia(s) pelo seu painel.` : ''}`, 'results');
  await audit(req, 'results.published', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { version: v.version, status } });
  res.flash('success', `Versão ${v.version} publicada como ${status === 'official' ? 'oficial' : 'preliminar'}.`);
  res.redirect(303, `/organizador/eventos/${e.id}/resultados`);
});
r.post('/eventos/:id/resultados/:vid/corrigir', async (req, res) => {
  const e = await ev(req, 'timing');
  const v = await db.one('SELECT * FROM result_versions WHERE id=? AND event_id=?', Number(req.params.vid), e.id);
  if (!v) throw new UserError('Versão não encontrada.', 404);
  if (!req.body.note) throw new UserError('Informe o motivo da correção.');
  const row = await db.one('SELECT * FROM results WHERE version_id=? AND bib=?', v.id, String(req.body.bib));
  if (!row) throw new UserError('Número não encontrado nesta versão.');
  const patch = { status: results.RESULT_STATUS[req.body.status] ? req.body.status : row.status };
  if (req.body.gun) { patch.gun_s = parseDuration(req.body.gun); if (Number.isNaN(patch.gun_s)) throw new UserError('Tempo bruto inválido.'); }
  if (req.body.net) { patch.net_s = parseDuration(req.body.net); if (Number.isNaN(patch.net_s)) throw new UserError('Tempo líquido inválido.'); }
  const vid = await results.correct(v.id, row.bib, patch, req.user.id, req.body.note);
  await audit(req, 'results.corrected', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { from: v.version, bib: row.bib, patch, note: req.body.note } });
  res.flash('success', 'Versão corrigida criada como rascunho. Publique para substituir a anterior.');
  res.redirect(303, `/organizador/eventos/${e.id}/resultados?versao=${vid}`);
});
r.post('/eventos/:id/resultados/revisao/:rid', async (req, res) => {
  const e = await ev(req, 'timing');
  const v = await db.one("SELECT * FROM result_reviews WHERE id=? AND event_id=? AND status='open'", Number(req.params.rid), e.id);
  if (!v) throw new UserError('Pedido não encontrado.');
  await db.run("UPDATE result_reviews SET status='answered', response=?, responded_by=?, responded_at=? WHERE id=?", String(req.body.response || '').slice(0, 1000), req.user.id, nowIso(), v.id);
  const u = await db.one('SELECT email FROM users WHERE id=?', v.user_id);
  await sendMail(u.email, `Resposta à revisão de resultado — ${e.name}`, String(req.body.response || ''), 'results');
  await audit(req, 'results.review_answered', { orgId: req.org.id, entity: 'result_review', entityId: v.id });
  res.redirect(303, `/organizador/eventos/${e.id}/resultados`);
});

// ---------- Estoque do kit (camisetas e itens) ----------
const stockCell = (n) => (n == null ? 'Sem controle' : String(n));
const stockBadge = (row) => (row.level ? badge(...row.level) : row.available == null ? '—' : badge('OK', 'ok'));
async function loadTarget(e, target) {
  const [kind, raw0] = String(target || '').split(':'); const id = Number(raw0);
  const row = kind === 's' ? await db.one('SELECT s.*, k.name kit FROM kit_sizes s JOIN kits k ON k.id=s.kit_id WHERE s.id=? AND k.event_id=?', id, e.id)
    : kind === 'i' ? await db.one('SELECT i.*, k.name kit FROM kit_items i JOIN kits k ON k.id=i.kit_id WHERE i.id=? AND k.event_id=?', id, e.id) : null;
  if (!row) throw new UserError('Item de estoque não encontrado neste evento.', 404);
  return { kind, row, label: kind === 's' ? `Camiseta ${row.size}` : row.name };
}
const addMove = (e, req, m) => db.run('INSERT INTO kit_stock_moves(event_id,kit_id,item_id,size,label,kind,delta,new_stock,reason,user_id) VALUES(?,?,?,?,?,?,?,?,?,?)', e.id, m.kit_id, m.item_id ?? null, m.size ?? null, m.label, m.kind, m.delta, m.new_stock, m.reason, req.user.id);

r.get('/eventos/:id/estoque', async (req, res) => {
  const e = await ev(req, 'kits'); const groups = await kitStock.stockRows(e.id);
  const moves = await db.all('SELECT m.*, k.name kit, u.name who FROM kit_stock_moves m JOIN kits k ON k.id=m.kit_id LEFT JOIN users u ON u.id=m.user_id WHERE m.event_id=? ORDER BY m.id DESC LIMIT 200', e.id);
  const targets = groups.flatMap((g) => g.rows.map((x) => [`${x.kind === 'size' ? 's' : 'i'}:${x.id}`, `${g.kit.name} — ${x.label}`]));
  res.page({ title: 'Estoque do kit', wide: true, body: html`${await tabs(req, e, '/estoque')}
  ${tip('Camisetas e itens do kit (boné, medalha, número de peito...). Tênis não faz parte do kit. "Disponível para venda" = estoque − reservado/vendido; quando um item que limita vendas chega a zero, o kit fica esgotado na inscrição.')}
  <p><a class="btn btn-ghost btn-sm" href="/organizador/eventos/${e.id}/estoque.csv">Exportar CSV</a></p>
  ${groups.length ? groups.map((g) => html`<section class="card"><h2>${g.kit.name} ${g.soldOut ? badge('Kit esgotado', 'danger') : ''}</h2>
    ${table(['Item', 'Estoque', 'Reservado/vendido', 'Entregue', 'A entregar', 'Disponível para venda', 'Situação', 'Ações'], g.rows.map((x) => [html`${x.label}${x.kind === 'item' && !x.limits ? html` <small class="muted">(não bloqueia vendas)</small>` : ''}`, stockCell(x.stock), String(x.used), String(x.given), String(x.pending), stockCell(x.available), stockBadge(x),
      x.kind === 'item' ? html`<form method="post" action="/organizador/eventos/${e.id}/estoque/itens/${x.id}/remover" class="inline" data-confirm="Remover ${x.label} do kit? O histórico é mantido.">${csrf(req)}<button class="linklike danger" aria-label="Remover ${x.label}">Remover</button></form>` : '']), { emptyMsg: 'Kit sem camiseta e sem itens cadastrados.' })}</section>`) : empty('Nenhum kit cadastrado. Cadastre kits na etapa 5 do evento.')}
  ${groups.length ? html`<div class="cols"><section class="card col-main"><h2>Ajustar estoque</h2>
    <form method="post" action="/organizador/eventos/${e.id}/estoque/ajuste" class="stack">${csrf(req)}
    ${field('target', 'Item ou tamanho', { required: true, options: [['', 'Selecione'], ...targets], id: 'st-target' })}
    <div class="row">${field('tipo', 'Tipo', { required: true, options: [['in', 'Entrada (+)'], ['out', 'Saída/perda (−)'], ['set', 'Definir total']], id: 'st-tipo' })}${field('qty', 'Quantidade', { type: 'number', required: true, attrs: 'min="0" step="1"', id: 'st-qty' })}</div>
    ${field('reason', 'Motivo', { required: true, id: 'st-reason', placeholder: 'Ex.: chegada do fornecedor, peças com defeito' })}<button class="btn">Registrar ajuste</button></form></section>
    <aside class="card col-side"><h2>Adicionar item a um kit</h2><form method="post" action="/organizador/eventos/${e.id}/estoque/itens" class="stack">${csrf(req)}
    ${field('kit_id', 'Kit', { required: true, options: groups.map((g) => [g.kit.id, g.kit.name]), id: 'st-kit' })}
    ${field('name', 'Item', { required: true, id: 'st-name', attrs: 'list="kit-sugestoes"', hint: 'Tênis não faz parte do kit.' })}<datalist id="kit-sugestoes">${kitStock.SUGGESTED_ITEMS.map((n) => html`<option value="${n}">`)}</datalist>
    ${field('stock', 'Quantidade em estoque (vazio = sem controle)', { type: 'number', attrs: 'min="0" step="1"', id: 'st-stock' })}
    ${field('limits_sales', 'Ao esgotar, o kit não pode mais ser escolhido', { type: 'checkbox', value: 1, id: 'st-limits', hint: 'Marcado por padrão: com estoque informado, o kit esgota quando o item acabar.' })}<button class="btn btn-ghost">Adicionar item</button></form></aside></div>` : ''}
  <section class="card"><h2>Histórico de movimentações</h2>${table(['Quando', 'Kit', 'Item', 'Tipo', 'Quantidade', 'Novo estoque', 'Motivo', 'Por'], moves.map((m) => [fmtDateTime(m.created_at, e.timezone), m.kit, m.label || m.size || '—', kitStock.MOVE_KIND[m.kind] || m.kind, m.delta > 0 ? `+${m.delta}` : String(m.delta), stockCell(m.new_stock), m.reason, m.who || '—']), { emptyMsg: 'Nenhuma movimentação registrada.' })}</section>` });
});

r.post('/eventos/:id/estoque/ajuste', async (req, res) => {
  const e = await ev(req, 'kits'); const b = req.body;
  const reason = String(b.reason || '').trim().slice(0, 300); const qty = Number(b.qty);
  if (!['in', 'out', 'set'].includes(b.tipo)) throw new UserError('Tipo de ajuste inválido.');
  if (b.qty === '' || b.qty == null || !Number.isSafeInteger(qty) || qty < 0 || (b.tipo !== 'set' && qty === 0)) throw new UserError('Informe uma quantidade válida (número inteiro).');
  if (qty > kitStock.MAX_STOCK) throw new UserError('Quantidade muito alta.');
  if (reason.length < 3) throw new UserError('Informe o motivo do ajuste.');
  const t = await db.tx(async () => {
    const t0 = await loadTarget(e, b.target); const cur = t0.row.stock ?? 0;
    const next = b.tipo === 'in' ? cur + qty : b.tipo === 'out' ? cur - qty : qty;
    if (next < 0) throw new UserError(`O estoque não pode ficar negativo: ${t0.label} tem ${cur} unidade(s).`);
    await db.run(`UPDATE ${t0.kind === 's' ? 'kit_sizes' : 'kit_items'} SET stock=? WHERE id=?`, next, t0.row.id);
    await addMove(e, req, { kit_id: t0.row.kit_id, item_id: t0.kind === 'i' ? t0.row.id : null, size: t0.kind === 's' ? t0.row.size : null, label: t0.label, kind: b.tipo, delta: next - cur, new_stock: next, reason });
    return { ...t0, cur, next };
  });
  await audit(req, 'kit.stock_adjusted', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { kit: t.row.kit, item: t.label, from: t.cur, to: t.next, reason } });
  res.flash('success', `Estoque de ${t.label} (${t.row.kit}) atualizado para ${t.next}.`);
  res.redirect(303, `/organizador/eventos/${e.id}/estoque`);
});

r.post('/eventos/:id/estoque/itens', async (req, res) => {
  const e = await ev(req, 'kits'); const b = req.body; const name = String(b.name || '').trim().slice(0, 60);
  if (!name) throw new UserError('Informe o nome do item.');
  kitStock.assertNotShoe(name);
  const stock = b.stock === '' || b.stock == null ? null : Number(b.stock);
  if (stock != null && (!Number.isSafeInteger(stock) || stock < 0)) throw new UserError('Quantidade em estoque inválida.');
  if (stock != null && stock > kitStock.MAX_STOCK) throw new UserError('Quantidade muito alta.');
  const kit = await db.tx(async () => {
    const k = await db.one('SELECT * FROM kits WHERE id=? AND event_id=?', Number(b.kit_id), e.id);
    if (!k) throw new UserError('Kit não encontrado neste evento.', 404);
    if ((await db.all('SELECT name FROM kit_items WHERE kit_id=?', k.id)).some((x) => kitStock.norm(x.name) === kitStock.norm(name))) throw new UserError(`O kit ${k.name} já tem o item ${name}.`);
    const sort = (await db.one('SELECT COALESCE(MAX(sort),-1)+1 n FROM kit_items WHERE kit_id=?', k.id)).n;
    const id = Number((await db.run('INSERT INTO kit_items(kit_id,name,stock,limits_sales,sort) VALUES(?,?,?,?,?)', k.id, name, stock, b.limits_sales ? 1 : 0, sort)).lastInsertRowid);
    await addMove(e, req, { kit_id: k.id, item_id: id, label: name, kind: 'add', delta: stock ?? 0, new_stock: stock, reason: 'Item adicionado ao kit' });
    return k;
  });
  await audit(req, 'kit.item_added', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { kit: kit.name, item: name, stock } });
  res.flash('success', `${name} adicionado ao kit ${kit.name}.`);
  res.redirect(303, `/organizador/eventos/${e.id}/estoque`);
});

r.post('/eventos/:id/estoque/itens/:itemId/remover', async (req, res) => {
  const e = await ev(req, 'kits');
  const t = await db.tx(async () => {
    const t0 = await loadTarget(e, `i:${req.params.itemId}`);
    await db.run('DELETE FROM kit_items WHERE id=?', t0.row.id); // movimentações antigas ficam com item_id e nome
    await addMove(e, req, { kit_id: t0.row.kit_id, item_id: t0.row.id, label: t0.label, kind: 'remove', delta: -(t0.row.stock ?? 0), new_stock: null, reason: 'Item removido do kit' });
    return t0;
  });
  await audit(req, 'kit.item_removed', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { kit: t.row.kit, item: t.label } });
  res.flash('success', `${t.label} removido do kit ${t.row.kit}. O histórico foi mantido.`);
  res.redirect(303, `/organizador/eventos/${e.id}/estoque`);
});

r.get('/eventos/:id/estoque.csv', async (req, res) => {
  const e = await ev(req, 'kits');
  const rows = (await kitStock.stockRows(e.id)).flatMap((g) => g.rows.map((x) => ({ ...x, kit: g.kit.name })));
  await audit(req, 'export.kit_stock', { orgId: req.org.id, entity: 'event', entityId: e.id, detail: { count: rows.length } });
  res.type('text/csv').attachment(`estoque-kit-${e.slug}.csv`).send(toCsv(rows, [
    { label: 'Kit', key: 'kit' }, { label: 'Item', key: 'label' }, { label: 'Estoque', value: (x) => x.stock ?? '' }, { label: 'Reservado/vendido', key: 'used' }, { label: 'Entregue', key: 'given' },
    { label: 'A entregar', key: 'pending' }, { label: 'Disponível para venda', value: (x) => x.available ?? '' }, { label: 'Situação', value: (x) => (x.level ? x.level[0] : x.available == null ? 'Sem controle' : 'OK') }]));
});

module.exports = r;
module.exports.tabs = tabs; // usados pela aba Campanhas (routes/campaigns.js)
module.exports.loadEvent = ev;
module.exports.aiOrgBlock = aiOrgBlock;
module.exports.promoBlock = promoBlock;
module.exports.BUSY = BUSY;
module.exports.busyHint = busyHint;
