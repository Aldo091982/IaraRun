'use strict';
// Botão "Editar" nas tabelas do assistente do evento: link em cada linha, formulário preenchido e regras com o que já foi usado.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const f = require('./fixtures');
const { zonedToUtc } = require('../src/lib/util');
const { db } = h;

let o;
before(async () => { await h.start(); o = await f.organizer(); });
after(h.stop);

const editUrl = (ev, type, item) => `/organizador/eventos/${ev.id}/itens/${type}/${item.id}/editar`;
const formPage = (ev, step, type, item) => o.c.get(`/organizador/eventos/${ev.id}/editar?etapa=${step}&editar=${type}:${item.id}`);

test('etapa 4: cada lote tem "Editar"; o formulário vem preenchido e salva as alterações', async () => {
  const ev = await f.event(o.c, { publish: false });
  const lot = await db.one("SELECT * FROM lots WHERE event_id=? AND name='2º lote'", ev.id);
  const step4 = await o.c.get(`/organizador/eventos/${ev.id}/editar?etapa=4`);
  assert.ok(step4.text.includes(`editar?etapa=4&amp;editar=lot:${lot.id}#editar-lot`), 'link Editar do lote');
  assert.match(step4.text, /aria-label="Editar lote 2º lote"/);
  assert.match(step4.text, />Adicionar</, 'sem ?editar, o formulário é o de adicionar');

  const form = await formPage(ev, 4, 'lot', lot);
  assert.match(form.text, /Editar lote: 2º lote/);
  assert.ok(form.text.includes(`action="${editUrl(ev, 'lot', lot)}"`));
  assert.match(form.text, /id="l-name"[^>]*value="2º lote"/);
  assert.match(form.text, /id="l-price"[^>]*value="70,00"/);
  assert.match(form.text, /Salvar alterações/);
  assert.doesNotMatch(form.text, />Adicionar</);
  assert.doesNotMatch(form.text, /<select id="l-mod"[^>]*disabled/, 'sem inscrições a modalidade pode mudar');
  // ?editar de outro tipo (ou id que não existe) mostra o formulário de adicionar
  assert.match((await o.c.get(`/organizador/eventos/${ev.id}/editar?etapa=4&editar=kit:${lot.id}`)).text, />Adicionar</);

  await o.c.post(editUrl(ev, 'lot', lot), { name: '2º lote — virada', modality_id: '', kind: 'paid', price: '89,90', sort: 3, starts_local: '2030-01-01T08:00', ends_local: '2030-02-01T23:59', quantity: '150' });
  const l2 = await db.one('SELECT * FROM lots WHERE id=?', lot.id);
  assert.equal(l2.name, '2º lote — virada');
  assert.equal(Number(l2.price_cents), 8990);
  assert.equal(Number(l2.quantity), 150);
  assert.equal(Number(l2.sort), 3);
  assert.equal(l2.starts_utc, zonedToUtc('2030-01-01T08:00', ev.timezone));
  assert.equal(l2.ends_utc, zonedToUtc('2030-02-01T23:59', ev.timezone));
  const log = await db.one("SELECT detail FROM audit_log WHERE action='event.item_updated.lot' ORDER BY id DESC LIMIT 1");
  assert.equal(JSON.parse(log.detail).antes.name, '2º lote');
  const again = await formPage(ev, 4, 'lot', lot);
  assert.match(again.text, /id="l-start"[^>]*value="2030-01-01T08:00"/, 'período salvo, no fuso do evento');

  // mesmas regras do cadastro: doação exige o item (preço vira 0); fim depois do início; quantidade válida
  const noItem = await o.c.post(editUrl(ev, 'lot', lot), { name: 'Solidário', kind: 'donation', donation_item: '' });
  assert.match(noItem.text, /informe o item a doar/);
  const badDates = await o.c.post(editUrl(ev, 'lot', lot), { name: 'X', kind: 'free', starts_local: '2030-02-01T08:00', ends_local: '2030-01-01T08:00' });
  assert.match(badDates.text, /fim do lote deve ser depois do início/);
  const badQty = await o.c.post(editUrl(ev, 'lot', lot), { name: 'X', kind: 'free', quantity: '2,5' });
  assert.match(badQty.text, /Quantidade inválida/);
  assert.equal((await db.one('SELECT name FROM lots WHERE id=?', lot.id)).name, '2º lote — virada', 'erro não altera o lote');
  await o.c.post(editUrl(ev, 'lot', lot), { name: 'Solidário', kind: 'donation', price: '30,00', donation_item: '1 kg de arroz', quantity: '' });
  const l3 = await db.one('SELECT * FROM lots WHERE id=?', lot.id);
  assert.equal(l3.kind, 'donation'); assert.equal(Number(l3.price_cents), 0); assert.equal(l3.donation_item, '1 kg de arroz'); assert.equal(l3.quantity, null);

  // outro organizador não edita
  const B = await f.organizer({ label: 'B' });
  await B.c.post(editUrl(ev, 'lot', lot), { name: 'invadido', kind: 'free' });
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

  const form = await formPage(ev, 4, 'lot', lot);
  assert.match(form.text, /<select id="l-mod"[^>]*disabled/);
  assert.match(form.text, /a modalidade não pode ser trocada/);
  assert.match(form.text, /mantém o valor/);
  assert.match(form.text, /id="l-qty"[^>]*min="2"/);

  const mod10 = await db.one("SELECT id FROM modalities WHERE event_id=? AND name='10 km'", ev.id);
  const tryMod = await o.c.post(editUrl(ev, 'lot', lot), { name: '1º lote', modality_id: mod10.id, kind: 'paid', price: '50,00', sort: 1 });
  assert.match(tryMod.text, /modalidade não pode ser trocada/);
  const tryQty = await o.c.post(editUrl(ev, 'lot', lot), { name: '1º lote', kind: 'paid', price: '50,00', sort: 1, quantity: '1' });
  assert.match(tryQty.text, /abaixo das 2 inscrições/);
  assert.equal((await db.one('SELECT modality_id FROM lots WHERE id=?', lot.id)).modality_id, null);

  // sem o campo modalidade (desabilitado no formulário): salva e mantém a modalidade
  await o.c.post(editUrl(ev, 'lot', lot), { name: '1º lote', kind: 'paid', price: '60,00', sort: 1, quantity: '2' });
  const l2 = await db.one('SELECT * FROM lots WHERE id=?', lot.id);
  assert.equal(Number(l2.price_cents), 6000); assert.equal(Number(l2.quantity), 2); assert.equal(l2.modality_id, null);
  const regAfter = await db.one('SELECT * FROM registrations WHERE id=?', regBefore.id);
  assert.equal(Number(regAfter.price_cents), Number(regBefore.price_cents), 'a inscrição feita não muda de valor');
  assert.equal(Number(regAfter.lot_price_cents), Number(regBefore.lot_price_cents));
  const pub = await new h.Client().get(`/e/${ev.slug}`);
  assert.match(pub.text, /R\$\s60,00/, 'a página do evento mostra o preço novo');
});

test('modalidades, categorias, kits, produtos, perguntas, pontos e cupons também têm "Editar"', async () => {
  const ev = await f.event(o.c, { products: [{ name: 'Viseira', price: '20,00', variants: 'Única:5' }] });
  const id = (sql) => db.one(sql, ev.id);
  const mod5 = await id("SELECT * FROM modalities WHERE event_id=? AND name='5 km'");
  const mod10 = await id("SELECT * FROM modalities WHERE event_id=? AND name='10 km'");
  const cat = await id("SELECT * FROM categories WHERE event_id=? AND name='Geral'");
  const kit = await id('SELECT * FROM kits WHERE event_id=?');
  const prod = await id('SELECT * FROM products WHERE event_id=?');
  const variant = await db.one('SELECT * FROM product_variants WHERE product_id=?', prod.id);
  const point = await id('SELECT * FROM pickup_points WHERE event_id=?');
  await o.c.post(`/organizador/eventos/${ev.id}/itens/question`, { label: 'Tem alergia?', purpose: 'Atendimento médico', type: 'text' });
  const q = await id("SELECT * FROM questions WHERE event_id=? AND label='Tem alergia?'");
  await o.c.post(`/organizador/eventos/${ev.id}/itens/coupon`, { code: 'GRUPO10', percent_off: 10, min_group: 1 });
  await o.c.post(`/organizador/eventos/${ev.id}/itens/coupon`, { code: 'AMIGO', amount_off: '5,00', min_group: 1 });
  const cp = await id("SELECT * FROM coupons WHERE event_id=? AND code='GRUPO10'");

  // cada tabela tem o link "Editar" e o formulário do item vem preenchido
  for (const [step, type, item, re] of [[2, 'modality', mod5, /id="m-name"[^>]*value="5 km"/], [3, 'category', cat, /id="c-name"[^>]*value="Geral"/], [5, 'kit', kit, /id="k-name"[^>]*value="Kit Atleta"/],
    [5, 'product', prod, /id="p-var"[^>]*value="Única:5"/], [6, 'question', q, /id="q-l"[^>]*value="Tem alergia\?"/], [7, 'point', point, /id="pt-n"[^>]*value="Balcão 1"/], [8, 'coupon', cp, /id="cp-p"[^>]*value="10"/]]) {
    const list = await o.c.get(`/organizador/eventos/${ev.id}/editar?etapa=${step}`);
    assert.ok(list.text.includes(`editar?etapa=${step}&amp;editar=${type}:${item.id}#editar-${type}`), `link Editar: ${type}`);
    const form = await formPage(ev, step, type, item);
    assert.match(form.text, re, `formulário preenchido: ${type}`);
    assert.ok(form.text.includes(`action="${editUrl(ev, type, item)}"`), `ação do formulário: ${type}`);
    assert.match(form.text, new RegExp(`id="editar-${type}"`));
  }

  // uma inscrição com produto e cupom: o que já foi usado limita a edição
  const a = await f.athlete();
  const r = await f.register(a, ev, {}, { x: { [`v${variant.id}`]: 2 }, coupon: 'GRUPO10' });
  assert.ok(r.code, 'pedido criado');
  await f.pay(a, r.code);

  // modalidade: vagas não ficam abaixo das inscrições; nome, distância e horário mudam
  assert.match((await o.c.post(editUrl(ev, 'modality', mod5), { name: '5 km', capacity: '0' })).text, /Vagas: use um número inteiro/);
  await o.c.post(editUrl(ev, 'modality', mod5), { name: '5 km (curta)', distance_km: '5,2', capacity: '300', start_time: '06:30' });
  const m2 = await db.one('SELECT * FROM modalities WHERE id=?', mod5.id);
  assert.equal(m2.name, '5 km (curta)'); assert.equal(Number(m2.distance_km), 5.2); assert.equal(Number(m2.capacity), 300); assert.equal(m2.start_time, '06:30');

  // categoria com inscrição: modalidade travada; idades conferidas
  const reg = await db.one('SELECT * FROM registrations WHERE order_id=?', r.order.id);
  const usedCat = await db.one('SELECT * FROM categories WHERE id=?', reg.category_id);
  assert.match((await formPage(ev, 3, 'category', usedCat)).text, /<select id="c-mod"[^>]*disabled/);
  assert.match((await o.c.post(editUrl(ev, 'category', usedCat), { name: usedCat.name, modality_id: mod10.id, gender: usedCat.gender })).text, /modalidade não pode ser trocada/);
  assert.match((await o.c.post(editUrl(ev, 'category', cat), { name: 'Geral', gender: 'any', min_age: '40', max_age: '30' })).text, /idade máxima deve ser maior/);
  await o.c.post(editUrl(ev, 'category', usedCat), { name: `${usedCat.name} (renomeada)`, gender: usedCat.gender, min_age: usedCat.min_age ?? '', max_age: usedCat.max_age ?? '' });
  assert.equal((await db.one('SELECT name, modality_id FROM categories WHERE id=?', usedCat.id)).name, `${usedCat.name} (renomeada)`);

  // kit: nome, descrição e adicional; estoque fica na página Estoque do kit
  assert.ok((await formPage(ev, 5, 'kit', kit)).text.includes(`/organizador/eventos/${ev.id}/estoque`));
  await o.c.post(editUrl(ev, 'kit', kit), { name: 'Kit Premium', description: 'Camiseta e medalha', extra_price: '15,00' });
  const k2 = await db.one('SELECT * FROM kits WHERE id=?', kit.id);
  assert.equal(k2.name, 'Kit Premium'); assert.equal(Number(k2.extra_price_cents), 1500);
  assert.equal(Number((await db.one('SELECT price_cents FROM registrations WHERE id=?', reg.id)).price_cents), Number(reg.price_cents), 'inscrição feita não muda');

  // produto: estoque não fica abaixo do vendido; variação vendida não sai; variação nova entra
  assert.match((await o.c.post(editUrl(ev, 'product', prod), { name: 'Viseira', price: '25,00', variants: 'Única:1' })).text, /não pode ficar abaixo do já reservado ou vendido \(2\)/);
  assert.match((await o.c.post(editUrl(ev, 'product', prod), { name: 'Viseira', price: '25,00', variants: 'Infantil:3' })).text, /&quot;Única&quot; já foi vendida/);
  await o.c.post(editUrl(ev, 'product', prod), { name: 'Viseira Dry', price: '25,00', variants: 'Única:8, Infantil:3' });
  assert.equal((await db.one('SELECT name, price_cents FROM products WHERE id=?', prod.id)).name, 'Viseira Dry');
  assert.deepEqual((await db.all('SELECT label, stock FROM product_variants WHERE product_id=? ORDER BY id', prod.id)).map((x) => `${x.label}:${x.stock}`), ['Única:8', 'Infantil:3']);
  await o.c.post(editUrl(ev, 'product', prod), { name: 'Viseira Dry', price: '25,00', variants: 'Única:8' }); // sem venda: sai
  assert.equal((await db.all('SELECT 1 FROM product_variants WHERE product_id=?', prod.id)).length, 1);
  assert.equal(Number((await db.one('SELECT unit_price_cents FROM order_items WHERE order_id=?', r.order.id)).unit_price_cents), 2000, 'pedido mantém o preço pago');

  // pergunta: mudar o texto gera nova versão; só "obrigatória" não
  await o.c.post(editUrl(ev, 'question', q), { label: 'Tem alguma alergia?', purpose: 'Atendimento médico', type: 'text' });
  assert.equal(Number((await db.one('SELECT version FROM questions WHERE id=?', q.id)).version), 2);
  await o.c.post(editUrl(ev, 'question', q), { label: 'Tem alguma alergia?', purpose: 'Atendimento médico', type: 'text', required: 1 });
  const q2 = await db.one('SELECT * FROM questions WHERE id=?', q.id);
  assert.equal(Number(q2.version), 2); assert.equal(Number(q2.required), 1);
  assert.match((await o.c.post(editUrl(ev, 'question', q), { label: 'Tamanho', purpose: 'x', type: 'select', options: 'P' })).text, /ao menos duas opções/);

  // ponto de retirada
  await o.c.post(editUrl(ev, 'point', point), { name: 'Loja Centro — Balcão 1' });
  assert.equal((await db.one('SELECT name FROM pickup_points WHERE id=?', point.id)).name, 'Loja Centro — Balcão 1');

  // cupom: código sem repetir; % ou valor; limite não fica abaixo dos usos
  assert.match((await o.c.post(editUrl(ev, 'coupon', cp), { code: 'amigo', percent_off: 10 })).text, /Já existe o cupom AMIGO/);
  assert.match((await o.c.post(editUrl(ev, 'coupon', cp), { code: 'GRUPO10', percent_off: 10, amount_off: '5,00' })).text, /não os dois/);
  assert.match((await formPage(ev, 8, 'coupon', cp)).text, /já foi usado em 1 pedido/);
  await o.c.post(editUrl(ev, 'coupon', cp), { code: 'grupo15', percent_off: 15, min_group: 2, max_uses: 50 });
  const c2 = await db.one('SELECT * FROM coupons WHERE id=?', cp.id);
  assert.equal(c2.code, 'GRUPO15'); assert.equal(Number(c2.percent_off), 15); assert.equal(Number(c2.min_group), 2); assert.equal(Number(c2.max_uses), 50);
  assert.ok(Number((await db.one('SELECT discount_cents FROM orders WHERE id=?', r.order.id)).discount_cents) > 0, 'pedido mantém o desconto aplicado');

  // auditoria registra antes e depois
  const n = (await db.one("SELECT COUNT(*) n FROM audit_log WHERE action LIKE 'event.item_updated.%'")).n;
  assert.ok(Number(n) >= 8);
});
