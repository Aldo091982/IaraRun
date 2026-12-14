'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let base;
before(async () => { base = await h.start(); });
after(h.stop);

test('rodapé de todas as páginas: trilha oficial, direitos autorais e, abaixo, o portfólio em PDF', async () => {
  for (const path of ['/', '/eventos', '/entrar', '/legal/terms']) {
    const r = await new h.Client().get(path);
    assert.equal(r.status, 200, path);
    const foot = r.text.slice(r.text.indexOf('<footer'));
    assert.match(foot, /data-trilha /, path);
    assert.match(foot, /“Chegando na Amazônia” — Renato Rosas/);
    assert.match(foot, /<audio class="trilha-audio" data-trilha-audio src="\/static\/audio\/chegando-na-amazonia-renato-rosas\.mp3" preload="none" controls loop>/);
    const rights = foot.indexOf('Todos os direitos autorais reservados ao autor');
    const pdf = foot.indexOf('href="/static/docs/portfolio-renato-rosas.pdf"');
    assert.ok(rights > 0 && pdf > rights, 'o link do portfólio fica abaixo dos direitos autorais');
    assert.match(foot, /abrir o portfólio do Renato Rosas<\/a> <span>\(PDF, 7 MB\)<\/span>/);
  }
});

test('música é servida por partes (o tocador pula para qualquer ponto) e o PDF abre no navegador', async () => {
  const a = await fetch(`${base}/static/audio/chegando-na-amazonia-renato-rosas.mp3`, { headers: { range: 'bytes=0-99' } });
  assert.equal(a.status, 206);
  assert.equal(a.headers.get('content-type'), 'audio/mpeg');
  assert.equal(a.headers.get('accept-ranges'), 'bytes');
  const head = Buffer.from(await a.arrayBuffer());
  assert.equal(head.length, 100);
  assert.equal(head.subarray(0, 3).toString(), 'ID3');
  const p = await fetch(`${base}/static/docs/portfolio-renato-rosas.pdf`);
  assert.equal(p.status, 200);
  assert.equal(p.headers.get('content-type'), 'application/pdf');
  assert.equal(Buffer.from(await p.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
  // o app instalado não guarda música nem PDF no cache (grandes e pedidos por partes)
  const sw = await (await fetch(`${base}/sw.js`)).text();
  assert.match(sw, /\\\/static\\\/\(audio\|docs\)\\\//);
});
