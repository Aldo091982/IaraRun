'use strict';
// Campanhas do organizador: só quem autorizou recebe, deduplicação, moderação obrigatória, teste para si,
// descadastro de um clique (token HMAC; adulterado é recusado; envios futuros invalidados), limite diário,
// agendamento e cancelamento, escopo da organização (IDOR), variáveis seguras/escapamento, métricas,
// envio real (fora dos testes) com List-Unsubscribe e consentimento conferido de novo, "Escrever com IA".
// Sem internet: SMTP e Twilio falsos, cliente falso da Anthropic.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const h = require('./helpers');
const f = require('./fixtures');
const { db } = h;
const config = require('../src/config');
const campaigns = require('../src/lib/campaigns');
const delivery = require('../src/lib/delivery');
const integrations = require('../src/lib/integrations');
const ai = require('../src/lib/ai');

function fakeSmtp(reject = new Set()) {
  const received = [];
  const server = net.createServer((sock) => {
    let data = null; let msg = { rcpt: [] }; let buf = '';
    sock.write('220 teste ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data !== null) {
          if (line === '.') { msg.data = data; received.push(msg); data = null; msg = { rcpt: [] }; sock.write('250 OK queued\r\n'); } else data += `${line}\n`;
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250-teste\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (cmd === 'AUTH') sock.write('235 OK\r\n');
        else if (cmd === 'MAIL') { msg.from = line; sock.write('250 OK\r\n'); }
        else if (cmd === 'RCPT') { if ([...reject].some((e) => line.includes(e))) sock.write('550 usuario inexistente\r\n'); else { msg.rcpt.push(line); sock.write('250 OK\r\n'); } }
        else if (cmd === 'DATA') { data = ''; sock.write('354 envie\r\n'); }
        else if (cmd === 'QUIT') { sock.write('221 tchau\r\n'); sock.end(); }
        else sock.write('250 OK\r\n');
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((res) => server.listen(0, '127.0.0.1', () => res({ server, port: server.address().port, received })));
}

// ---------- IA falsa (agente de divulgação) ----------
let aiCalls = []; let aiNext = null;
const anthropicFactory = () => {
  const create = async (body) => { aiCalls.push(body); return { stop_reason: 'end_turn', model: 'claude-teste', content: [{ type: 'text', text: JSON.stringify(aiNext) }], usage: { input_tokens: 5, output_tokens: 5 } }; };
  return { messages: { create }, beta: { messages: { create } }, models: { list: async () => ({ data: [] }) } };
};

let base; let o; let o2; let ev; let ev2; let pastEv; let adm; let A = {};
const camp = (id) => db.one('SELECT * FROM campaigns WHERE id=?', id);
const cidOf = (r) => Number(/\/campanhas\/(\d+)/.exec(r.url)?.[1]);
const url = (e, rest = '') => `/organizador/eventos/${e.id}/campanhas${rest}`;
async function optIn(a, { phone, whatsapp } = {}) {
  if (phone) await a.c.post('/minha-conta/perfil', { name: a.user.name, phone });
  // divulgação por WhatsApp tem consentimento próprio (m_whatsapp), separado dos avisos sobre inscrições (c_whatsapp)
  await a.c.post('/minha-conta/preferencias', { marketing: 1, ...(whatsapp ? { c_whatsapp: 1, m_whatsapp: 1 } : {}) });
}
/** Decisão da administração sobre a versão que está na tela (campo v do formulário). */
async function decide(cid, acao, body = {}, client = adm) {
  const pg = await adm.get('/admin/campanhas');
  const m = new RegExp(`/admin/campanhas/${cid}/${acao}" class="inline"><input type="hidden" name="_csrf" value="[^"]*"><input type="hidden" name="v" value="([^"]+)"`).exec(pg.text);
  return client.post(`/admin/campanhas/${cid}/${acao}`, { ...body, v: m?.[1] || '' });
}
const mailsOf = (cid) => db.all("SELECT * FROM outbox WHERE campaign_id=? AND category='marketing' ORDER BY id", cid);
const tokenIn = (body) => /\/descadastro\?t=([0-9]+\.[0-9]+\.[A-Za-z0-9_-]{22})/.exec(body)?.[1];
const metric = (text, k) => Number(new RegExp(`data-metric="${k}"><span>[^<]*</span><strong>(\\d+)</strong>`).exec(text)?.[1]);
async function params(over = {}) {
  return adm.post('/admin/parametros', { platform_fee_percent: 0, free_events_fee_percent: 0, default_fee_payer: 'athlete', reservation_minutes: 15, publish_requires_active: 1, require_identity_document: 1, commercial_conditions: 'Condições de teste.', campaign_daily_limit: 1000, campaigns_require_approval: 1, ...over });
}
const newCampaign = (form) => o.c.post(url(ev), { name: 'Campanha', channel: 'email', subject: 'Inscrições: {evento}', body: 'Olá, {nome}! {evento} em {data}. Inscreva-se: {link}', seg_confirmed: 1, ...form });

before(async () => {
  base = await h.start();
  o = await f.organizer();
  ev = await f.event(o.c, { price: '0' });
  pastEv = await f.event(o.c, { price: '0' });
  o2 = await f.organizer({ label: 'Outra' });
  ev2 = await f.event(o2.c, { price: '0' });
  adm = new h.Client(); await h.login(adm, await h.makeAdmin()); await adm.post('/contexto', { context: 'admin' });
  const mod10 = await db.one("SELECT id FROM modalities WHERE event_id=? AND name='10 km'", ev.id);
  for (const k of ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']) A[k] = await f.athlete();
  // a1: autorizou, inscrito e também favoritou (deduplicação) · a2: inscrito, NÃO autorizou · a3: autorizou, 10 km masculino
  // a4: autorizou, só favoritou · a5: autorizou, atleta de evento anterior da mesma organização · a6: autorizou, só de outra organização
  await optIn(A.a1, { phone: '(11) 98888-1111', whatsapp: true });
  await optIn(A.a3, { phone: '(11) 98888-1111', whatsapp: true }); // mesmo telefone do a1
  for (const k of ['a4', 'a5', 'a6']) await optIn(A[k]);
  await f.register(A.a1, ev); await f.register(A.a2, ev); await f.register(A.a3, ev, { modality_id: mod10.id, gender: 'M' });
  await A.a1.c.post(`/e/${ev.slug}/favorito`, {}); await A.a4.c.post(`/e/${ev.slug}/favorito`, {});
  await f.register(A.a5, pastEv); await f.register(A.a6, ev2);
  await db.run("UPDATE events SET start_utc=?, status='completed' WHERE id=?", new Date(Date.now() - 30 * 864e5).toISOString(), pastEv.id);
  for (const k of Object.keys(A)) A[k].user = await db.one('SELECT * FROM users WHERE id=?', A[k].user.id);
  assert.equal(Number((await db.one("SELECT COUNT(*) n FROM registrations WHERE event_id=? AND status='confirmed'", ev.id)).n), 3);
});
after(async () => { campaigns.setDeps({ live: null }); ai.setDeps({ anthropicFactory: null }); await integrations.load(); await h.stop(); });

let cid; // campanha principal (e-mail)

test('público: só quem autorizou, deduplicado, segmentos e filtros, nunca de outra organização', async () => {
  const page = await o.c.get(url(ev));
  assert.equal(page.status, 200);
  assert.match(page.text, /Só recebe quem autorizou receber divulgação/);
  assert.match(page.text, /nenhuma mensagem de campanha sai de verdade/, 'fora de produção a tela avisa que nada sai');
  const r = await newCampaign({ name: 'Lote 1 por e-mail', seg_favorites: 1, seg_past: 1 });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  cid = cidOf(r);
  const c = await camp(cid);
  assert.equal(c.status, 'draft'); assert.equal(c.org_id, o.org.id);
  // link curto próprio da campanha
  const link = await db.one('SELECT * FROM share_links WHERE id=?', c.share_link_id);
  assert.equal(link.event_id, ev.id); assert.equal(link.utm_source, 'campanha'); assert.equal(link.utm_campaign, String(cid));
  // estimativa: a1 (inscrito + favorito, uma vez), a3, a4 (favorito), a5 (evento anterior); a2 sem autorização; a6 de outra organização
  assert.match(r.text, /data-estimate="4"/);
  assert.match(r.text, /<strong>1<\/strong> excluída\(s\) por falta de autorização/);
  const aud = await campaigns.audience(ev, c);
  assert.deepEqual(aud.eligible.map((u) => u.id).sort((x, y) => x - y), [A.a1, A.a3, A.a4, A.a5].map((a) => a.user.id).sort((x, y) => x - y));
  assert.equal(aud.excluded.no_marketing, 1);
  assert.ok(!aud.eligible.some((u) => u.id === A.a6.user.id || u.id === A.a2.user.id));
  // filtros dos inscritos: modalidade e sexo; situação do kit
  const mod10 = await db.one("SELECT id FROM modalities WHERE event_id=? AND name='10 km'", ev.id);
  const only = (audience, channel = 'email') => campaigns.audience(ev, { channel, audience });
  assert.deepEqual((await only({ segments: ['confirmed'], modalities: [mod10.id], gender: 'M' })).eligible.map((u) => u.id), [A.a3.user.id]);
  assert.equal((await only({ segments: ['confirmed'], gender: 'F' })).eligible.length, 1);
  const g1 = await db.one('SELECT id FROM registrations WHERE event_id=? AND user_id=?', ev.id, A.a1.user.id);
  await db.run('INSERT INTO kit_pickups(registration_id, operator_id) VALUES(?,?)', g1.id, A.a1.user.id);
  assert.deepEqual((await only({ segments: ['confirmed'], kit: 'picked' })).eligible.map((u) => u.id), [A.a1.user.id]);
  assert.deepEqual((await only({ segments: ['confirmed'], kit: 'not_picked' })).eligible.map((u) => u.id), [A.a3.user.id]);
  await db.run('DELETE FROM kit_pickups WHERE registration_id=?', g1.id);
  // WhatsApp: também exige autorização do canal; mesmo telefone em duas contas recebe uma vez
  const wa = await only({ segments: ['confirmed', 'favorites'] }, 'whatsapp');
  assert.equal(wa.count, 1); assert.equal(wa.excluded.duplicate, 1); assert.equal(wa.excluded.no_channel, 1); assert.equal(wa.excluded.no_marketing, 1);
  // o organizador não vê contatos: só a contagem
  assert.ok(!r.text.includes(A.a1.email) && !r.text.includes(A.a3.email));
});

test('moderação obrigatória, teste para mim, recusa com motivo, aprovação e envio só para quem autorizou', async () => {
  // padrão: precisa de aprovação; o rascunho não pode ser enviado direto
  let r = await o.c.post(url(ev, `/${cid}/enviar`), { quando: 'agora' });
  assert.equal(r.status, 400); assert.match(r.text, /precisa ser aprovada/);
  assert.equal((await camp(cid)).status, 'draft');
  // teste para mim: só para o organizador, sem destinatários
  r = await o.c.post(url(ev, `/${cid}/teste`), {});
  assert.match(r.text, /Teste registrado para/);
  const t = await db.one("SELECT * FROM outbox WHERE campaign_id=? AND category='campaign_test'", cid);
  assert.equal(t.to_email, o.email); assert.equal(t.status, 'local');
  assert.match(t.subject, /^\[TESTE\] Inscrições: Corrida Teste/);
  assert.match(t.body, /^Olá, Responsável! /); assert.match(t.body, /descadastro\?teste=1/);
  assert.equal(Number((await db.one('SELECT COUNT(*) n FROM campaign_recipients WHERE campaign_id=?', cid)).n), 0);
  assert.equal((await mailsOf(cid)).length, 0, 'nenhum atleta recebe o teste');
  // envia para aprovação: a administração é avisada
  r = await o.c.post(url(ev, `/${cid}/enviar-para-aprovacao`), {});
  assert.equal((await camp(cid)).status, 'pending_approval');
  assert.ok(await db.one("SELECT 1 FROM outbox WHERE to_email='admin@teste.local' AND subject LIKE 'Campanha aguardando aprovação%'"));
  // enquanto aguarda, não edita nem envia
  r = await o.c.post(url(ev, `/${cid}`), { name: 'Mudou', channel: 'email', subject: 'x', body: 'y', seg_confirmed: 1 });
  assert.equal(r.status, 400); assert.equal((await camp(cid)).name, 'Lote 1 por e-mail');
  r = await o.c.post(url(ev, `/${cid}/enviar`), { quando: 'agora' });
  assert.equal(r.status, 400);
  // só a administração vê e decide
  const intruso = await A.a2.c.get('/admin/campanhas');
  assert.equal(intruso.status, 403);
  await decide(cid, 'aprovar', {}, o.c);
  assert.equal((await camp(cid)).status, 'pending_approval');
  let pg = await adm.get('/admin/campanhas');
  assert.match(pg.text, /Lote 1 por e-mail/); assert.match(pg.text, /data-estimate="4"/); assert.match(pg.text, /Olá, Maria! /);
  // recusa exige motivo e avisa o organizador
  r = await decide(cid, 'recusar', { reason: '' });
  assert.equal(r.status, 400);
  // sem a versão da tela (ou com versão antiga) a decisão não vale
  r = await adm.post(`/admin/campanhas/${cid}/recusar`, { reason: 'Sem versão' });
  assert.equal(r.status, 409); assert.equal((await camp(cid)).status, 'pending_approval');
  await decide(cid, 'recusar', { reason: 'Cite a data correta do 2º lote.' });
  let c = await camp(cid);
  assert.equal(c.status, 'rejected'); assert.equal(c.reject_reason, 'Cite a data correta do 2º lote.');
  const mail = await h.lastMailTo(o.email);
  assert.match(mail.subject, /Campanha não aprovada/); assert.match(mail.body, /Motivo: Cite a data correta do 2º lote\./);
  pg = await o.c.get(url(ev, `/${cid}`));
  assert.match(pg.text, /Recusada pela administração da plataforma/);
  // ajusta (volta a rascunho), reenvia e é aprovada
  await o.c.post(url(ev, `/${cid}`), { name: 'Lote 1 por e-mail', channel: 'email', subject: 'Inscrições: {evento}', body: 'Olá, {nome}! {evento} em {data}. Inscreva-se: {link}', seg_confirmed: 1, seg_favorites: 1, seg_past: 1 });
  assert.equal((await camp(cid)).status, 'draft');
  await o.c.post(url(ev, `/${cid}/enviar-para-aprovacao`), {});
  assert.deepEqual(JSON.parse((await camp(cid)).vars_snapshot).evento, ev.name, 'nome do evento congelado no envio para análise');
  await decide(cid, 'aprovar');
  c = await camp(cid);
  assert.equal(c.status, 'approved'); assert.ok(c.approved_by);
  assert.match((await h.lastMailTo(o.email)).subject, /Campanha aprovada/);
  // o organizador escolhe enviar agora; o agendamento periódico monta a lista e envia
  await o.c.post(url(ev, `/${cid}/enviar`), { quando: 'agora' });
  assert.equal((await camp(cid)).status, 'scheduled');
  await campaigns.processDue();
  c = await camp(cid);
  assert.equal(c.status, 'sent'); assert.equal(Number(c.live), 0);
  const mails = await mailsOf(cid);
  assert.deepEqual(mails.map((m) => m.to_email).sort(), [A.a1, A.a3, A.a4, A.a5].map((a) => a.email).sort());
  assert.ok(mails.every((m) => m.status === 'local'), 'fora de produção nada sai de verdade');
  const linkRow = await db.one('SELECT * FROM share_links WHERE id=?', c.share_link_id);
  for (const m of mails) {
    assert.match(m.body, new RegExp(`/l/${linkRow.code}`)); assert.ok(tokenIn(m.body), 'descadastro no rodapé');
    assert.match(m.body, /Enviada por Org \d+ Corridas \(CNPJ [\d./-]+\)/); assert.match(m.body, /Você recebe esta mensagem porque autorizou/);
    const hd = JSON.parse(m.headers);
    assert.match(hd['List-Unsubscribe'], /^<http:\/\/[^>]+\/descadastro\?t=[\w.-]+>$/); assert.equal(hd['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  }
  assert.match(mails.find((m) => m.to_email === A.a3.email).body, /^Olá, Atleta! /);
  pg = await o.c.get(url(ev, `/${cid}`));
  assert.match(pg.text, /Não enviada de verdade \(fora de produção\)/);
  assert.equal(metric(pg.text, 'total'), 4); assert.equal(metric(pg.text, 'local'), 4);
  // auditoria de tudo
  const acts = (await db.all("SELECT action FROM audit_log WHERE entity='campaign' AND entity_id=?", String(cid))).map((x) => x.action);
  for (const a of ['campaign.created', 'campaign.test_sent', 'campaign.submitted', 'admin.campaign.rejected', 'campaign.updated', 'admin.campaign.approved', 'campaign.scheduled', 'campaign.sending_started', 'campaign.finished']) assert.ok(acts.includes(a), a);
});

test('descadastro de um clique: token assinado, adulterado recusado, envios futuros sem a pessoa', async () => {
  const m1 = (await mailsOf(cid)).find((m) => m.to_email === A.a1.email);
  const tok = tokenIn(m1.body);
  const anon = new h.Client();
  // adulterado: assinatura trocada, outro usuário com a mesma assinatura, lixo
  const [uid, c0, sig] = tok.split('.');
  const flip = sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A');
  for (const bad of [`${uid}.${c0}.${flip}`, `${A.a2.user.id}.${c0}.${sig}`, `${uid}.${Number(c0) + 1}.${sig}`, 'abc', '']) {
    const g = await anon.get(`/descadastro?t=${encodeURIComponent(bad)}`);
    assert.equal(g.status, 400, bad); assert.match(g.text, /Link de descadastro inválido/);
    const p = await anon.post('/descadastro', { t: bad });
    assert.equal(p.status, 400);
  }
  assert.equal(Number((await db.one('SELECT marketing_opt_in m FROM users WHERE id=?', A.a1.user.id)).m), 1, 'nada mudou com token adulterado');
  assert.equal(Number((await db.one('SELECT marketing_opt_in m FROM users WHERE id=?', A.a2.user.id)).m), 0);
  // abrir o link só mostra a confirmação (robôs que abrem links não descadastram ninguém)
  const g = await anon.get(`/descadastro?t=${tok}`);
  assert.equal(g.status, 200); assert.match(g.text, /Não quero mais receber divulgações/); assert.match(g.text, /a\*\*\*@teste\.local/);
  assert.equal(Number((await db.one('SELECT marketing_opt_in m FROM users WHERE id=?', A.a1.user.id)).m), 1);
  // um clique pelo próprio programa de e-mail (RFC 8058): POST sem sessão nem CSRF
  const res = await fetch(`${base}/descadastro?t=${tok}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
  assert.equal(res.status, 200); assert.match(await res.text(), /Descadastro concluído/);
  assert.equal(Number((await db.one('SELECT marketing_opt_in m FROM users WHERE id=?', A.a1.user.id)).m), 0);
  assert.ok(await db.one("SELECT 1 FROM consents WHERE user_id=? AND doc_key='marketing_revoked' AND context='unsubscribe_link'", A.a1.user.id), 'retirada do consentimento registrada');
  assert.ok((await db.one('SELECT unsubscribed_at FROM campaign_recipients WHERE campaign_id=? AND user_id=?', cid, A.a1.user.id)).unsubscribed_at);
  assert.ok(await db.one("SELECT 1 FROM audit_log WHERE action='marketing.unsubscribed' AND user_id=? AND entity_id=?", A.a1.user.id, String(cid)));
  // de novo: já descadastrado
  assert.match((await anon.get(`/descadastro?t=${tok}`)).text, /Você já não recebe divulgações/);
  // a próxima campanha já não conta com a pessoa
  const r = await newCampaign({ name: 'Depois do descadastro', seg_favorites: 1 });
  assert.match(r.text, /data-estimate="2"/); // a3 e a4 (a1 saiu)
  const pg = await o.c.get(url(ev, `/${cid}`));
  assert.equal(metric(pg.text, 'unsubscribed'), 1);
  assert.doesNotMatch(pg.text, new RegExp(A.a1.email), 'organizador não vê quem se descadastrou');
});

test('limite diário por organização, agendamento, cancelamento e interrupção; reconfere o consentimento ao enfileirar', async () => {
  const used = await campaigns.usedToday(o.org.id);
  assert.equal(used, 5, '4 destinatários + 1 envio de teste contam no limite diário');
  // sem moderação e com limite de 1 mensagem a mais hoje
  await params({ campaigns_require_approval: undefined, campaign_daily_limit: used + 1 });
  assert.equal(await campaigns.requireApproval(), false); assert.equal(await campaigns.dailyLimit(), used + 1);
  let r = await newCampaign({ name: 'Lote 2', seg_favorites: 1, seg_past: 1 }); // a3, a4, a5
  const c2 = cidOf(r);
  r = await o.c.post(url(ev, `/${c2}/enviar`), { quando: 'agora' });
  assert.match(r.text, /Envio iniciado para 3 pessoa\(s\)/);
  await campaigns.processDue();
  let c = await camp(c2);
  assert.equal(c.status, 'sending'); assert.match(c.note, /Limite diário de envios da organização atingido/);
  const st = async () => Object.fromEntries((await db.all('SELECT user_id, status, error FROM campaign_recipients WHERE campaign_id=?', c2)).map((x) => [x.user_id, x]));
  let s = await st();
  assert.equal(s[A.a3.user.id].status, 'local'); assert.equal(s[A.a4.user.id].status, 'pending'); assert.equal(s[A.a5.user.id].status, 'pending');
  let pg = await o.c.get(url(ev, `/${c2}`));
  assert.match(pg.text, /Limite diário de envios/); assert.equal(metric(pg.text, 'pending'), 2);
  // a4 se descadastra pelo link de um e-mail anterior: o envio pendente é cancelado
  const tok4 = tokenIn((await mailsOf(cid)).find((m) => m.to_email === A.a4.email).body);
  await new h.Client().post('/descadastro', { t: tok4 });
  // a5 desliga a divulgação nas preferências: conferido de novo ao entrar na fila
  await A.a5.c.post('/minha-conta/preferencias', {});
  s = await st(); assert.equal(s[A.a4.user.id].status, 'cancelled'); assert.equal(s[A.a5.user.id].status, 'pending');
  // dia seguinte: o limite renova
  await campaigns.processDue({ now: new Date(Date.now() + 864e5) });
  s = await st(); assert.equal(s[A.a5.user.id].status, 'cancelled'); assert.match(s[A.a5.user.id].error, /autorização de divulgação retirada/);
  c = await camp(c2);
  assert.equal(c.status, 'sent'); assert.equal(c.note, null);
  assert.deepEqual((await mailsOf(c2)).map((m) => m.to_email), [A.a3.email], 'só quem continuou autorizando');

  // agendamento: nada sai antes da hora; cancelar antes do envio
  await params({ campaigns_require_approval: undefined, campaign_daily_limit: 1000 });
  r = await newCampaign({ name: 'Agendada', seg_favorites: 1 });
  const c3 = cidOf(r);
  r = await o.c.post(url(ev, `/${c3}/enviar`), { quando: 'agendar', agendar_para: '2020-01-01T10:00' });
  assert.equal(r.status, 400); assert.match(r.text, /precisa ser no futuro/);
  await o.c.post(url(ev, `/${c3}/enviar`), { quando: 'agendar', agendar_para: f.future(2) });
  c = await camp(c3);
  assert.equal(c.status, 'scheduled'); assert.ok(c.scheduled_at > new Date(Date.now() + 864e5).toISOString());
  await campaigns.processDue();
  assert.equal((await camp(c3)).status, 'scheduled', 'antes da hora não começa');
  pg = await o.c.get(url(ev, `/${c3}`));
  assert.match(pg.text, /agendado para/); assert.match(pg.text, /Cancelar campanha/);
  await o.c.post(url(ev, `/${c3}/cancelar`), {});
  await campaigns.processDue({ now: new Date(Date.now() + 5 * 864e5) });
  c = await camp(c3);
  assert.equal(c.status, 'cancelled'); assert.ok(c.cancelled_at);
  assert.equal(Number((await db.one('SELECT COUNT(*) n FROM campaign_recipients WHERE campaign_id=?', c3)).n), 0);
  assert.equal((await mailsOf(c3)).length, 0);
  // interromper durante o envio (limite esgotado): o que não saiu não sai mais
  await params({ campaigns_require_approval: undefined, campaign_daily_limit: 0 });
  r = await newCampaign({ name: 'Interrompida', seg_favorites: 1 });
  const c4 = cidOf(r);
  await o.c.post(url(ev, `/${c4}/enviar`), { quando: 'agora' });
  await campaigns.processDue();
  assert.equal((await camp(c4)).status, 'sending');
  assert.equal(Number((await db.one("SELECT COUNT(*) n FROM campaign_recipients WHERE campaign_id=? AND status='pending'", c4)).n), 1);
  await o.c.post(url(ev, `/${c4}/cancelar`), {});
  // evento encerrado no meio do envio: o restante não sai
  r = await newCampaign({ name: 'Evento encerrado', seg_favorites: 1 });
  const c5 = cidOf(r);
  await o.c.post(url(ev, `/${c5}/enviar`), { quando: 'agora' });
  await campaigns.processDue();
  assert.equal((await camp(c5)).status, 'sending');
  await db.run("UPDATE events SET status='closed' WHERE id=?", ev.id);
  try { await campaigns.processDue(); } finally { await db.run("UPDATE events SET status='published' WHERE id=?", ev.id); }
  c = await camp(c5);
  assert.equal(c.status, 'cancelled'); assert.match(c.note, /o evento deixou de estar com inscrições abertas/);
  assert.equal((await mailsOf(c5)).length, 0);
  await params({ campaigns_require_approval: undefined, campaign_daily_limit: 1000 });
  await campaigns.processDue({ now: new Date(Date.now() + 864e5) });
  assert.equal((await camp(c4)).status, 'cancelled');
  assert.equal(Number((await db.one("SELECT COUNT(*) n FROM campaign_recipients WHERE campaign_id=? AND status='cancelled'", c4)).n), 1);
  assert.equal((await mailsOf(c4)).length, 0);
  assert.ok(await db.one("SELECT 1 FROM audit_log WHERE action='campaign.interrupted' AND entity_id=?", String(c4)));
});

test('escopo da organização (IDOR): outra organização não vê, não altera e não envia', async () => {
  const before = await camp(cid);
  const g1 = await o2.c.get(url(ev, `/${cid}`));
  assert.equal(g1.status, 404);
  const g2 = await o2.c.get(url(ev2, `/${cid}`));
  assert.equal(g2.status, 404);
  for (const p of ['', '/enviar', '/enviar-para-aprovacao', '/cancelar', '/rascunho', '/teste', '/ia']) {
    const x = await o2.c.post(url(ev2, `/${cid}${p}`), { name: 'Invasão', channel: 'email', subject: 'x', body: 'invasão', seg_confirmed: 1, quando: 'agora' });
    assert.equal(x.status, 404, p);
  }
  const x = await o2.c.post(url(ev), { name: 'Invasão', channel: 'email', subject: 'x', body: 'y', seg_confirmed: 1 });
  assert.equal(x.status, 404);
  assert.deepEqual(await camp(cid), before);
  assert.equal(Number((await db.one('SELECT COUNT(*) n FROM campaigns WHERE org_id=?', o2.org.id)).n), 0);
  // a lista da outra organização não mostra campanhas alheias
  const l = await o2.c.get(url(ev2));
  assert.doesNotMatch(l.text, /Lote 1 por e-mail/);
  // atleta (sem organização) não chega à tela
  const a = await A.a2.c.get(url(ev));
  assert.doesNotMatch(a.text, /Campanhas de divulgação/);
});

test('variáveis seguras: troca numa passada só, texto escapado na tela, assunto sem quebra de linha', async () => {
  const bad = await newCampaign({ name: 'Variável errada', body: 'Use o cupom {cupom} {link}' });
  assert.equal(bad.status, 400); assert.match(bad.text, /Variável desconhecida: \{cupom\}/);
  const r = await newCampaign({ name: 'Escape', subject: '{evento}\r\nBcc: alvo@teste.local', body: 'Oi {nome}! <b>negrito</b> {evento} {Data} {link}', seg_favorites: 1 });
  const id = cidOf(r);
  assert.match(r.text, /&lt;b&gt;negrito&lt;\/b&gt;/); assert.doesNotMatch(r.text, /<b>negrito<\/b>/);
  const c = await camp(id);
  assert.ok(!/[\r\n]/.test(c.subject), 'assunto numa linha só');
  const savedName = ev.name;
  await db.run("UPDATE users SET name='Zé<script>alert(1)</script>{link} Souza' WHERE id=?", A.a3.user.id);
  await db.run("UPDATE events SET name='Corrida {nome} <i>' WHERE id=?", ev.id);
  try {
    const e = await db.one('SELECT * FROM events WHERE id=?', ev.id);
    const ctx = await campaigns.context(c, e, o.org);
    const msg = campaigns.render(c, ctx, await db.one('SELECT * FROM users WHERE id=?', A.a3.user.id));
    assert.ok(msg.body.startsWith('Oi Zéscriptalertscriptlink! <b>negrito</b> Corrida {nome} <i> '), msg.body.slice(0, 80));
    assert.equal(msg.body.split(ctx.url).length - 1, 1, '{link} vira o link uma vez só');
    assert.ok(!/[\r\n]/.test(msg.subject)); assert.match(msg.subject, /^Corrida \{nome\} <i> Bcc: alvo@teste\.local$/);
    const pg = await o.c.get(url(ev, `/${id}`));
    assert.match(pg.text, /Corrida \{nome\} &lt;i&gt;/); assert.doesNotMatch(pg.text, /<i> /);
    const ad = await campaigns.audience(e, c); assert.ok(ad.count >= 1);
  } finally {
    await db.run('UPDATE events SET name=? WHERE id=?', savedName, ev.id);
    await db.run('UPDATE users SET name=? WHERE id=?', A.a3.user.name, A.a3.user.id);
  }
});

test('métricas: cliques e inscrições confirmadas pelo link da campanha', async () => {
  const c = await camp(cid);
  const link = await db.one('SELECT * FROM share_links WHERE id=?', c.share_link_id);
  const novo = await f.athlete();
  const click = await novo.c.get(`/l/${link.code}`, { headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 14)' } });
  assert.equal(click.status, 200); assert.match(click.text, /utm_source=campanha/); assert.match(click.text, new RegExp(`utm_campaign=${cid}`));
  await f.register(novo, ev);
  assert.equal((await db.one('SELECT share_link_id FROM orders WHERE user_id=? AND event_id=?', novo.user.id, ev.id)).share_link_id, link.id);
  const m = await campaigns.metrics(c);
  // descadastros desta campanha: a1 (um clique) e a4 (link do e-mail desta campanha, no teste do limite diário)
  assert.equal(m.clicks, 1); assert.equal(m.registrations, 1); assert.equal(m.unsubscribed, 2); assert.equal(m.total, 4);
  const pg = await o.c.get(url(ev, `/${cid}`));
  assert.equal(metric(pg.text, 'clicks'), 1); assert.equal(metric(pg.text, 'registrations'), 1); assert.equal(metric(pg.text, 'unsubscribed'), 2);
  const list = await o.c.get(url(ev));
  assert.match(list.text, /Lote 1 por e-mail/);
  // o link da campanha não aparece misturado nos links rápidos da Divulgação
  const div = await o.c.get(`/organizador/eventos/${ev.id}/divulgacao`);
  assert.ok(!div.text.includes(`/l/${link.code}`));
});

test('envio real (produção): SMTP com List-Unsubscribe, consentimento conferido de novo, falhas nas métricas; WhatsApp pela Twilio', async (t) => {
  const failing = await f.athlete();
  const smtp = await fakeSmtp(new Set([failing.email]));
  const realFetch = global.fetch; const twilio = [];
  t.after(async () => { global.fetch = realFetch; campaigns.setDeps({ live: null }); smtp.server.close(); await adm.post('/admin/integracoes/mail', { smtp_pass__remover: 1, smtp_host: '', smtp_secure: 'starttls' }); await adm.post('/admin/integracoes/messaging', { provider: '', auth_token__remover: 1 }); });
  campaigns.setDeps({ live: true });
  // produção sem provedor: não deixa enviar
  let r = await newCampaign({ name: 'Sem SMTP', seg_favorites: 1 });
  assert.match(r.text, /O envio de e-mail ainda não foi configurado/);
  await adm.post('/admin/integracoes/mail', { smtp_host: '127.0.0.1', smtp_port: String(smtp.port), smtp_secure: 'none', smtp_user: 'u', smtp_pass: 'p', from: 'IaraRun <nao-responda@teste.local>' });
  assert.equal(config.mail.mode, 'smtp');
  await optIn(A.a2); await optIn(failing); await f.register(failing, ev);
  r = await newCampaign({ name: 'Produção', seg_confirmed: 1 }); // a2, a3, failing (a1 descadastrou; o novo atleta não autorizou)
  const id = cidOf(r);
  assert.doesNotMatch(r.text, /nenhuma mensagem de campanha sai de verdade/);
  assert.match(r.text, /data-estimate="3"/);
  await o.c.post(url(ev, `/${id}/enviar`), { quando: 'agora' });
  await campaigns.processDue();
  let c = await camp(id);
  assert.equal(Number(c.live), 1); assert.equal(c.status, 'sending');
  assert.deepEqual((await mailsOf(id)).map((m) => m.status), ['queued', 'queued', 'queued']);
  // a2 retira a autorização depois de entrar na fila, antes do envio
  await A.a2.c.post('/minha-conta/preferencias', {});
  for (let i = 0; i < delivery.MAX_ATTEMPTS; i++) await delivery.processQueue();
  const byTo = Object.fromEntries((await mailsOf(id)).map((m) => [m.to_email, m]));
  assert.equal(byTo[A.a2.email].status, 'cancelled'); assert.equal(byTo[A.a3.email].status, 'sent'); assert.equal(byTo[failing.email].status, 'failed');
  const got = smtp.received.filter((m) => m.rcpt.join().includes(A.a3.email));
  assert.equal(got.length, 1);
  assert.match(got[0].data, /List-Unsubscribe:\s+<http:\/\/[^>]+\/descadastro\?t=[\w.-]+>/); assert.match(got[0].data, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
  assert.match(got[0].data, /Reply-To: atendimento\d+@teste\.local/);
  assert.ok(!smtp.received.some((m) => m.rcpt.join().includes(A.a2.email)), 'quem retirou a autorização não recebe');
  await campaigns.processDue();
  c = await camp(id);
  assert.equal(c.status, 'sent');
  const m = await campaigns.metrics(c);
  assert.equal(m.sent, 1); assert.equal(m.failed, 1); assert.equal(m.cancelled, 1);
  const pg = await o.c.get(url(ev, `/${id}`));
  assert.equal(metric(pg.text, 'sent'), 1); assert.equal(metric(pg.text, 'failed'), 1);

  // WhatsApp pela Twilio: só quem autorizou divulgação E o canal
  global.fetch = async (u, opts) => { if (!String(u).startsWith('https://api.twilio.com/')) return realFetch(u, opts); twilio.push(Object.fromEntries(new URLSearchParams(opts.body))); return new Response(JSON.stringify({ sid: `SM${twilio.length}` }), { status: 201 }); };
  await adm.post('/admin/integracoes/messaging', { provider: 'twilio', account_sid: 'AC1', auth_token: 'tok', whatsapp_from: '+5511900000001' });
  r = await newCampaign({ name: 'WhatsApp', channel: 'whatsapp', subject: '', body: 'Oi {nome}! {evento}: {link}', seg_confirmed: 1 });
  const w = cidOf(r);
  assert.match(r.text, /modelo aprovado pela Meta/);
  await o.c.post(url(ev, `/${w}/enviar`), { quando: 'agora' });
  await campaigns.processDue(); await delivery.processQueue(); await campaigns.processDue();
  assert.equal(twilio.length, 1); assert.equal(twilio[0].To, 'whatsapp:+5511988881111');
  assert.match(twilio[0].Body, /^Oi Atleta! /); assert.match(twilio[0].Body, /Não quer mais receber\? http:\/\/[^ ]+\/descadastro\?t=/);
  assert.equal((await camp(w)).status, 'sent');
  assert.equal((await db.one('SELECT category FROM message_log WHERE campaign_id=?', w)).category, 'marketing');
});

test('escrever com IA: texto do agente de divulgação marcado como IA, com o {link} da campanha e revisão obrigatória', async () => {
  ai.setDeps({ anthropicFactory });
  Object.assign(config.ai.anthropic, { enabled: 'on', apiKey: 'sk-ant-falsa', model: 'claude-teste', serverFallback: '' });
  Object.assign(config.ai.fn.promo, { enabled: 'on', primary: 'anthropic', fallback: '', limit: 0 });
  let r = await newCampaign({ name: 'Com IA', body: '', seg_favorites: 1 });
  const id = cidOf(r);
  assert.match(r.text, /Escrever com IA/);
  aiNext = { email: { assunto: 'Corra com a gente', corpo: 'Olá!\n\nAs inscrições estão abertas: {{link}}\n\nAté a largada!' } };
  r = await o.c.post(url(ev, `/${id}/ia`), { tom: 'animado' });
  assert.match(r.text, /Texto gerado por IA/);
  let c = await camp(id);
  assert.equal(Number(c.ai_generated), 1); assert.equal(c.subject, 'Corra com a gente');
  assert.match(c.body, /As inscrições estão abertas: \{link\}/); assert.doesNotMatch(c.body, /\/l\//, 'o link curto padrão virou {link}');
  for (const p of [A.a1.email, A.a3.email, A.a1.cpf]) assert.ok(!JSON.stringify(aiCalls).includes(p), 'dados de atletas não vão para a IA');
  assert.match(r.text, /Texto gerado por IA — revise antes de enviar/);
  // envio pede a confirmação de revisão
  r = await o.c.post(url(ev, `/${id}/enviar`), { quando: 'agora' });
  assert.equal(r.status, 400); assert.match(r.text, /Confirme que revisou o texto gerado por IA/);
  await o.c.post(url(ev, `/${id}/enviar`), { quando: 'agora', revisado: 1 });
  c = await camp(id);
  assert.equal(c.status, 'scheduled');
  assert.ok(await db.one("SELECT 1 FROM audit_log WHERE action='campaign.scheduled' AND entity_id=? AND detail LIKE '%ai_reviewed%'", String(id)));
  // ponte a partir dos rascunhos da aba Divulgação (só da própria organização)
  const d = await db.one("SELECT * FROM ai_drafts WHERE event_id=? AND kind='email' ORDER BY id DESC", ev.id);
  const nova = await o.c.get(url(ev, `/nova?rascunho=${d.id}`));
  assert.match(nova.text, /Texto trazido do rascunho do agente de divulgação/); assert.match(nova.text, /As inscrições estão abertas: \{link\}/);
  const alheio = await o2.c.get(url(ev2, `/nova?rascunho=${d.id}`));
  assert.doesNotMatch(alheio.text, /As inscrições estão abertas/);
  const div = await o.c.get(`/organizador/eventos/${ev.id}/divulgacao`);
  assert.match(div.text, /Usar em uma campanha/);
});

test('aprovação vale só para a versão vista pela administração; nome e data do evento congelados na análise', async () => {
  await params(); // aprovação obrigatória
  let r = await newCampaign({ name: 'Versão A' });
  const id = cidOf(r);
  await o.c.post(url(ev, `/${id}/enviar-para-aprovacao`), {});
  assert.equal((await camp(id)).status, 'pending_approval');
  const seen = await adm.get('/admin/campanhas');
  const v1 = new RegExp(`/admin/campanhas/${id}/aprovar" class="inline"><input type="hidden" name="_csrf" value="[^"]*"><input type="hidden" name="v" value="([^"]+)"`).exec(seen.text)[1];
  // o organizador volta para rascunho, troca o texto e envia de novo enquanto a tela antiga está aberta
  await o.c.post(url(ev, `/${id}/rascunho`), {});
  await o.c.post(url(ev, `/${id}`), { name: 'Versão A', channel: 'email', subject: 'Oi {evento}', body: 'Texto B nunca visto {link}', seg_confirmed: 1 });
  await o.c.post(url(ev, `/${id}/enviar-para-aprovacao`), {});
  assert.equal((await camp(id)).status, 'pending_approval');
  r = await adm.post(`/admin/campanhas/${id}/aprovar`, { v: v1 });
  assert.equal(r.status, 409); assert.match(r.text, /A campanha mudou desde que você abriu a página/);
  assert.equal((await camp(id)).status, 'pending_approval', 'o texto novo não foi aprovado sem ser visto');
  await decide(id, 'aprovar');
  assert.equal((await camp(id)).status, 'approved');
  // depois da aprovação, mudar o nome do evento não muda o texto que sai
  const saved = (await db.one('SELECT name FROM events WHERE id=?', ev.id)).name;
  await db.run("UPDATE events SET name='Nome trocado depois' WHERE id=?", ev.id);
  try {
    const c = await camp(id); const e = await db.one('SELECT * FROM events WHERE id=?', ev.id);
    const msg = campaigns.render(c, await campaigns.context(c, e, o.org), A.a3.user);
    assert.equal(msg.subject, `Oi ${saved}`); assert.doesNotMatch(msg.body, /Nome trocado depois/);
  } finally { await db.run('UPDATE events SET name=? WHERE id=?', saved, ev.id); }
  await o.c.post(url(ev, `/${id}/cancelar`), {});
});

test('voltar para rascunho durante a montagem da lista: ou volta sem destinatários, ou o envio segue e o pedido é recusado', async () => {
  await params({ campaigns_require_approval: undefined, campaign_daily_limit: 1000 });
  for (let i = 0; i < 3; i++) {
    const r = await newCampaign({ name: `Corrida contra o relógio ${i}` });
    const id = cidOf(r);
    await o.c.post(url(ev, `/${id}/enviar`), { quando: 'agora' });
    assert.equal((await camp(id)).status, 'scheduled');
    const [, back] = await Promise.all([campaigns.startSending(id), o.c.post(url(ev, `/${id}/rascunho`), {})]);
    const c = await camp(id);
    const n = Number((await db.one('SELECT COUNT(*) n FROM campaign_recipients WHERE campaign_id=?', id)).n);
    if (c.status === 'draft') { assert.equal(n, 0, 'voltou para rascunho sem lista montada'); assert.equal(back.status, 200); }
    else { assert.equal(c.status, 'sending'); assert.ok(n > 0); assert.equal(back.status, 400, 'não volta para rascunho depois que o envio começou'); }
    await o.c.post(url(ev, `/${id}/cancelar`), {});
  }
});

test('público "atletas de eventos anteriores" só com acesso a todos os eventos; teste só para e-mail confirmado; limite de testes por organização', async () => {
  const mem = new h.Client(); await h.signup(mem, { name: 'Colaboradora Divulgação', email: 'divulga@teste.local' });
  await o.c.post('/organizador/equipe', { email: 'divulga@teste.local', perm_communication: 1, [`ev_${ev.id}`]: 1 });
  await mem.post('/contexto', { context: `org:${o.org.id}` });
  let r = await mem.get(url(ev, '/nova'));
  assert.equal(r.status, 200); assert.match(r.text, /id="cp-seg-past"[^>]*disabled/);
  r = await mem.post(url(ev), { name: 'Escopo', channel: 'email', subject: 'Oi', body: 'Olá {nome} {link}', seg_past: 1 });
  assert.equal(r.status, 400); assert.match(r.text, /só pode ser usado por quem tem acesso a todos os eventos/);
  r = await mem.post(url(ev), { name: 'Escopo ok', channel: 'email', subject: 'Oi', body: 'Olá {nome} {link}', seg_favorites: 1 });
  const id = cidOf(r);
  assert.ok(id);
  // e-mail não confirmado: o teste não sai (conta criada com o e-mail de outra pessoa não vira canal de envio)
  r = await mem.post(url(ev, `/${id}/teste`), {});
  assert.equal(r.status, 400); assert.match(r.text, /Confirme o seu e-mail/);
  // limite de testes por organização, somando todas as campanhas
  const fill = campaigns.MAX_TESTS_PER_DAY - await campaigns.testsToday(o.org.id);
  for (let i = 0; i < fill; i++) await db.run("INSERT INTO outbox(to_email,subject,body,category,status,campaign_id) VALUES(?,'lote de teste','x','campaign_test','local',?)", o.email, cid);
  r = await o.c.post(url(ev, `/${id}/teste`), {});
  assert.equal(r.status, 400); assert.match(r.text, /Limite de 10 envios de teste por dia para a organização/);
  await db.run("DELETE FROM outbox WHERE subject='lote de teste' AND campaign_id=?", cid);
  await o.c.post(url(ev, `/${id}/cancelar`), {});
});

test('teste por WhatsApp em produção só para telefone confirmado por código; divulgação por WhatsApp com autorização própria', async (t) => {
  const realFetch = global.fetch; const twilio = [];
  global.fetch = async (u, opts) => { if (!String(u).startsWith('https://api.twilio.com/')) return realFetch(u, opts); twilio.push(Object.fromEntries(new URLSearchParams(opts.body))); return new Response(JSON.stringify({ sid: `SM${twilio.length}` }), { status: 201 }); };
  t.after(async () => { global.fetch = realFetch; campaigns.setDeps({ live: null }); await adm.post('/admin/integracoes/messaging', { provider: '', auth_token__remover: 1 }); });
  await adm.post('/admin/integracoes/messaging', { provider: 'twilio', account_sid: 'AC1', auth_token: 'tok', whatsapp_from: '+5511900000001' });
  campaigns.setDeps({ live: true });
  const r0 = await newCampaign({ name: 'Teste WhatsApp', channel: 'whatsapp', subject: '', body: 'Oi {nome}! {evento}: {link}' });
  const id = cidOf(r0);
  const me = await db.one('SELECT * FROM users WHERE email=?', o.email);
  let x = await o.c.post(url(ev, `/${id}/teste`), {});
  assert.equal(x.status, 400); assert.match(x.text, /Cadastre seu telefone/);
  await o.c.post('/minha-conta/perfil', { name: me.name, phone: '(11) 97777-1234' });
  x = await o.c.post(url(ev, `/${id}/teste`), {});
  assert.equal(x.status, 400); assert.match(x.text, /Confirme o seu telefone/);
  assert.equal(twilio.length, 0, 'nada sai para número não confirmado');
  // confirmação por código (SMS/WhatsApp da plataforma, texto fixo)
  const pg = await o.c.get('/minha-conta/perfil');
  assert.match(pg.text, /Confirmação do telefone/); assert.match(pg.text, /Enviar código/);
  await o.c.post('/minha-conta/perfil/telefone/codigo', {});
  assert.equal(twilio.length, 1); assert.equal(twilio[0].To, 'whatsapp:+5511977771234'); assert.match(twilio[0].Body, /código para confirmar este telefone/);
  const code = /(\d{6})/.exec(twilio[0].Body)[1];
  x = await o.c.post('/minha-conta/perfil/telefone/confirmar', { codigo: code === '000000' ? '111111' : '000000' });
  assert.equal(x.status, 400); assert.match(x.text, /Código incorreto/);
  await o.c.post('/minha-conta/perfil/telefone/confirmar', { codigo: code });
  assert.equal((await db.one('SELECT phone_verified FROM users WHERE id=?', me.id)).phone_verified, '+5511977771234');
  x = await o.c.post(url(ev, `/${id}/teste`), {});
  assert.match(x.text, /Teste enviado para \+55 11 •••• 1234/);
  const tm = await db.one("SELECT * FROM message_log WHERE campaign_id=? AND category='campaign_test' ORDER BY id DESC", id);
  assert.equal(tm.to_phone, '+5511977771234'); assert.equal(tm.status, 'queued'); assert.match(tm.body, /^\[TESTE\] /);
  // trocar o telefone desfaz a confirmação
  await o.c.post('/minha-conta/perfil', { name: me.name, phone: '(11) 96666-0000' });
  x = await o.c.post(url(ev, `/${id}/teste`), {});
  assert.equal(x.status, 400); assert.match(x.text, /Confirme o seu telefone/);
  await db.run("UPDATE message_log SET status='cancelled' WHERE category='campaign_test' AND campaign_id=?", id);
  await o.c.post(url(ev, `/${id}/cancelar`), {});

  // LGPD: autorizar avisos por WhatsApp não autoriza divulgação por WhatsApp (finalidade própria)
  const p = await f.athlete();
  await p.c.post('/minha-conta/perfil', { name: p.user.name, phone: '(11) 95555-0000' });
  await p.c.post('/minha-conta/preferencias', { marketing: 1, c_whatsapp: 1 });
  let u = await db.one('SELECT * FROM users WHERE id=?', p.user.id);
  assert.equal(campaigns.exclusion(u, 'whatsapp'), 'no_channel'); assert.equal(campaigns.exclusion(u, 'email'), null);
  assert.match((await p.c.get('/minha-conta/preferencias')).text, /Também receber divulgação de eventos por WhatsApp/);
  // divulgação já na fila para quem não autorizou a divulgação por WhatsApp é cancelada no envio; o aviso transacional sai
  const mk = Number((await db.run("INSERT INTO message_log(user_id,channel,to_phone,body,category,status) VALUES(?,'whatsapp','+5511955550000','promo','marketing','queued')", p.user.id)).lastInsertRowid);
  const tr = Number((await db.run("INSERT INTO message_log(user_id,channel,to_phone,body,category,status) VALUES(?,'whatsapp','+5511955550000','aviso','transactional','queued')", p.user.id)).lastInsertRowid);
  await delivery.processQueue();
  assert.equal((await db.one('SELECT status, error FROM message_log WHERE id=?', mk)).status, 'cancelled');
  assert.equal((await db.one('SELECT status FROM message_log WHERE id=?', tr)).status, 'sent');
  await p.c.post('/minha-conta/preferencias', { marketing: 1, c_whatsapp: 1, m_whatsapp: 1 });
  u = await db.one('SELECT * FROM users WHERE id=?', p.user.id);
  assert.equal(campaigns.exclusion(u, 'whatsapp'), null);
  assert.ok(await db.one("SELECT 1 FROM consents WHERE user_id=? AND doc_key='marketing_whatsapp' AND context='preferences'", p.user.id), 'consentimento registrado');
});

test('organização não ativa: sem teste nem envio; agendada cancelada e envio em andamento interrompido', async () => {
  await params({ campaigns_require_approval: undefined, campaign_daily_limit: 0 }); // limite 0: o envio fica esperando a vez
  let r = await newCampaign({ name: 'Agendada antes da suspensão' });
  const sched = cidOf(r);
  await o.c.post(url(ev, `/${sched}/enviar`), { quando: 'agendar', agendar_para: f.future(1) });
  r = await newCampaign({ name: 'Em envio na suspensão' });
  const sending = cidOf(r);
  await o.c.post(url(ev, `/${sending}/enviar`), { quando: 'agora' });
  await campaigns.processDue();
  assert.equal((await camp(sched)).status, 'scheduled'); assert.equal((await camp(sending)).status, 'sending');
  await adm.post(`/admin/organizadores/${o.org.id}/decisao`, { decisao: 'suspended', note: 'Teste de suspensão' });
  assert.equal((await db.one('SELECT status FROM organizations WHERE id=?', o.org.id)).status, 'suspended');
  try {
    r = await o.c.post(url(ev, `/${sending}/teste`), {});
    assert.equal(r.status, 403); assert.match(r.text, /depois que a plataforma verificar e ativar a sua organização/);
    await campaigns.processDue({ now: new Date(Date.now() + 2 * 864e5) });
    const a = await camp(sched); const b = await camp(sending);
    assert.equal(a.status, 'cancelled'); assert.match(a.note, /a organização não estava ativa/);
    assert.equal(b.status, 'cancelled'); assert.match(b.note, /a organização deixou de estar ativa/);
    assert.equal(Number((await db.one("SELECT COUNT(*) n FROM campaign_recipients WHERE campaign_id=? AND status='pending'", sending)).n), 0);
    assert.ok(await db.one("SELECT 1 FROM audit_log WHERE action='campaign.interrupted' AND entity_id=? AND detail LIKE '%org_not_active%'", String(sending)));
  } finally {
    await adm.post(`/admin/organizadores/${o.org.id}/decisao`, { decisao: 'active', note: 'Reativada' });
    await params({ campaigns_require_approval: undefined, campaign_daily_limit: 1000 });
  }
  assert.equal((await db.one('SELECT status FROM organizations WHERE id=?', o.org.id)).status, 'active');
});

test('fila de envio: avisos transacionais passam na frente da divulgação', async (t) => {
  const smtp = await fakeSmtp();
  t.after(async () => { smtp.server.close(); await adm.post('/admin/integracoes/mail', { smtp_pass__remover: 1, smtp_host: '', smtp_secure: 'starttls' }); });
  await adm.post('/admin/integracoes/mail', { smtp_host: '127.0.0.1', smtp_port: String(smtp.port), smtp_secure: 'none', smtp_user: 'u', smtp_pass: 'p', from: 'IaraRun <nao-responda@teste.local>' });
  await db.run("UPDATE outbox SET status='cancelled' WHERE status IN ('queued','retry')");
  for (let i = 0; i < 25; i++) await db.run("INSERT INTO outbox(to_email,subject,body,category,status) VALUES(?,?,'x','marketing','queued')", A.a3.email, `Divulgação ${i}`);
  await db.run("INSERT INTO outbox(to_email,subject,body,category,status) VALUES('senha@teste.local','Redefinição de senha','x','transactional','queued')");
  await delivery.processQueue();
  assert.equal((await db.one("SELECT status FROM outbox WHERE subject='Redefinição de senha'")).status, 'sent', 'o aviso transacional não espera a divulgação');
  assert.equal(Number((await db.one("SELECT COUNT(*) n FROM outbox WHERE subject LIKE 'Divulgação %' AND status='queued'")).n), 6, 'a divulgação usa só a vez que sobra');
  await db.run("UPDATE outbox SET status='cancelled' WHERE status IN ('queued','retry')");
});
