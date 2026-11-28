'use strict';
/**
 * Comprovante de retirada do kit: mesma página para a equipe do evento (/organizador/eventos/:id/retiradas/:gid)
 * e para o atleta ou quem fez a inscrição (/minha-conta/ingressos/:id/retirada). Datas no fuso do evento.
 * A imagem da assinatura vem de uma rota autenticada (cada visualização fica na auditoria).
 */
const { html, maskCpf, json } = require('../lib/util');
const kp = require('../lib/kitPickup');
const { badge } = require('./layout');

function eventDetail(x) {
  const d = json(x.data, {});
  if (x.kind === 'delivered') return `${kp.METHOD[d.method] || kp.METHOD.staff}${d.third ? ' · retirado por outra pessoa' : ''}${d.donation === 1 ? ' · doação recebida' : d.donation === 0 ? ' · doação não recebida' : ''}`;
  if (x.kind === 'correction') return d.text || '';
  if (x.kind === 'donation') return d.item || '';
  const by = d.role === 'buyer' ? 'por quem fez a inscrição' : d.role === 'participant' ? 'pelo atleta' : '';
  if (x.kind === 'ack_confirmed') return by;
  if (x.kind === 'ack_contested') return [by, d.ticket ? `chamado nº ${d.ticket}` : ''].filter(Boolean).join(' · ');
  if (x.kind === 'ack_reminder') return d.sends ? `${d.sends}º envio` : '';
  return '';
}

function signatureBlock({ sig, integrity, imgUrl, forStaff }) {
  const fileBadge = integrity.file === true ? badge('arquivo confere', 'ok') : integrity.file === false ? badge('ATENÇÃO: arquivo diferente do original', 'danger') : badge('arquivo não encontrado', 'warn');
  return html`<section class="receipt-sig" aria-labelledby="rc-sig"><h2 id="rc-sig">${sig.kind === 'drawn' ? 'Assinatura' : 'Entrega sem assinatura'}</h2>
    ${sig.kind === 'drawn' ? html`<figure class="sig-figure"><img class="sig-img" src="${imgUrl}" alt="Assinatura de ${sig.signer_name}" loading="lazy">
      <figcaption>Assinado por <strong>${sig.signer_name}</strong>${sig.signer_is_third ? ` (outra pessoa, documento ${kp.maskDoc(sig.signer_doc)}), em nome do atleta` : ''}.</figcaption></figure>`
      : html`<p>O atleta não pôde assinar. Motivo registrado pela equipe: <span class="pre-line">${sig.unable_reason}</span></p>`}
    <p><strong>Termo:</strong> ${sig.term_text}</p>
    ${(() => {
      const recordBadge = integrity.record ? badge('registro confere', 'ok') : badge('ATENÇÃO: registro diferente do original', 'danger');
      const hashes = html`<dl class="receipt-hash">
      ${sig.kind === 'drawn' ? html`<div><dt>SHA-256 da imagem da assinatura</dt><dd><code>${sig.file_sha256}</code> ${fileBadge}</dd></div>` : ''}
      <div><dt>Código de verificação do registro (SHA-256)</dt><dd><code>${sig.evidence_sha256}</code> ${recordBadge}</dd></div>
    </dl>`;
      // para o atleta, só os selos; os códigos técnicos ficam guardados num bloco que abre com um toque
      return forStaff ? hashes : html`<p class="receipt-seals">Conferência: ${sig.kind === 'drawn' ? html`${fileBadge} ` : ''}${recordBadge}</p>
      <details class="receipt-tech"><summary>Dados técnicos de verificação</summary>${hashes}</details>`;
    })()}
    <p class="hint">Assinatura eletrônica simples (Lei 14.063/2020). A imagem fica em área privada e não pode ser alterada nem apagada pelas telas; cada visualização fica registrada. Também ficam guardados, como evidência, o IP e o navegador do aparelho da equipe.</p>
  </section>`;
}

/**
 * opts: { e (evento), g (inscrição com modality/category/kit), rc (kitPickup.receiptFor), imgUrl, forStaff, actions (HTML) }
 */
function receiptView({ e, g, rc, imgUrl, forStaff = false, actions = '' }) {
  const { pickup: k, sig, ack, events, items, integrity } = rc;
  const tz = e.timezone;
  const lines = kp.itemLines(items || { kit: g.kit, size: g.kit_size, extras: [] });
  const answerer = ack && ack.status !== 'pending' ? kp.ackAnswerer(ack.answered_name, ack.answered_role) : '';
  const ackText = ack ? html`${badge(...kp.ackLabel(ack.status, ack.answered_role))}${answerer ? ` por ${answerer}` : ''}${ack.answered_at ? ` em ${kp.fullDateTime(ack.answered_at, tz)}` : ''}${forStaff && ack.status === 'pending' ? html` <span class="muted">(${ack.sends} envio(s), o último em ${kp.fullDateTime(ack.last_sent_at, tz)})</span>` : ''}`
    : badge('Não se aplica (evento sem aceite no app)', 'muted');
  return html`<article class="card receipt" aria-labelledby="rc-title">
  <header class="receipt-head"><p class="receipt-brand">Comprovante</p><h1 id="rc-title">Retirada do kit</h1><p>${e.name}</p></header>
  <dl class="receipt-data">
    <div><dt>Participante</dt><dd><strong>${g.name}</strong></dd></div>
    <div><dt>Número de peito</dt><dd>${g.bib || '—'}</dd></div>
    <div><dt>CPF</dt><dd>${maskCpf(g.cpf)}</dd></div>
    <div><dt>Modalidade</dt><dd>${g.modality}${g.category ? ` · ${g.category}` : ''}</dd></div>
    <div><dt>Retirado em</dt><dd>${kp.fullDateTime(k.picked_at, tz)}</dd></div>
    <div><dt>Entregue por</dt><dd>${k.operator_name} (equipe do evento)</dd></div>
    <div><dt>Ponto de retirada</dt><dd>${k.point_name || '—'}</dd></div>
    <div><dt>Como a entrega foi confirmada</dt><dd>${kp.METHOD[k.method] || kp.METHOD.staff}</dd></div>
    <div><dt>Quem retirou</dt><dd>${k.third_party_name ? `${k.third_party_name} (documento ${kp.maskDoc(k.third_party_doc)}), em nome do atleta` : 'O próprio atleta'}</dd></div>
    <div><dt>Confirmação do atleta no app</dt><dd>${ackText}</dd></div>
  </dl>
  <section aria-labelledby="rc-items"><h2 id="rc-items">Itens entregues</h2><ul class="receipt-items">${lines.map((l) => html`<li>${l}</li>`)}</ul>
  ${items ? '' : html`<p class="hint">Entrega registrada antes do comprovante detalhado: itens conforme a inscrição.</p>`}
  ${k.donation_item ? html`<p class="donation-tag"><span aria-hidden="true">🥫</span> Doação: ${k.donation_item} — ${k.donation_received === 1 ? 'recebida' : 'não recebida'}</p>` : ''}</section>
  ${sig ? signatureBlock({ sig, integrity, imgUrl, forStaff }) : ''}
  ${ack?.status === 'contested' ? html`<div class="alert alert-error" role="note"><strong>${ack.answered_role === 'buyer' ? `Problema informado por quem fez a inscrição${ack.answered_name ? ` (${ack.answered_name})` : ''}` : 'Problema informado pelo atleta'}</strong><p class="pre-line">${ack.contest_text}</p>
    ${forStaff ? html`<p><a href="/organizador/eventos/${e.id}/atendente#chamados">Responder no chamado nº ${ack.ticket_id}</a> (a resposta vai para o e-mail da pessoa)</p>` : html`<p>A organização do evento recebeu o seu aviso e responde pelo seu e-mail.</p>`}</div>` : ''}
  ${actions}
  <section aria-labelledby="rc-hist"><h2 id="rc-hist">Histórico</h2>
  <p class="hint">Nada aqui é alterado nem apagado: correções viram novos registros.</p>
  ${events.length ? html`<ol class="receipt-history">${events.map((x) => { const det = eventDetail(x); return html`<li><p class="rh-what"><strong>${kp.EVENT_LABEL[x.kind] || x.kind}</strong></p>
    <p class="rh-meta"><time datetime="${x.created_at}">${kp.fullDateTime(x.created_at, tz)}</time> · ${x.author || '—'}</p>${det ? html`<p class="rh-detail pre-line">${det}</p>` : ''}</li>`; })}</ol>`
    : html`<p class="muted">Sem registros no histórico (entrega anterior ao comprovante detalhado).</p>`}</section>
  <p class="no-print"><button type="button" class="btn btn-ghost" data-print>Imprimir / salvar PDF</button></p>
  </article>`;
}

module.exports = { receiptView };
