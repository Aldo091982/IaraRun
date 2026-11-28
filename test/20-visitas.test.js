'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const { db } = h;
const analytics = require('../src/lib/analytics');

before(h.start);
after(h.stop);

test('código do visitante é anônimo, estável no dia e muda de um dia para o outro', () => {
  const a = analytics.visitorCode('200.1.2.3', 'Mozilla/5.0', '2026-11-28');
  assert.equal(a, analytics.visitorCode('200.1.2.3', 'Mozilla/5.0', '2026-11-28'));
  assert.notEqual(a, analytics.visitorCode('200.1.2.3', 'Mozilla/5.0', '2026-11-29'));
  assert.ok(!a.includes('200.1.2.3') && a.length <= 22);
  assert.ok(analytics.BOT.test('facebookexternalhit/1.1') && analytics.BOT.test('Googlebot/2.1') && !analytics.BOT.test('Mozilla/5.0 (iPhone)'));
});

test('administração vê visitantes e visualizações; quem não é admin não vê', async () => {
  await analytics.ensureTable();
  const v1 = analytics.visitorCode('1.1.1.1', 'ua', 'x'); const v2 = analytics.visitorCode('2.2.2.2', 'ua', 'x');
  for (const [path, v] of [['/', v1], ['/eventos', v1], ['/', v2]]) await db.run("INSERT INTO page_views(day,path,area,visitor,device) VALUES(CURRENT_DATE,?,?,?,'celular')", path, path === '/' ? 'inicio' : 'eventos', v);
  const s = await analytics.summary(1);
  assert.equal(s.today.views, 3);
  assert.equal(s.today.visitors, 2);

  const anon = new h.Client();
  const r0 = await anon.get('/admin/visitas');
  assert.doesNotMatch(r0.text, /Visitantes hoje/); // vai para a tela de entrar

  const c = new h.Client(); await h.login(c, await h.makeAdmin('visitas@teste.local')); await c.post('/contexto', { context: 'admin' });
  const r = await c.get('/admin/visitas?dias=7');
  assert.equal(r.status, 200);
  assert.match(r.text, /Visitantes hoje/);
  assert.match(r.text, /anônima e sem cookies/);
});
