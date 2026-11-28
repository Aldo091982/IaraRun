'use strict';
/**
 * Atendente virtual na página pública do evento (/e/:slug).
 *   POST /e/:slug/atendente              pergunta (formulário comum ou fetch com Accept: application/json)
 *   POST /e/:slug/atendente/organizador  "Falar com o organizador": abre chamado (support_tickets, kind=event)
 * Só funciona com o atendente ligado no evento, a função "Atendente virtual" pronta na Central de IA e a
 * organização ativa (verificada pela plataforma).
 */
const express = require('express');
const db = require('../db');
const { html } = require('../lib/util');
const attendant = require('../lib/attendant');
const { loadPublicEvent } = require('./public');
const { answerPage, contactErrorPage } = require('../views/aiChat');

const r = express.Router();
const wantsJson = (req) => /application\/json/.test(req.get('accept') || '');
const OFF = 'O atendente virtual não está disponível para este evento.';
const orgActive = async (ev) => (await db.one('SELECT status FROM organizations WHERE id=?', ev.org_id))?.status === 'active';

r.post('/e/:slug/atendente', async (req, res) => {
  const ev = await loadPublicEvent(req);
  res.set('Cache-Control', 'no-store');
  const rawQ = String(req.body.pergunta ?? '');
  const question = attendant.cleanQuestion(rawQ);
  const fail = (status, error, message) => (wantsJson(req)
    ? res.status(status).json({ ok: false, error, message })
    : res.status(status).page({ title: `Atendente virtual — ${ev.name}`, body: answerPage(req, ev, { question: question.slice(0, attendant.MAX_QUESTION), error: message, off: error === 'off' }) }));
  if (!attendant.available(ev) || !await orgActive(ev)) return fail(404, 'off', OFF);
  if (question.length < 3) return fail(400, 'empty', 'Escreva sua pergunta (pelo menos 3 caracteres).');
  if (rawQ.trim().length > attendant.MAX_QUESTION) return fail(400, 'too_long', `A pergunta pode ter até ${attendant.MAX_QUESTION} caracteres.`);
  const wait = attendant.askLimits.take(attendant.limitKeys(req));
  if (wait) { res.set('Retry-After', String(wait * 60)); return fail(429, 'rate_limited', `Muitas perguntas em pouco tempo. Tente de novo em ${wait} minuto(s) ou fale com o organizador.`); }
  const busy = await attendant.eventBusy(ev);
  if (busy) { res.set('Retry-After', '1800'); return fail(429, 'event_busy', busy); }
  const out = await attendant.ask(ev, question);
  if (wantsJson(req)) return res.json({ ok: true, outcome: out.outcome, known: out.known, ai: out.ai, answer: out.answer, question: out.question, notice: attendant.NOTICE });
  res.page({ title: `Atendente virtual — ${ev.name}`, body: answerPage(req, ev, { question: out.question, result: out }) });
});

r.post('/e/:slug/atendente/organizador', async (req, res) => {
  const ev = await loadPublicEvent(req);
  res.set('Cache-Control', 'no-store');
  const back = html`<p><a class="btn" href="/e/${ev.slug}">Voltar ao evento</a></p>`;
  const done = html`<section class="card ai-chat-page"><h1>Mensagem enviada</h1><p>Sua mensagem foi enviada à organização de <strong>${ev.name}</strong>. A resposta chega no e-mail informado.</p>${back}</section>`;
  if (String(req.body.website || '').trim()) return res.page({ title: 'Mensagem enviada', body: done }); // campo-armadilha preenchido: robô
  const typed = { email: String(req.body.email || '').trim().slice(0, 200), message: String(req.body.mensagem || '').slice(0, 2000), consent: !!req.body.consent };
  const show = (status, error, field = null) => res.status(status).page({ title: `Falar com o organizador — ${ev.name}`, body: contactErrorPage(req, ev, { ...typed, error, field }) });
  const off = (status, message) => res.status(status).page({ title: `Falar com o organizador — ${ev.name}`, body: answerPage(req, ev, { error: message, off: true }) });
  // Faz parte do atendente virtual: só aceita mensagens quando o organizador o ligou no evento
  if (!ev.ai_chat_enabled || !await orgActive(ev)) return off(404, OFF);
  if (ev.status === 'draft') return show(400, 'Prévia de rascunho: mensagens só podem ser enviadas depois da publicação do evento.');
  if (!req.body.consent) return show(400, 'Marque a autorização para enviarmos seu contato e sua mensagem ao organizador.', 'consent');
  const wait = attendant.contactLimits.take(attendant.limitKeys(req));
  if (wait) return show(429, `Muitas mensagens em pouco tempo. Tente de novo em ${wait} minuto(s).`);
  const busy = await attendant.contactBusy(ev);
  if (busy) return show(429, busy);
  try {
    await attendant.createTicket(ev, { user: req.user || null, email: req.body.email, message: req.body.mensagem });
  } catch (e) { if (!e.userMessage) throw e; return show(400, e.userMessage, e.field || null); }
  res.page({ title: 'Mensagem enviada', body: done });
});

module.exports = r;
