'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

before(h.start);
after(h.stop);

test('página /instalar tem passo a passo de Android e iPhone e QR Code', async () => {
  const r = await new h.Client().get('/instalar');
  assert.equal(r.status, 200);
  assert.match(r.text, /Android/);
  assert.match(r.text, /iPhone/);
  assert.match(r.text, /Adicionar à Tela de Início/);
  assert.match(r.text, /Instalar aplicativo/);
  assert.match(r.text, /<svg[^>]*>[\s\S]*<path/); // QR Code
});

test('todas as páginas têm o link para instalar e a folha de instruções', async () => {
  const r = await new h.Client().get('/');
  assert.match(r.text, /href="\/instalar"/);
  assert.match(r.text, /data-install-sheet/);
  assert.match(r.text, /data-install-banner/);
});
