'use strict';
// Campo de formulário de integração (texto, seleção, segredo e arquivo). Segredos e arquivos nunca
// voltam para a tela: só aparece se estão configurados. Usado na administração e nas contas
// próprias do organizador (Pix no banco).
const { html, raw, esc } = require('../lib/util');
const { badge } = require('./layout');

function integrationField(f, { prefix = 'f' } = {}) {
  const id = `${prefix}-${f.name}`;
  if (f.type === 'file') {
    const state = f.unreadable ? badge('Salvo, mas ilegível: envie de novo', 'danger') : f.isSet ? badge(f.fromEnv ? 'Configurado no servidor (.env)' : 'Enviado (criptografado)', 'ok') : badge('Não enviado', 'muted');
    return html`<div class="field"><label for="${id}">${f.label} ${state}</label><input type="file" id="${id}" name="${f.name}" accept="${f.accept || ''}">
      <small class="hint">${f.isSet ? 'Envie outro arquivo só para substituir o atual. ' : ''}Guardado criptografado no banco de dados; nunca fica em pasta pública nem volta para a tela.</small>
      ${f.savedSet ? html`<label class="inline-check"><input type="checkbox" name="${f.name}__remover" value="1"> Remover o arquivo salvo</label>` : ''}</div>`;
  }
  const hint = f.hint ? html`<small class="hint">${f.hint}</small>` : '';
  const envNote = f.fromEnv ? html`<small class="hint">Usando o valor padrão do servidor. Preencha aqui para substituir.</small>` : '';
  if (f.type === 'secret') {
    const state = f.unreadable ? badge('Salvo, mas ilegível: informe de novo', 'danger') : f.isSet ? badge(f.fromEnv ? 'Configurado no servidor (.env)' : 'Configurado', 'ok') : badge('Não configurado', 'muted');
    return html`<div class="field"><label for="${id}">${f.label} ${state}</label>
      <input type="password" id="${id}" name="${f.name}" autocomplete="new-password" placeholder="${f.isSet ? 'Deixe em branco para manter o atual' : ''}">${hint}
      ${f.savedSet ? html`<label class="inline-check"><input type="checkbox" name="${f.name}__remover" value="1"> Remover o valor salvo</label>` : ''}</div>`;
  }
  if (f.type === 'checkboxes') {
    const cur = Array.isArray(f.value) && f.value.length ? f.value : f.effective || [];
    return html`<fieldset class="check-group"><legend>${f.label}</legend>${f.options.map(([v, l]) => html`<label class="inline-check"><input type="checkbox" name="${f.name}" value="${v}" ${cur.includes(v) ? 'checked' : ''}> ${l}</label>`)}${hint}</fieldset>`;
  }
  if (f.type === 'select') {
    const cur = f.value !== '' ? f.value : (f.effective ?? '');
    return html`<div class="field"><label for="${id}">${f.label}</label><select id="${id}" name="${f.name}">${f.options.map(([v, l]) => html`<option value="${v}" ${String(cur) === v ? 'selected' : ''}>${l}</option>`)}</select>${hint}${envNote}</div>`;
  }
  return html`<div class="field"><label for="${id}">${f.label}</label><input type="${f.type === 'number' ? 'number' : 'text'}" id="${id}" name="${f.name}" value="${f.value ?? ''}" placeholder="${f.fromEnv ? String(f.effective ?? '') : f.placeholder || ''}" autocomplete="off"${f.list ? raw(` list="${esc(f.list)}"`) : ''}>${hint}${envNote}</div>`;
}

/** Endereço para copiar (campo só leitura + botão Copiar): cabe no celular e é copiado sem erro de digitação. */
function copyField(id, label, value) {
  return html`<div class="field"><label for="${id}">${label}</label><div class="test-row"><input id="${id}" readonly value="${value}"><button type="button" class="btn btn-ghost" data-copy="${value}" data-copied="Endereço copiado!">Copiar</button></div></div>`;
}

module.exports = { integrationField, copyField };
