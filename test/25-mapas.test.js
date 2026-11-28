'use strict';
/**
 * Mapas do local e do percurso: geocodificação no servidor (Nominatim com fetch falso: User-Agent, 1 pedido por
 * segundo, cache), coordenadas de links do Google Maps, GPX (limpeza de horário/frequência cardíaca, tamanho, XML
 * inválido, entidade externa, distância), página pública sem nada de terceiros antes do clique e com "Como chegar",
 * textos da Política de Privacidade, migração de page_views que pode rodar de novo e fumaça do public/js/mapa.js.
 * Tudo sem internet.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const h = require('./helpers');
const f = require('./fixtures');
const maps = require('../src/lib/maps');
const { db } = h;

let base, o, ev;
before(async () => {
  base = await h.start();
  o = await f.organizer();
  ev = await f.event(o.c, { price: '0' });
});
after(async () => { maps.setFetch(null); await h.stop(); });

const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const PLACE = [{ lat: '-1.4558', lon: '-48.4902', display_name: 'Avenida Presidente Vargas, Campina, Belém, Pará, Brasil' }];

/** GPX como sai de um relógio: horário, frequência cardíaca, cadência, nome do aparelho e do atleta. */
function watchGpx(points) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Garmin Forerunner 265 de João da Silva" xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">
<metadata><name>Corrida matinal do João</name><author><name>João da Silva</name><email id="joao" domain="exemplo.com"/></author><time>2026-11-01T06:00:00Z</time></metadata>
<trk><name>Treino do João</name><trkseg>
${points.map(([lat, lon, ele], i) => `<trkpt lat="${lat}" lon="${lon}">${ele != null ? `<ele>${ele}</ele>` : ''}<time>2026-11-01T06:${String(i % 60).padStart(2, '0')}:00Z</time><extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>${150 + (i % 9)}</gpxtpx:hr><gpxtpx:cad>88</gpxtpx:cad></gpxtpx:TrackPointExtension></extensions></trkpt>`).join('\n')}
</trkseg></trk></gpx>`;
}
// Linha reta para o sul: 0,09° de latitude = 10.007,5 m (raio médio da Terra 6.371.008,8 m)
const STRAIGHT = Array.from({ length: 91 }, (_, i) => [Number((-1 - i * 0.001).toFixed(3)), -48.5, 10 + (i % 30)]);

// ---------- coordenadas coladas ----------
test('coordenadas de links do Google Maps e de pares digitados (faixas validadas)', () => {
  const c = maps.coordsFromText;
  // o ponto marcado (!3d…!4d…) tem prioridade sobre o centro da tela (@…)
  assert.deepEqual(c('https://www.google.com/maps/place/Pra%C3%A7a+da+Rep%C3%BAblica/@-1.4535,-48.4927,17z/data=!3m1!4b1!4m6!3m5!1s0x0:0x0!8m2!3d-1.4534221!4d-48.4901234!16s'), { lat: -1.453422, lng: -48.490123 });
  assert.deepEqual(c('https://www.google.com/maps/@-23.5505199,-46.6333094,15z'), { lat: -23.55052, lng: -46.633309 });
  assert.deepEqual(c('https://maps.google.com/?q=-1.4558,-48.4902'), { lat: -1.4558, lng: -48.4902 });
  assert.deepEqual(c('https://www.google.com/maps/search/?api=1&query=-3.7319%2C-38.5267'), { lat: -3.7319, lng: -38.5267 });
  assert.deepEqual(c('https://maps.google.com/maps?ll=-22.9068,-43.1729&z=14'), { lat: -22.9068, lng: -43.1729 });
  assert.deepEqual(c('-1.4558, -48.4902'), { lat: -1.4558, lng: -48.4902 });
  assert.deepEqual(c('-1,4558; -48,4902'), { lat: -1.4558, lng: -48.4902 });
  for (const bad of ['https://maps.app.goo.gl/AbCdEf', 'Praça da República', '0,0', '91, 10', '-10, 181', 'https://www.google.com/maps/place/Bel%C3%A9m']) assert.equal(c(bad), null, bad);
  assert.equal(maps.isShortMapLink('https://maps.app.goo.gl/AbCdEf'), true);
  // formulário: link tem prioridade; campos ausentes não mudam; vazios limpam; um só campo ou fora da faixa é erro
  assert.deepEqual(maps.coordsFromForm({ map_link: 'https://maps.google.com/?q=-1.5,-48.5', venue_lat: '10', venue_lng: '10' }), { lat: -1.5, lng: -48.5 });
  assert.equal(maps.coordsFromForm({}), undefined);
  assert.equal(maps.coordsFromForm({ venue_lat: '', venue_lng: '' }), null);
  assert.deepEqual(maps.coordsFromForm({ venue_lat: '-1,4558', venue_lng: '-48,4902' }), { lat: -1.4558, lng: -48.4902 });
  assert.throws(() => maps.coordsFromForm({ venue_lat: '-1.4', venue_lng: '' }), /latitude e a longitude/);
  assert.throws(() => maps.coordsFromForm({ venue_lat: '-91', venue_lng: '-48' }), /Coordenadas inválidas/);
  assert.throws(() => maps.coordsFromForm({ venue_lat: '-1', venue_lng: '-200' }), /Coordenadas inválidas/);
  assert.throws(() => maps.coordsFromForm({ map_link: 'https://maps.app.goo.gl/AbCdEf' }), /Links curtos/);
  assert.throws(() => maps.coordsFromForm({ map_link: 'Praça da República' }), /Não encontramos coordenadas/);
  // links de percurso: só https e sem usuário/senha; o geral aceita http mas nunca javascript:
  assert.equal(maps.parseRouteUrl(''), null);
  assert.equal(maps.parseRouteUrl('https://www.strava.com/routes/123'), 'https://www.strava.com/routes/123');
  assert.throws(() => maps.parseRouteUrl('http://www.strava.com/routes/123'), /https/);
  assert.throws(() => maps.parseRouteUrl('javascript:alert(1)'), /https/);
  assert.throws(() => maps.parseRouteUrl('https://user:senha@komoot.com/tour/1'), /inválido/);
  assert.throws(() => maps.parseWebUrl('javascript:alert(1)'), /https/);
  assert.equal(maps.routeLinkLabel('https://www.komoot.com/tour/1'), 'Abrir no Komoot');
  assert.equal(maps.routeLinkLabel('https://pt.wikiloc.com/trilhas/1'), 'Abrir no Wikiloc');
  assert.equal(maps.routeLinkLabel('https://www.google.com/maps/d/viewer?mid=1'), 'Abrir no Google Maps');
  assert.equal(maps.routeLinkLabel('https://connect.garmin.com/modern/course/1'), 'Abrir no Garmin Connect');
  assert.equal(maps.routeLinkLabel('https://percursos.exemplo.com.br/5k'), 'Abrir percurso em percursos.exemplo.com.br');
});

// ---------- geocodificação ----------
test('geocodificação no servidor: só o endereço, User-Agent do site, cache e no máximo 1 pedido por segundo', async () => {
  const calls = [];
  maps.setFetch(async (url, opts) => { calls.push({ url, opts, at: Date.now() }); return json(200, PLACE); });
  const addr = { address: 'Av. Presidente Vargas, 100', city: 'Belém', state: 'PA', name: 'Corrida', support_email: 'x@y.z', cpf: '12345678909' };
  const a = await maps.geocode(addr);
  assert.deepEqual([a.ok, a.lat, a.lng], [true, -1.4558, -48.4902]);
  assert.match(a.label, /Belém/);
  assert.equal(calls.length, 1);
  const u = new URL(calls[0].url);
  assert.equal(`${u.origin}${u.pathname}`, 'https://nominatim.openstreetmap.org/search');
  assert.deepEqual([u.searchParams.get('format'), u.searchParams.get('limit'), u.searchParams.get('countrycodes')], ['jsonv2', '1', 'br']);
  assert.equal(u.searchParams.get('q'), 'Av. Presidente Vargas, 100, Belém, PA'); // só endereço, cidade e UF
  assert.deepEqual([...u.searchParams.keys()].sort(), ['countrycodes', 'format', 'limit', 'q']);
  assert.doesNotMatch(calls[0].url, /Corrida|x@y|12345678909/);
  assert.match(calls[0].opts.headers['User-Agent'], /^[^/\s]+\/1\.0 \(\+https?:\/\/\S+\)$/);
  assert.equal(calls[0].opts.redirect, 'manual');

  // cache: o mesmo endereço não consulta de novo
  const again = await maps.geocode({ address: ' Av. Presidente  Vargas, 100', city: 'Belém', state: 'PA' });
  assert.equal(again.ok, true); assert.equal(again.cached, true); assert.equal(calls.length, 1);

  // três endereços diferentes ao mesmo tempo: saem em fila, com pelo menos 1 segundo entre eles
  calls.length = 0;
  maps.setFetch(async (url) => { calls.push({ url, at: Date.now() }); return json(200, PLACE); });
  const t0 = Date.now();
  const r3 = await Promise.all(['Rua A, 1', 'Rua B, 2', 'Rua C, 3'].map((x) => maps.geocode({ address: x, city: 'Belém', state: 'PA' })));
  assert.ok(r3.every((x) => x.ok));
  assert.equal(calls.length, 3);
  const at = calls.map((x) => x.at).sort((p, q) => p - q);
  assert.ok(at[1] - at[0] >= 990 && at[2] - at[1] >= 990, `intervalos ${at[1] - at[0]} e ${at[2] - at[1]} ms`);
  assert.ok(Date.now() - t0 >= 1980);

  // não encontrado, servidor fora, erro de rede, coordenada fora da faixa, endereço incompleto, sem fetch nos testes
  maps.setFetch(async () => json(200, []));
  assert.equal((await maps.geocode({ address: 'Rua Inexistente, 0', city: 'Nenhures', state: 'PA' })).error, 'not_found');
  maps.setFetch(async () => json(503, {}));
  assert.equal((await maps.geocode({ address: 'Rua D, 4', city: 'Belém', state: 'PA' })).error, 'unavailable');
  maps.setFetch(async () => { throw new Error('sem rede'); });
  assert.equal((await maps.geocode({ address: 'Rua E, 5', city: 'Belém', state: 'PA' })).error, 'unavailable');
  maps.setFetch(async () => json(200, [{ lat: '95', lon: '10' }]));
  assert.equal((await maps.geocode({ address: 'Rua F, 6', city: 'Belém', state: 'PA' })).error, 'not_found');
  let called = false; maps.setFetch(async () => { called = true; return json(200, PLACE); });
  assert.equal((await maps.geocode({ address: '', city: 'Belém' })).error, 'invalid'); assert.equal(called, false);
  maps.setFetch(null);
  assert.equal((await maps.geocode({ address: 'Rua G, 7', city: 'Belém', state: 'PA' })).error, 'unavailable'); // nos testes nunca vai à internet
});

// ---------- GPX ----------
test('GPX: guarda só coordenadas e altitude, calcula distância e subida, simplifica para até 1500 pontos', () => {
  const g = maps.parseGpx(Buffer.from(watchGpx(STRAIGHT)));
  assert.equal(g.kind, 'track');
  assert.equal(g.raw_points, 91);
  assert.ok(Math.abs(g.distance_m - 10008) <= 2, `distância ${g.distance_m}`);
  assert.ok(g.ascent_m > 0 && g.descent_m > 0);
  const stored = JSON.stringify(g.points);
  assert.doesNotMatch(stored, /time|hr|cad|Garmin|João|2026|exemplo/);
  assert.ok(g.points.every((p) => p.length === 3 && p.every((x) => typeof x === 'number')));
  assert.deepEqual(g.points[0], [-1, -48.5, 10]); assert.deepEqual(g.points.at(-1), [-1.09, -48.5, 10]);
  // GPX para baixar: gerado dos pontos limpos
  const out = maps.buildGpx({ name: 'Corrida <Teste> & Cia — 10 km', points: g.points });
  assert.match(out, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<gpx version="1.1"/);
  assert.match(out, /<name>Corrida &lt;Teste&gt; &amp; Cia — 10 km<\/name>/);
  assert.equal((out.match(/<trkpt /g) || []).length, g.points.length);
  assert.doesNotMatch(out, /<time>|hr>|cad>|Garmin|João/);
  assert.equal(maps.parseGpx(Buffer.from(out)).distance_m, g.distance_m); // o GPX gerado é lido de volta igual

  // rota (rtept) sem altitude; com BOM; nomes de elementos com prefixo; CDATA e comentários
  const r = maps.parseGpx(Buffer.from('﻿<?xml version="1.0"?><!-- exportado --><g:gpx xmlns:g="http://www.topografix.com/GPX/1/1"><g:rte><g:name><![CDATA[Rota <1>]]></g:name><g:rtept lat="-1.0" lon="-48.5"/><g:rtept lat=\'-1.01\' lon="-48.5" /></g:rte></g:gpx>'));
  assert.equal(r.kind, 'route'); assert.equal(r.points.length, 2); assert.equal(r.ascent_m, null);

  // muitos pontos: no máximo 1500, com largada e chegada preservadas
  const many = Array.from({ length: 5000 }, (_, i) => [Number((-1 - i * 0.00002).toFixed(6)), Number((-48.5 + Math.sin(i / 80) * 0.001).toFixed(6)), null]);
  const s = maps.parseGpx(Buffer.from(watchGpx(many)));
  assert.equal(s.points.length, 1500); assert.equal(s.raw_points, 5000);
  assert.deepEqual(s.points[0], [many[0][0], many[0][1]]); assert.deepEqual(s.points.at(-1), [many.at(-1)[0], many.at(-1)[1]]);
});

test('GPX: recusa arquivo grande, XML inválido, DOCTYPE/entidade externa, coordenadas fora da faixa e arquivo sem traçado', () => {
  assert.throws(() => maps.parseGpx(Buffer.alloc(5 * 1024 * 1024 + 1, 0x20)), /acima de 5 MB/);
  assert.throws(() => maps.parseGpx(Buffer.alloc(0)), /vazio/);
  assert.throws(() => maps.parseGpx(Buffer.from('isto não é um GPX')), /não é um XML válido/);
  assert.throws(() => maps.parseGpx(Buffer.from('<gpx><trk><trkseg><trkpt lat="-1" lon="-48"></trkseg></trk></gpx>')), /incompleto ou com tags que não fecham/);
  assert.throws(() => maps.parseGpx(Buffer.from('<gpx><trk><trkseg><trkpt lat="-1" lon="-48"/>')), /incompleto/);
  assert.throws(() => maps.parseGpx(Buffer.from('<gpx><trkpt lat="-1" lon=-48/></gpx>')), /não é um XML válido/);
  const xxe = '<?xml version="1.0"?><!DOCTYPE gpx [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><gpx><trk><trkseg><trkpt lat="-1" lon="-48"><ele>&xxe;</ele></trkpt><trkpt lat="-1.1" lon="-48"/></trkseg></trk></gpx>';
  assert.throws(() => maps.parseGpx(Buffer.from(xxe)), /<!DOCTYPE> e <!ENTITY> não são aceitas/);
  const bomb = '<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;">]><gpx>&lol2;</gpx>';
  assert.throws(() => maps.parseGpx(Buffer.from(bomb)), /<!DOCTYPE>/);
  assert.throws(() => maps.parseGpx(Buffer.from('<gpx><trk><trkseg><trkpt lat="-1" lon="-48"><ele>&xxe;</ele></trkpt><trkpt lat="-1.1" lon="-48"/></trkseg></trk></gpx>')), /não é um XML válido/); // entidade não declarada
  assert.throws(() => maps.parseGpx(Buffer.from('<gpx><trk><trkseg><trkpt lat="-95" lon="-48"/><trkpt lat="-1" lon="-48"/></trkseg></trk></gpx>')), /fora da faixa/);
  assert.throws(() => maps.parseGpx(Buffer.from('<gpx><trk><trkseg><trkpt lat="-1" lon="-181"/><trkpt lat="-1" lon="-48"/></trkseg></trk></gpx>')), /fora da faixa/);
  assert.throws(() => maps.parseGpx(Buffer.from('<gpx><trk><trkseg><trkpt lat="abc" lon="-48"/><trkpt lat="-1" lon="-48"/></trkseg></trk></gpx>')), /fora da faixa/);
  assert.throws(() => maps.parseGpx(Buffer.from('<gpx><wpt lat="-1" lon="-48"/></gpx>')), /não encontramos o traçado/);
  assert.throws(() => maps.parseGpx(Buffer.from('<kml><Placemark/></kml>')), /não é um GPX/);
  assert.throws(() => maps.parseGpx(Buffer.from('<gpx/><gpx/>')), /não é um XML válido/);
});

// ---------- assistente do evento ----------
const step2 = (extra) => ({ acao: 'salvar', venue: 'Praça Central', address: 'Av. Afonso Pena, 1000', city: 'Belo Horizonte', state: 'MG', route_info: 'Percurso plano.', ...extra });
const evRow = () => db.one('SELECT * FROM events WHERE id=?', ev.id);

test('assistente: localizar o endereço sem JavaScript e com JavaScript, link do Google Maps e coordenadas digitadas', async () => {
  const page = await o.c.get(`/organizador/eventos/${ev.id}/editar?etapa=2`);
  assert.equal(page.status, 200);
  assert.match(page.text, /data-map-picker/); assert.match(page.text, /Localizar o endereço no mapa/);
  assert.match(page.text, /\/static\/js\/mapa\.js\?v=/);
  assert.match(page.text, /<button class="default-submit" name="acao" value="salvar"/); // "Enter" salva em vez de localizar
  assert.ok(page.text.indexOf('value="salvar"') < page.text.indexOf('value="localizar"'));
  assert.doesNotMatch(page.text, /tile\.openstreetmap|nominatim/i);

  // sem JavaScript: o botão envia o formulário, o servidor salva o endereço e localiza
  const calls = [];
  maps.setFetch(async (url) => { calls.push(url); return json(200, PLACE); });
  let r = await o.c.post(`/organizador/eventos/${ev.id}/editar?etapa=2`, step2({ acao: 'localizar', address: 'Av. Afonso Pena, 1500' }));
  assert.equal(r.status, 200);
  assert.match(r.text, /Endereço salvo e localizado no mapa/);
  assert.equal(calls.length, 1); assert.equal(new URL(calls[0]).searchParams.get('q'), 'Av. Afonso Pena, 1500, Belo Horizonte, MG');
  let e = await evRow();
  assert.deepEqual([e.address, e.venue_lat, e.venue_lng], ['Av. Afonso Pena, 1500', -1.4558, -48.4902]);
  assert.ok(await db.one("SELECT 1 FROM audit_log WHERE action='event.geocoded' AND entity_id=?", ev.id));
  assert.match(r.text, /Ponto marcado: -1\.4558, -48\.4902/);

  // com JavaScript: consulta em JSON (não grava nada); sem o código do formulário é recusada
  maps.setFetch(async () => json(200, [{ lat: '-19.9245', lon: '-43.9352', display_name: 'Avenida Afonso Pena, Belo Horizonte' }]));
  const post = (body) => fetch(`${base}/organizador/eventos/${ev.id}/localizar`, { method: 'POST', headers: { cookie: o.c.cookie(), 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'manual' });
  const ok = await post({ _csrf: decodeURIComponent(o.c.jar.csrf), address: 'Av. Afonso Pena, 1000', city: 'Belo Horizonte', state: 'MG' });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, lat: -19.9245, lng: -43.9352, label: 'Avenida Afonso Pena, Belo Horizonte' });
  e = await evRow(); assert.equal(e.venue_lat, -1.4558);
  const noCsrf = await post({ address: 'Av. Afonso Pena, 1000', city: 'Belo Horizonte', state: 'MG' });
  assert.notEqual(noCsrf.status, 200);
  maps.setFetch(async () => json(200, []));
  const miss = await (await post({ _csrf: decodeURIComponent(o.c.jar.csrf), address: 'Rua Que Não Existe, 0', city: 'Belo Horizonte', state: 'MG' })).json();
  assert.equal(miss.ok, false); assert.match(miss.message, /Não encontramos esse endereço/);
  // outra organização não usa a consulta deste evento
  const other = await f.organizer({ label: 'Outra' });
  const x = await fetch(`${base}/organizador/eventos/${ev.id}/localizar`, { method: 'POST', headers: { cookie: other.c.cookie(), 'content-type': 'application/json' }, body: JSON.stringify({ _csrf: decodeURIComponent(other.c.jar.csrf), address: 'Rua X, 1', city: 'Belém' }), redirect: 'manual' });
  assert.equal(x.status, 404);
  maps.setFetch(null);

  // link do Google Maps colado
  r = await o.c.post(`/organizador/eventos/${ev.id}/editar?etapa=2`, step2({ map_link: 'https://www.google.com/maps/place/Pra%C3%A7a+Sete/@-19.919,-43.938,17z/data=!3d-19.9191!4d-43.9386', venue_lat: '-1', venue_lng: '-48' }));
  e = await evRow(); assert.deepEqual([e.venue_lat, e.venue_lng], [-19.9191, -43.9386]);
  // link curto e link sem coordenadas: erro claro, nada muda
  r = await o.c.post(`/organizador/eventos/${ev.id}/editar?etapa=2`, step2({ map_link: 'https://maps.app.goo.gl/AbCdEf' }));
  assert.equal(r.status, 400); assert.match(r.text, /Links curtos do Google Maps/);
  r = await o.c.post(`/organizador/eventos/${ev.id}/editar?etapa=2`, step2({ venue_lat: '-19.9', venue_lng: '-243' }));
  assert.equal(r.status, 400); assert.match(r.text, /Coordenadas inválidas/);
  e = await evRow(); assert.deepEqual([e.venue_lat, e.venue_lng], [-19.9191, -43.9386]);
  // coordenadas digitadas com vírgula; depois, campos vazios apagam o ponto
  await o.c.post(`/organizador/eventos/${ev.id}/editar?etapa=2`, step2({ venue_lat: '-19,92', venue_lng: '-43,94' }));
  e = await evRow(); assert.deepEqual([e.venue_lat, e.venue_lng], [-19.92, -43.94]);
  await o.c.post(`/organizador/eventos/${ev.id}/editar?etapa=2`, step2({ venue_lat: '', venue_lng: '' }));
  e = await evRow(); assert.deepEqual([e.venue_lat, e.venue_lng], [null, null]);
  // formulário sem os campos do mapa (versão antiga) não apaga o ponto; o banco recusa coordenada fora da faixa
  await o.c.post(`/organizador/eventos/${ev.id}/editar?etapa=2`, step2({ venue_lat: '-19.92', venue_lng: '-43.94' }));
  await o.c.post(`/organizador/eventos/${ev.id}/editar?etapa=2`, step2({}));
  e = await evRow(); assert.deepEqual([e.venue_lat, e.venue_lng], [-19.92, -43.94]);
  await assert.rejects(db.run('UPDATE events SET venue_lat=95 WHERE id=?', ev.id), /events_venue_coords/);
  // link geral do percurso: javascript: é recusado
  r = await o.c.post(`/organizador/eventos/${ev.id}/editar?etapa=2`, step2({ route_url: 'javascript:alert(1)' }));
  assert.equal(r.status, 400);
  assert.equal((await evRow()).route_url, null);
});

test('assistente: percurso por modalidade (GPX limpo, link https, tamanho máximo, remoção) e página pública', async () => {
  const [m5, m10] = await db.all('SELECT * FROM modalities WHERE event_id=? ORDER BY sort, id', ev.id);
  const url = (m) => `/organizador/eventos/${ev.id}/modalidades/${m.id}/percurso`;
  let r = await o.c.postMultipart(url(m10), { route_url: 'https://www.strava.com/routes/3245', gpx: { buffer: Buffer.from(watchGpx(STRAIGHT)), type: 'application/gpx+xml', name: 'Joao_da_Silva_corrida.gpx' } });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.match(r.text, /Percurso de 10 km salvo: 10,01 km calculados pelo arquivo/);
  const row = await db.one('SELECT * FROM modality_routes WHERE modality_id=?', m10.id);
  assert.equal(row.point_count, 91); assert.equal(row.event_id, ev.id);
  assert.doesNotMatch(row.points, /time|hr|Garmin|João|Joao|2026/);
  assert.equal((await db.one('SELECT route_url FROM modalities WHERE id=?', m10.id)).route_url, 'https://www.strava.com/routes/3245');
  const aud = await db.one("SELECT * FROM audit_log WHERE action='event.route_updated' AND entity_id=? ORDER BY id DESC", ev.id);
  assert.doesNotMatch(aud.detail, /Joao|João/); // nem o nome do arquivo vai para a auditoria

  // link sem https, GPX inválido e arquivo acima de 5 MB: recusados sem gravar nada
  r = await o.c.postMultipart(url(m5), { route_url: 'http://www.strava.com/routes/1' });
  assert.equal(r.status, 400); assert.match(r.text, /precisa começar com https/);
  r = await o.c.postMultipart(url(m5), { route_url: '', gpx: { buffer: Buffer.from('<gpx><trk>'), type: 'application/octet-stream', name: 'x.gpx' } });
  assert.equal(r.status, 400); assert.match(r.text, /Arquivo GPX/);
  r = await o.c.postMultipart(url(m5), { route_url: '', gpx: { buffer: Buffer.alloc(5 * 1024 * 1024 + 10, 0x20), type: 'application/gpx+xml', name: 'grande.gpx' } });
  assert.equal(r.status, 400); assert.match(r.text, /acima do tamanho permitido/);
  assert.equal(await db.one('SELECT 1 FROM modality_routes WHERE modality_id=?', m5.id), undefined);
  // outra modalidade (de outro evento) não é aceita
  const evB = await f.event(o.c, { price: '0', publish: false });
  const mB = await db.one('SELECT * FROM modalities WHERE event_id=? ORDER BY id', evB.id);
  r = await o.c.postMultipart(`/organizador/eventos/${ev.id}/modalidades/${mB.id}/percurso`, { route_url: 'https://komoot.com/tour/1' });
  assert.equal(r.status, 404);

  // etapa 2 mostra o traçado salvo
  const pg = await o.c.get(`/organizador/eventos/${ev.id}/editar?etapa=2`);
  assert.match(pg.text, /Traçado salvo: 10,01 km calculados/); assert.match(pg.text, /GPX 10,01 km \+ Strava/);

  // página pública: botão "Ver percurso" (escondido sem JS), distância, Baixar GPX e link do Strava
  await o.c.post(`/organizador/eventos/${ev.id}/editar?etapa=2`, step2({ venue: 'Praça "Sete" <b>', venue_lat: '-19.9191', venue_lng: '-43.9386' }));
  const anon = new h.Client();
  const pub = await anon.get(`/e/${ev.slug}`);
  assert.equal(pub.status, 200);
  assert.match(pub.text, /Percurso de 10,01 km calculado pelo traçado/);
  assert.ok(pub.text.includes(`data-route-src="/e/${ev.slug}/modalidades/${m10.id}/percurso.json"`));
  assert.match(pub.text, /<button type="button" class="btn btn-sm map-show" data-map-show hidden aria-expanded="false">Ver percurso<\/button>/);
  assert.ok(pub.text.includes(`href="/e/${ev.slug}/modalidades/${m10.id}/percurso.gpx" download`));
  assert.match(pub.text, /href="https:\/\/www\.strava\.com\/routes\/3245" target="_blank" rel="noopener nofollow">Abrir no Strava/);
  assert.match(pub.text, /data-map-title="Mapa do local: Praça &quot;Sete&quot; &lt;b&gt;"/); // nome do local escapado

  // traçado em JSON (para o mapa) e GPX para baixar: só os pontos limpos
  const j = await fetch(`${base}/e/${ev.slug}/modalidades/${m10.id}/percurso.json`);
  assert.equal(j.status, 200); assert.match(j.headers.get('cache-control'), /public/);
  const data = await j.json();
  assert.equal(data.points.length, 91); assert.deepEqual(data.points[0], [-1, -48.5]); assert.equal(data.distance_m, row.distance_m);
  const g = await fetch(`${base}/e/${ev.slug}/modalidades/${m10.id}/percurso.gpx`);
  assert.equal(g.status, 200); assert.match(g.headers.get('content-type'), /application\/gpx\+xml/);
  assert.match(g.headers.get('content-disposition'), new RegExp(`^attachment; filename="?${ev.slug}-10-km\\.gpx"?$`));
  const gpxText = await g.text();
  assert.equal((gpxText.match(/<trkpt /g) || []).length, 91); assert.doesNotMatch(gpxText, /<time>|hr>|Garmin|João/);
  assert.equal((await fetch(`${base}/e/${ev.slug}/modalidades/${m5.id}/percurso.json`)).status, 404);
  // rascunho: traçado só para a equipe
  await o.c.postMultipart(`/organizador/eventos/${evB.id}/modalidades/${mB.id}/percurso`, { route_url: '', gpx: { buffer: Buffer.from(watchGpx(STRAIGHT)), type: 'application/gpx+xml', name: 'b.gpx' } });
  assert.equal((await fetch(`${base}/e/${evB.slug}/modalidades/${mB.id}/percurso.json`)).status, 404);
  assert.equal((await o.c.get(`/e/${evB.slug}/modalidades/${mB.id}/percurso.json`)).status, 200);

  // duplicar o evento leva o ponto e os percursos
  const before = Number((await db.one('SELECT MAX(id) m FROM events')).m);
  await o.c.post(`/organizador/eventos/${ev.id}/duplicar`, {});
  const dup = await db.one('SELECT * FROM events WHERE id>? ORDER BY id DESC', before);
  assert.deepEqual([dup.venue_lat, dup.venue_lng], [-19.9191, -43.9386]);
  const dm = await db.one("SELECT * FROM modalities WHERE event_id=? AND name='10 km'", dup.id);
  assert.equal(dm.route_url, 'https://www.strava.com/routes/3245');
  assert.equal((await db.one('SELECT point_count FROM modality_routes WHERE modality_id=?', dm.id)).point_count, 91);

  // remover o traçado
  r = await o.c.postMultipart(url(m10), { route_url: 'https://www.strava.com/routes/3245', remove_gpx: '1' });
  assert.match(r.text, /Traçado de 10 km removido/);
  assert.equal(await db.one('SELECT 1 FROM modality_routes WHERE modality_id=?', m10.id), undefined);
  assert.doesNotMatch((await anon.get(`/e/${ev.slug}`)).text, /data-map="route"/);
});

// ---------- página pública ----------
test('página pública: nada de mapas de terceiros antes do clique e "Como chegar" com coordenadas ou endereço codificado', async () => {
  const anon = new h.Client();
  // com coordenadas
  await o.c.post(`/organizador/eventos/${ev.id}/editar?etapa=2`, step2({ venue: 'Praça Sete', venue_lat: '-19.9191', venue_lng: '-43.9386' }));
  let r = await anon.get(`/e/${ev.slug}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /<section class="card" id="percurso"><h2>Modalidades e percurso<\/h2><div class="place-card" id="local">/);
  assert.ok(r.text.includes('href="https://www.google.com/maps/dir/?api=1&amp;destination=-19.9191,-43.9386"'));
  assert.ok(r.text.includes('href="https://waze.com/ul?ll=-19.9191,-43.9386&amp;navigate=yes"'));
  assert.ok(r.text.includes('href="https://maps.apple.com/?daddr=-19.9191,-43.9386"'));
  assert.match(r.text, /data-map="venue" data-lat="-19.9191" data-lng="-43.9386"/);
  assert.match(r.text, /data-map-show hidden aria-expanded="false">Mostrar mapa<\/button>/);
  assert.match(r.text, /<a class="hero-link" href="#local">Ver no mapa e como chegar<\/a>/);
  assert.match(r.text, /<script src="\/static\/js\/mapa\.js\?v=[^"]+" defer><\/script>/);
  // antes do clique: nenhum endereço de blocos do mapa nem do Leaflet carregado como script/folha de estilo
  assert.doesNotMatch(r.text, /tile\.openstreetmap|\{z\}|nominatim/i);
  assert.doesNotMatch(r.text, /https?:\/\/[^"'\s]*openstreetmap\.org/);
  assert.doesNotMatch(r.text, /<script[^>]+vendor\/leaflet|<link[^>]+vendor\/leaflet/);
  assert.doesNotMatch(r.text, /unpkg|jsdelivr|cdnjs/);
  // o endereço dos blocos só existe no mapa.js; o Leaflet vem do próprio site
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'mapa.js'), 'utf8');
  assert.match(js, /https:\/\/tile\.openstreetmap\.org\/\{z\}\/\{x\}\/\{y\}\.png/); assert.match(js, /© <a href="https:\/\/www\.openstreetmap\.org\/copyright"/);
  for (const p of ['leaflet.js', 'leaflet.css', 'images/marker-icon.png']) assert.equal((await fetch(`${base}/static/vendor/leaflet/${p}`)).status, 200, p);
  assert.equal((await fetch(`${base}/static/vendor/leaflet/leaflet-src.js`)).status, 404);

  // sem coordenadas: endereço codificado nos três aplicativos e nada de mapa
  await o.c.post(`/organizador/eventos/${ev.id}/editar?etapa=2`, step2({ address: 'Rua São José & Cia, 10', venue_lat: '', venue_lng: '' }));
  r = await anon.get(`/e/${ev.slug}`);
  const q = encodeURIComponent('Rua São José & Cia, 10, Belo Horizonte - MG, Brasil');
  assert.ok(r.text.includes(`href="https://www.google.com/maps/dir/?api=1&amp;destination=${q}"`), q);
  assert.ok(r.text.includes(`href="https://waze.com/ul?q=${q}&amp;navigate=yes"`));
  assert.ok(r.text.includes(`href="https://maps.apple.com/?daddr=${q}"`));
  assert.doesNotMatch(r.text, /data-map="venue"/); assert.doesNotMatch(r.text, /\/static\/js\/mapa\.js/);
  assert.match(r.text, /<a class="hero-link" href="#local">Como chegar<\/a>/);
});

// ---------- Política de Privacidade ----------
test('Política de Privacidade: contagem anônima de visitas e mapas', async () => {
  const r = await new h.Client().get('/legal/privacy');
  assert.equal(r.status, 200);
  for (const t of ['Contagem de visitas ao site', 'sem cookies', 'IP e do navegador', 'muda de um dia para o outro', 'robôs conhecidos', '400 dias', 'estatísticas agregadas',
    'Mapas do local e do percurso', 'só são carregados quando você toca em "Mostrar mapa" ou "Ver percurso"', 'não faz nenhuma requisição a serviços de mapa', 'OpenStreetMap', 'Nominatim', 'apenas o endereço, a cidade e a UF do evento',
    'frequência cardíaca', 'nome do aparelho', 'arquivo original não é guardado', 'Google Maps, do Waze e do Apple Mapas']) assert.ok(r.text.includes(t), t);
});

// ---------- migração de page_views ----------
test('migração 018 (page_views) roda de novo sem erro, inclusive sobre a tabela criada pela versão antiga', async () => {
  const stmts = db.migrationStatements(18);
  assert.ok(stmts.length === 3 && stmts.every((s) => /IF NOT EXISTS/.test(s)) && stmts.some((s) => /page_views/.test(s)));
  const applied = (await db.all('SELECT version FROM schema_migrations ORDER BY version')).map((x) => x.version);
  assert.ok(applied.includes(18) && applied.includes(19));
  for (let k = 0; k < 2; k++) for (const s of stmts) await db.run(s); // como na produção, que já tinha a tabela
  // produção: tabela e índices criados pelo código antigo (ensureTable), num esquema separado
  const OLD = [`CREATE TABLE IF NOT EXISTS page_views (
        id BIGSERIAL PRIMARY KEY,
        day DATE NOT NULL,
        ts TIMESTAMPTZ NOT NULL DEFAULT now(),
        path TEXT NOT NULL,
        area TEXT NOT NULL,
        event_slug TEXT,
        visitor TEXT NOT NULL,
        ref_host TEXT,
        device TEXT NOT NULL
      )`, 'CREATE INDEX IF NOT EXISTS page_views_day ON page_views(day)', 'CREATE INDEX IF NOT EXISTS page_views_day_visitor ON page_views(day, visitor)'];
  await db.tx(async () => {
    await db.run('CREATE SCHEMA pv_prod');
    await db.run('SET LOCAL search_path TO pv_prod');
    for (const s of OLD) await db.run(s);
    await db.run("INSERT INTO page_views(day,path,area,visitor,device) VALUES(CURRENT_DATE,'/','inicio','abc','celular')");
    for (const s of stmts) await db.run(s);
    assert.equal((await db.one('SELECT COUNT(*)::int n FROM page_views')).n, 1);
    const idx = (await db.all("SELECT indexname FROM pg_indexes WHERE schemaname='pv_prod' AND tablename='page_views' ORDER BY indexname")).map((x) => x.indexname);
    assert.deepEqual(idx, ['page_views_day', 'page_views_day_visitor', 'page_views_pkey']);
    await db.run('SET LOCAL search_path TO public');
    await db.run('DROP SCHEMA pv_prod CASCADE');
  });
  const cols = (await db.all("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='page_views' ORDER BY ordinal_position")).map((x) => x.column_name);
  assert.deepEqual(cols, ['id', 'day', 'ts', 'path', 'area', 'event_slug', 'visitor', 'ref_host', 'device']);
  // o módulo de visitas continua funcionando sem criar a tabela por conta própria
  const analytics = require('../src/lib/analytics');
  await analytics.ensureTable();
  assert.equal((await analytics.summary(1)).days, 1);
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'analytics.js'), 'utf8'), /CREATE TABLE/);
});

// ---------- fumaça do JavaScript do navegador (como em test/22-js-cliente.test.js) ----------
function fakeEl(over = {}) {
  return {
    _l: {}, dataset: {}, hidden: false, value: '', textContent: '', disabled: false, style: {}, attrs: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener(t, fn) { (this._l[t] ||= []).push(fn); }, removeEventListener() {}, fire(t, ev = {}) { return Promise.all((this._l[t] || []).map((fn) => fn({ preventDefault() {}, ...ev }))); },
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; }, removeAttribute(k) { delete this.attrs[k]; },
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; }, appendChild() {}, append() {}, remove() {}, focus() {},
    ...over,
  };
}
/** Leaflet falso: registra o que a página pediu ao mapa. */
function fakeLeaflet(log) {
  const chain = (kind, extra = {}) => { const o2 = { kind, addTo() { log.push(kind); return o2; }, on(t, fn) { o2['on_' + t] = fn; return o2; }, ...extra }; return o2; };
  return {
    map: (el, opts) => { log.push('map'); log.opts = opts; const mp = chain('mapobj', { setView(ll, z) { log.push(`view:${ll.join(',')}:${z}`); return mp; }, fitBounds() { log.push('fit'); }, distance() { return 9999; }, getZoom() { return 16; }, invalidateSize() {}, remove() {} }); return mp; },
    tileLayer: (url, o2) => { log.tiles = url; log.attribution = o2.attribution; return chain('tiles'); },
    marker: (ll, o2) => { log.push(`marker:${o2.title}`); let pos = ll; return chain('marker', { setLatLng(p) { pos = p; }, getLatLng() { return { lat: pos[0], lng: pos[1] }; } }); },
    polyline: (pts) => { log.push(`line:${pts.length}`); return chain('line', { getBounds() { return {}; } }); },
    divIcon: (o2) => o2,
  };
}
function runMapa({ selectors = {}, L, fetchImpl } = {}) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'mapa.js'), 'utf8');
  const document = { querySelector: (s) => (selectors[s] ? selectors[s][0] : null), querySelectorAll: (s) => selectors[s] || [], createElement: () => fakeEl(), head: fakeEl(), body: fakeEl() };
  const ctx = { window: { L }, document, navigator: { userAgent: 'Mozilla/5.0 (iPhone)', maxTouchPoints: 5 }, fetch: fetchImpl || (async () => ({ ok: false, json: async () => ({}) })), console, Promise, Object, Array, JSON, Number, String, Math, isFinite, setTimeout: () => 0 };
  vm.runInNewContext(src, ctx, { filename: 'mapa.js' });
  return ctx;
}
const tick = () => new Promise((r) => setImmediate(r));

test('mapa.js roda sem elementos e com elementos (local, percurso e marcação no assistente)', async () => {
  assert.doesNotThrow(() => runMapa());
  // local do evento: o botão aparece; ao tocar, o mapa é criado com o marcador e a atribuição do OpenStreetMap
  const log = [];
  const parts = { show: fakeEl({ hidden: true, textContent: 'Mostrar mapa' }), canvas: fakeEl({ hidden: true }), note: fakeEl({ hidden: true }) };
  const venue = fakeEl({ dataset: { map: 'venue', lat: '-19.9191', lng: '-43.9386', mapTitle: 'Mapa do local', leaflet: '/static/vendor/leaflet/leaflet.js', leafletCss: '/static/vendor/leaflet/leaflet.css' }, querySelector: (s) => ({ '[data-map-show]': parts.show, '[data-map-canvas]': parts.canvas, '[data-map-note]': parts.note }[s] || null) });
  // percurso: pontos vindos do servidor; largada e chegada marcadas
  const rparts = { show: fakeEl({ hidden: true, textContent: 'Ver percurso' }), canvas: fakeEl({ hidden: true }), note: fakeEl({ hidden: true }) };
  const route = fakeEl({ dataset: { map: 'route', routeSrc: '/e/x/modalidades/1/percurso.json', leaflet: '/l.js' }, querySelector: (s) => ({ '[data-map-show]': rparts.show, '[data-map-canvas]': rparts.canvas, '[data-map-note]': rparts.note }[s] || null) });
  const fetched = [];
  runMapa({ selectors: { '[data-map]': [venue, route] }, L: fakeLeaflet(log), fetchImpl: async (u) => { fetched.push(u); return { ok: true, json: async () => ({ points: [[-1, -48.5], [-1.05, -48.5], [-1.09, -48.5]] }) }; } });
  assert.equal(parts.show.hidden, false); assert.equal(rparts.show.hidden, false); assert.equal(parts.note.hidden, false);
  assert.equal(log.length, 0); assert.equal(fetched.length, 0); // nada carregado antes do toque
  await parts.show.fire('click'); await tick(); await tick();
  assert.equal(parts.canvas.hidden, false); assert.equal(parts.show.textContent, 'Esconder mapa'); assert.equal(parts.show.attrs['aria-expanded'], 'true');
  assert.ok(log.includes('map') && log.includes('view:-19.9191,-43.9386:16') && log.includes('marker:Mapa do local'));
  assert.equal(log.tiles, 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'); assert.match(log.attribution, /OpenStreetMap/);
  assert.equal(log.opts.dragging, false); // no celular, um dedo rola a página (não prende no mapa)
  await parts.show.fire('click'); assert.equal(parts.canvas.hidden, true); assert.equal(parts.show.textContent, 'Mostrar mapa');
  await rparts.show.fire('click'); await tick(); await tick();
  assert.deepEqual(fetched, ['/e/x/modalidades/1/percurso.json']);
  assert.ok(log.includes('line:3') && log.includes('fit') && log.includes('marker:Largada') && log.includes('marker:Chegada'));
  assert.match(rparts.note.textContent, /L = largada · C = chegada/);
  assert.equal(rparts.show.textContent, 'Esconder percurso'); // rótulo próprio, diferente do mapa do local

  // percurso que não carrega: volta ao botão e avisa
  const fparts = { show: fakeEl({ textContent: 'Ver percurso' }), canvas: fakeEl({ hidden: true }), note: fakeEl() };
  const broken = fakeEl({ dataset: { map: 'route', routeSrc: '/x.json', leaflet: '/l.js' }, querySelector: (s) => ({ '[data-map-show]': fparts.show, '[data-map-canvas]': fparts.canvas, '[data-map-note]': fparts.note }[s] || null) });
  runMapa({ selectors: { '[data-map]': [broken] }, L: fakeLeaflet([]), fetchImpl: async () => ({ ok: false, json: async () => ({}) }) });
  await fparts.show.fire('click'); await tick(); await tick();
  assert.equal(fparts.canvas.hidden, true); assert.equal(fparts.show.textContent, 'Ver percurso'); assert.match(fparts.note.textContent, /Não foi possível carregar o mapa/);

  // assistente: "Localizar" consulta o servidor em JSON, preenche latitude/longitude, abre o mapa e limpa o link colado
  const plog = [];
  const inputs = { lat: fakeEl({ value: '' }), lng: fakeEl({ value: '' }), link: fakeEl({ value: 'https://maps.app.goo.gl/x' }), csrf: fakeEl({ value: 'tok' }), address: fakeEl({ value: 'Av. Afonso Pena, 1000' }), city: fakeEl({ value: 'Belo Horizonte' }), state: fakeEl({ value: 'MG' }) };
  const form = fakeEl({ querySelector: (s) => ({ '[name="map_link"]': inputs.link, '[name="_csrf"]': inputs.csrf, '[name="address"]': inputs.address, '[name="city"]': inputs.city, '[name="state"]': inputs.state }[s] || null) });
  const pp = { geo: fakeEl(), show: fakeEl({ hidden: true }), canvas: fakeEl({ hidden: true }), status: fakeEl(), hint: fakeEl({ hidden: true }) };
  const pick = fakeEl({ dataset: { geocode: '/organizador/eventos/1/localizar', leaflet: '/l.js' }, closest: () => form,
    querySelector: (s) => ({ '[data-map-lat]': inputs.lat, '[data-map-lng]': inputs.lng, '[data-map-canvas]': pp.canvas, '[data-map-geocode]': pp.geo, '[data-map-show]': pp.show, '[data-map-status]': pp.status, '[data-map-drag-hint]': pp.hint }[s] || null) });
  const posts = [];
  runMapa({ selectors: { '[data-map-picker]': [pick] }, L: fakeLeaflet(plog), fetchImpl: async (u, opt) => { posts.push([u, opt]); return { ok: true, json: async () => ({ ok: true, lat: -19.9245, lng: -43.9352, label: 'Avenida Afonso Pena' }) }; } });
  assert.equal(pp.show.hidden, false);
  await pp.geo.fire('click'); for (let k = 0; k < 5; k++) await tick();
  assert.equal(posts.length, 1); assert.equal(posts[0][0], '/organizador/eventos/1/localizar'); assert.equal(posts[0][1].method, 'POST');
  assert.deepEqual(JSON.parse(posts[0][1].body), { _csrf: 'tok', address: 'Av. Afonso Pena, 1000', city: 'Belo Horizonte', state: 'MG' });
  assert.equal(inputs.lat.value, '-19.9245'); assert.equal(inputs.lng.value, '-43.9352'); assert.equal(inputs.link.value, '');
  assert.equal(pp.canvas.hidden, false); assert.equal(pp.hint.hidden, false); assert.equal(pp.geo.disabled, false);
  assert.ok(plog.includes('marker:Local do evento')); assert.match(pp.status.textContent, /Encontrado: Avenida Afonso Pena/);
  assert.equal(plog.opts.dragging, undefined); // no assistente o mapa pode ser arrastado para achar o ponto
  // endereço não encontrado: mostra a mensagem do servidor e não mexe nos campos
  runMapa({ selectors: { '[data-map-picker]': [pick] }, L: fakeLeaflet([]), fetchImpl: async () => ({ ok: true, json: async () => ({ ok: false, message: 'Não encontramos esse endereço no mapa.' }) }) });
  await pp.geo._l.click.at(-1)({ preventDefault() {} }); for (let k = 0; k < 4; k++) await tick();
  assert.match(pp.status.textContent, /Não encontramos esse endereço/); assert.equal(inputs.lat.value, '-19.9245');
});
