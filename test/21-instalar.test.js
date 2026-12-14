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

test('favicon: símbolo da Iara sem fundo, com versão para abas claras e escuras', async () => {
  const base = await h.start();
  const home = await new h.Client().get('/');
  assert.match(home.text, /<link rel="icon" href="\/static\/img\/favicon\.ico\?v=4" sizes="32x32">/);
  assert.match(home.text, /<link rel="icon" type="image\/svg\+xml" href="\/static\/img\/icon\.svg\?v=4">/);
  assert.doesNotMatch(home.text, /favicon-32\.png\?v=2|icon\.svg\?v=[23]/);
  const off = await new h.Client().get('/offline');
  assert.match(off.text, /<link rel="icon" type="image\/svg\+xml" href="\/static\/img\/icon\.svg\?v=4">/);

  const ico = await fetch(base + '/favicon.ico', { redirect: 'manual' });
  assert.equal(ico.status, 200);
  assert.match(ico.headers.get('content-type'), /^image\/x-icon/);
  const bytes = new Uint8Array(await ico.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 4)], [0, 0, 1, 0]); // cabeçalho ICO
  const count = bytes[4] | (bytes[5] << 8);
  const sizes = Array.from({ length: count }, (_, i) => bytes[6 + i * 16] || 256).sort((a, b) => a - b);
  assert.deepEqual(sizes, [16, 32, 48]);

  const svg = await (await fetch(base + '/static/img/icon.svg')).text();
  assert.match(svg, /prefers-color-scheme:\s*dark/);
  assert.equal((svg.match(/<image /g) || []).length, 2);
});

test('rodapé convida para patrocínio pelo WhatsApp, com a mensagem já escrita', async () => {
  const r = await new h.Client().get('/eventos');
  assert.match(r.text, /<section class="patrocinio" aria-labelledby="patrocinio-titulo">/, 'convite de patrocínio no rodapé');
  assert.match(r.text, /id="patrocinio-titulo">Quer ver sua marca na largada\?<\/h2>/);
  const m = r.text.match(/<a class="patrocinio-btn" href="([^"]+)" target="_blank" rel="noopener">/);
  assert.ok(m, 'um único link: o botão do WhatsApp');
  assert.equal((r.text.match(/class="patrocinio-btn"/g) || []).length, 1);
  assert.match(r.text, /Chamar no WhatsApp<\/a><p class="patrocinio-nota">Abre o WhatsApp com a mensagem pronta\.<\/p>/);
  const url = new URL(m[1].replaceAll('&amp;', '&'));
  assert.equal(url.origin + url.pathname, 'https://wa.me/559186405964');
  assert.match(url.searchParams.get('text'), /quero ser patrocinador/);
});
