'use strict';
// Página da cobrança de teste de R$ 0,01 do Pix no banco (administração e organizador).
// Enquanto vale: QR Code, copia e cola e prazo. Vencida ou cancelada: o QR some (o banco recusaria)
// e aparece o botão para gerar outra.
const { html, fmtDateTime } = require('../lib/util');
const { csrf, badge } = require('./layout');

const CH_STATUS = { active: ['Aguardando pagamento', 'warn'], paid: ['Paga', 'ok'], expired: ['Expirada', 'muted'], removed: ['Cancelada', 'muted'] };
const isOver = (ch) => ch.status === 'expired' || ch.status === 'removed' || (ch.status === 'active' && new Date(ch.expires_at) <= new Date());

/** done: o banco já confirmou ESTA cobrança (a integração passou a funcionar). */
async function testChargeBox(req, ch, { done, doneText, verifyAction, newAction, backHref, backLabel }) {
  const over = !done && isOver(ch);
  const [label, tone] = over && ch.status === 'active' ? CH_STATUS.expired : CH_STATUS[ch.status] || [ch.status, 'muted'];
  const qr = over ? null : await require('qrcode').toDataURL(ch.copia_cola, { margin: 1, width: 280 });
  return html`<section class="card narrow pix-box"><h2>Cobrança de teste — R$ 0,01</h2>
    <p>Situação: ${badge(label, tone)} · ${over ? 'venceu em' : 'válida até'} <strong>${fmtDateTime(ch.expires_at)}</strong></p>
    ${done ? html`<div class="alert alert-success">${doneText}</div>` : over
      ? html`<div class="alert alert-warn">Esta cobrança de teste não vale mais: o banco recusaria o pagamento. Gere outra para concluir o teste.</div>
        <form method="post" action="${newAction}">${csrf(req)}<button class="btn">Gerar nova cobrança de teste</button></form>`
      : html`<p>Pague pelo app de qualquer banco. A confirmação é lida no próprio banco (webhook ou consulta); o valor é devolvido automaticamente quando possível.</p>`}
    ${qr ? html`<img class="pix-qr" src="${qr}" alt="QR Code Pix da cobrança de teste" width="280" height="280">
    <label for="pix-cc">Pix copia e cola</label><div class="test-row"><input id="pix-cc" readonly value="${ch.copia_cola}"><button type="button" class="btn btn-ghost" data-copy="${ch.copia_cola}" data-copied="Código copiado!">Copiar</button></div>` : ''}
    <p class="muted">Identificador da cobrança (txid): ${ch.txid}</p>
    ${done ? '' : html`<form method="post" action="${verifyAction}">${csrf(req)}<button class="btn ${over ? 'btn-ghost' : ''}">Verificar pagamento no banco</button></form>`}
    <p><a href="${backHref}">← ${backLabel}</a></p></section>`;
}

module.exports = { testChargeBox, CH_STATUS };
