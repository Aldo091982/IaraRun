'use strict';
// Editar lote no assistente do evento (etapa 4): link "Editar", formulário preenchido e regras com inscrições já feitas.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const f = require('./fixtures');
const { zonedToUtc } = require('../src/lib/util');
const { db } = h;

let o;
before(async () => { await h.start(); o = await f.organizer(); });
after(h.stop);

const editUrl = (ev, lot) => `/organizador/eventos/${ev.id}/itens/lot/${lot.id}/editar`;

test('etapa 4: cada lote tem "Editar"; o formulário vem preenchido e salva as alterações', async () => {
  const ev = await f.event(o.c, { publish: false });
  const lot = await db.one("SELECT * FROM lots WHERE event_id=? AND name='2º lote'", ev.id);
  const step4 = await o.c.get(`/organizador/eventos/${ev.id}/editar?etapa=4`);
  assert.ok(step4.text.includes(`editar?etapa=4&amp;editar=${lot.id}#editar-lote`), 'link Editar do lote');
  assert.match(step4.text, /aria-label="Editar lote 2º lote"/);
  assert.match(step4.text, />Adicionar</, 'sem ?editar, o formulário é o de adicionar');

  const form = await o.c.get(`/organizador/eventos/${ev.id}/editar?etapa=4&editar=${lot.id}`);
  assert.match(form.text, /Editar lote: 2º lote/);
  assert.ok(form.text.includes(`action="${editUrl(ev, lot)}"`));
  assert.match(form.text, /id="l-name"[^>]*value="2º lote"/);
  assert.match(form.text, /id="l-price"[^>]*value="70,00"/);
  assert.match(form.text, /Salvar alterações/);
  assert.doesNotMatch(form.text, />Adicionar</);
  assert.doesNotMatch(form.text, /<select id="l-mod"[^>]*disabled/, 'sem inscrições a modalidade pode mudar');

  await o.c.post(editUrl(ev, lot), { name: '2º lote — virada', modality_id: '', kind: 'paid', price: '89,90', sort: 3, starts_local: '2030-01-01T08:00', ends_local: '2030-02-01T23:59', quantity: '150' });
  const l2 = await db.one('SELECT * FROM lots WHERE id=?', lot.id);
  assert.equal(l2.name, '2º lote — virada');
  assert.equal(Number(l2.price_cents), 8990);
  assert.equal(Number(l2.quantity), 150);
  assert.equal(Number(l2.sort), 3);
  assert.equal(l2.starts_utc, zonedToUtc('2030-01-01T08:00', ev.timezone));
  assert.equal(l2.ends_utc, zonedToUtc('2030-02-01T23:59', ev.timezone));
  const log = await db.one("SELECT detail FROM audit_log WHERE action='event.item_updated.lot' ORDER BY id DESC LIMIT 1");
  assert.equal(JSON.parse(log.detail).antes.name, '2º lote');
  // o formulário de edição mostra o período salvo, no fuso do evento
  const again = await o.c.get(`/organizador/eventos/${ev.id}/editar?etapa=4&editar=${lot.id}`);
  assert.match(again.text, /id="l-start"[^>]*value="2030-01-01T08:00"/);

  // mesmas regras do cadastro: doação exige o item (preço vira 0); fim depois do início; quantidade válida
  const noItem = await o.c.post(editUrl(ev, lot), { name: 'Solidário', kind: 'donation', donation_item: '' });
  assert.match(noItem.text, /informe o item a doar/);
  const badDates = await o.c.post(editUrl(ev, lot), { name: 'X', kind: 'free', starts_local: '2030-02-01T08:00', ends_local: '2030-01-01T08:00' });
  assert.match(badDates.text, /fim do lote deve ser depois do início/);
  const badQty = await o.c.post(editUrl(ev, lot), { name: 'X', kind: 'free', quantity: '2,5' });
  assert.match(badQty.text, /Quantidade inválida/);
  assert.equal((await db.one('SELECT name FROM lots WHERE id=?', lot.id)).name, '2º lote — virada', 'erro não altera o lote');
  await o.c.post(editUrl(ev, lot), { name: 'Solidário', kind: 'donation', price: '30,00', donation_item: '1 kg de arroz', quantity: '' });
  const l3 = await db.one('SELECT * FROM lots WHERE id=?', lot.id);
  assert.equal(l3.kind, 'donation'); assert.equal(Number(l3.price_cents), 0); assert.equal(l3.donation_item, '1 kg de arroz'); assert.equal(l3.quantity, null);

  // outro organizador não edita
  const B = await f.organizer({ label: 'B' });
  await B.c.post(editUrl(ev, lot), { name: 'invadido', kind: 'free' });
  assert.equal((await db.one('SELECT name FROM lots WHERE id=?', lot.id)).name, 'Solidário');
});

test('lote com inscrições: quem se inscreveu mantém o valor; modalidade travada; quantidade não fica abaixo das inscrições', async () => {
  const ev = await f.event(o.c); // publicado, 1º lote a R$ 50,00
  const lot = await db.one("SELECT * FROM lots WHERE event_id=? AND name='1º lote'", ev.id);
  const a1 = await f.athlete(); const a2 = await f.athlete();
  const r1 = await f.register(a1, ev); await f.pay(a1, r1.code);
  await f.register(a2, ev); // reserva aguardando pagamento também conta
  const regBefore = await db.one('SELECT * FROM registrations WHERE lot_id=? ORDER BY id LIMIT 1', lot.id);
  assert.ok(regBefore, 'inscrição no 1º lote');

  const form = await o.c.get(`/organizador/eventos/${ev.id}/editar?etapa=4&editar=${lot.id}`);
  assert.match(form.text, /<select id="l-mod"[^>]*disabled/);
  assert.match(form.text, /a modalidade não pode ser trocada/);
  assert.match(form.text, /mantém o valor/);
  assert.match(form.text, /id="l-qty"[^>]*min="2"/);

  const mod10 = await db.one("SELECT id FROM modalities WHERE event_id=? AND name='10 km'", ev.id);
  const tryMod = await o.c.post(editUrl(ev, lot), { name: '1º lote', modality_id: mod10.id, kind: 'paid', price: '50,00', sort: 1 });
  assert.match(tryMod.text, /modalidade não pode ser trocada/);
  const tryQty = await o.c.post(editUrl(ev, lot), { name: '1º lote', kind: 'paid', price: '50,00', sort: 1, quantity: '1' });
  assert.match(tryQty.text, /abaixo das 2 inscrições/);
  assert.equal((await db.one('SELECT modality_id, quantity FROM lots WHERE id=?', lot.id)).modality_id, null);

  // sem o campo modalidade (desabilitado no formulário): salva e mantém a modalidade
  await o.c.post(editUrl(ev, lot), { name: '1º lote', kind: 'paid', price: '60,00', sort: 1, quantity: '2' });
  const l2 = await db.one('SELECT * FROM lots WHERE id=?', lot.id);
  assert.equal(Number(l2.price_cents), 6000); assert.equal(Number(l2.quantity), 2); assert.equal(l2.modality_id, null);
  const regAfter = await db.one('SELECT * FROM registrations WHERE id=?', regBefore.id);
  assert.equal(Number(regAfter.price_cents), Number(regBefore.price_cents), 'a inscrição feita não muda de valor');
  assert.equal(Number(regAfter.lot_price_cents), Number(regBefore.lot_price_cents));
  const pub = await new h.Client().get(`/e/${ev.slug}`);
  assert.match(pub.text, /R\$\s60,00/, 'a página do evento mostra o preço novo');
});
