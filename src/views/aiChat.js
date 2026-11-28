'use strict';
/**
 * Atendente virtual na página pública do evento. Melhoria progressiva: sem JavaScript é um formulário
 * comum (POST e página com a resposta); com JavaScript vira um painel que abre por botão, com foco
 * gerenciado, histórico anunciado por aria-live e envio sem recarregar (public/js/app.js).
 * Todo texto (pergunta e resposta) é escapado: a resposta da IA nunca vira HTML.
 * Só o texto escrito pela IA leva o selo "gerada por IA"; avisos do sistema (limite, falha) aparecem como aviso.
 */
const { html, maskEmail } = require('../lib/util');
const { csrf, field, badge } = require('./layout');
const attendant = require('../lib/attendant');

/**
 * "Falar com o organizador": abre chamado (pede e-mail de quem não entrou na conta).
 * Na volta com erro, mantém o que a pessoa digitou e marca o campo com problema (errors.email / .message / .consent).
 */
function contactForm(req, ev, { message = '', open = false, email = '', consent = false, errors = {} } = {}) {
  return html`<details class="ai-contact" id="falar-organizador" data-ai-contact ${open ? 'open' : ''}><summary>Falar com o organizador</summary>
  <form method="post" action="/e/${ev.slug}/atendente/organizador" novalidate>${csrf(req)}
    ${req.user ? html`<p class="muted">A resposta vai para o e-mail da sua conta (${maskEmail(req.user.email)}).</p>` : field('email', 'Seu e-mail', { type: 'email', required: true, value: email, error: errors.email, id: 'ai-contact-email', attrs: 'autocomplete="email" maxlength="200"', hint: 'Usado só para o organizador responder esta mensagem.' })}
    ${field('mensagem', 'Mensagem para o organizador', { type: 'textarea', rows: 4, value: message, required: true, error: errors.message, id: 'ai-contact-msg', attrs: 'maxlength="2000" data-ai-contact-msg' })}
    <div class="hp-field" aria-hidden="true"><label for="ai-contact-site">Deixe em branco</label><input id="ai-contact-site" name="website" tabindex="-1" autocomplete="off"></div>
    ${field('consent', `Autorizo enviar ${req.user ? 'o e-mail da minha conta' : 'meu e-mail'} e esta mensagem à organização do evento para que ela me responda.`, { type: 'checkbox', required: true, value: consent, error: errors.consent, id: 'ai-contact-consent' })}
    <button class="btn btn-ghost">Enviar ao organizador</button></form></details>`;
}

/** Formulário de pergunta (mesmo HTML no widget e na página de resposta). */
const questionForm = (req, ev, id = 'ai-q') => html`<form method="post" action="/e/${ev.slug}/atendente" class="ai-chat-form" data-ai-chat-form novalidate>${csrf(req)}
  <label for="${id}">Sua pergunta sobre o evento</label>
  <textarea id="${id}" name="pergunta" rows="3" maxlength="${String(attendant.MAX_QUESTION)}" required aria-describedby="${id}-hint"></textarea>
  <small class="hint" id="${id}-hint">Até ${String(attendant.MAX_QUESTION)} caracteres. Não escreva dados pessoais (CPF, telefone, e-mail).</small>
  <button class="btn">Perguntar</button></form>`;

/** Widget da página do evento (só quando o atendente está disponível). */
function widget(req, ev) {
  if (!attendant.available(ev)) return '';
  return html`<section class="card ai-chat" id="atendente" aria-labelledby="ai-chat-title" data-ai-chat>
  <h2 id="ai-chat-title">Dúvidas sobre o evento?</h2>
  <p class="ai-notice" role="note">${attendant.NOTICE}</p>
  <button type="button" class="btn btn-block" data-ai-chat-open aria-expanded="true" aria-controls="ai-chat-panel" hidden>Perguntar ao atendente virtual</button>
  <div class="ai-chat-panel" id="ai-chat-panel" role="region" aria-label="Atendente virtual" data-ai-chat-panel>
    <p class="muted">O atendente virtual responde com base nas informações publicadas nesta página.</p>
    <div class="ai-chat-log" data-ai-chat-log aria-live="polite" aria-relevant="additions"></div>
    <p class="ai-chat-status" id="ai-chat-status" data-ai-chat-status aria-live="polite"></p>
    ${questionForm(req, ev)}
    ${contactForm(req, ev)}
    <button type="button" class="linklike ai-chat-close" data-ai-chat-close hidden>Fechar o atendente</button>
  </div></section>`;
}

/** Bloco da resposta: selo de IA só no texto escrito pela IA; limite e falha aparecem como aviso do sistema. */
function resultBlock(result) {
  if (result.outcome === 'limit' || result.outcome === 'error') return html`<div class="alert alert-warn" role="status"><strong>Aviso:</strong> ${result.answer}</div>`;
  return html`<div class="ai-msg ai-msg-a" role="status"><strong>${result.ai ? badge('Resposta gerada por IA', 'info') : 'Atendente virtual'}</strong><p class="ai-answer">${result.answer}</p></div>`;
}

/** Página da resposta (sem JavaScript). */
function answerPage(req, ev, { question, result, error, off = false }) {
  const ok = result && !error;
  if (off) return html`<section class="card ai-chat-page"><p><a href="/e/${ev.slug}">← ${ev.name}</a></p><h1>Atendente virtual</h1><div class="alert alert-info" role="status">${error}</div><p>Use os contatos de atendimento informados na página do evento.</p></section>`;
  return html`<section class="card ai-chat-page"><p><a href="/e/${ev.slug}">← ${ev.name}</a></p>
  <h1>Atendente virtual</h1>
  <p class="ai-notice" role="note">${attendant.NOTICE}</p>
  ${question ? html`<div class="ai-msg ai-msg-q"><strong>Sua pergunta</strong><p class="ai-answer">${question}</p></div>` : ''}
  ${error ? html`<div class="alert alert-error" role="alert">${error}</div>` : ''}
  ${ok ? resultBlock(result) : ''}
  ${contactForm(req, ev, { message: question || '', open: !ok || !result.known })}
  <h2>Fazer outra pergunta</h2>${questionForm(req, ev, 'ai-q2')}</section>`;
}

/** Página de "Falar com o organizador" quando falta algo: mantém o que foi digitado e marca o campo com problema. */
function contactErrorPage(req, ev, { email = '', message = '', consent = false, error, field: bad = null }) {
  const errors = bad ? { [bad]: error } : {};
  return html`<section class="card ai-chat-page"><p><a href="/e/${ev.slug}">← ${ev.name}</a></p>
  <h1>Falar com o organizador</h1>
  <div class="alert alert-error" role="alert">${error}</div>
  ${contactForm(req, ev, { message, email, consent, errors, open: true })}</section>`;
}

module.exports = { widget, answerPage, contactForm, contactErrorPage };
