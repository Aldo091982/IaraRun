'use strict';
/**
 * Fumaça do JavaScript do navegador (public/js/app.js): roda o arquivo numa "página" mínima, sem nenhum
 * elemento, e em seguida numa página com alguns elementos. Um erro no topo do arquivo derruba todas as
 * melhorias da página (instalar app, carrossel, compartilhar, CEP/CNPJ...), então isso não pode lançar exceção.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

function fakeEl(attrs = {}) {
  const el = {
    dataset: { ...attrs.dataset }, hidden: false, value: '', textContent: '', innerHTML: '', style: {}, files: [],
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, getAttribute() { return null; }, removeAttribute() {},
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; }, matches() { return false; },
    appendChild() {}, insertBefore() {}, insertAdjacentElement() {}, insertAdjacentHTML() {}, append() {}, prepend() {}, remove() {}, cloneNode() { return fakeEl(); }, dispatchEvent() {}, focus() {}, scrollIntoView() {}, parentNode: null, parentElement: null, form: null,
  };
  return el;
}
function run(selectorMap = {}) {
  const document = {
    querySelector: (s) => (selectorMap[s] ? selectorMap[s][0] : null),
    querySelectorAll: (s) => selectorMap[s] || [],
    getElementById: () => null, createElement: () => fakeEl(), addEventListener() {}, body: fakeEl(),
    documentElement: fakeEl(),
  };
  const store = {};
  const window = {
    addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }),
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } },
  };
  const ctx = {
    window, document, navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/130 Mobile', platform: 'Linux', maxTouchPoints: 5 },
    location: { protocol: 'http:', hash: '', origin: 'http://localhost', pathname: '/', href: 'http://localhost/' },
    localStorage: window.localStorage, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, requestAnimationFrame: () => 0,
    IntersectionObserver: class { observe() {} unobserve() {} }, URL, fetch: async () => ({ ok: false, json: async () => ({}) }),
    console, Date, Math, JSON, Number, String, Array, Object, Promise, RegExp, encodeURIComponent, performance: { now: () => 0 },
  };
  ctx.window.document = document; ctx.self = ctx.window;
  vm.runInNewContext(SRC, ctx, { filename: 'app.js' });
}

test('app.js roda numa página sem nenhum elemento opcional', () => {
  assert.doesNotThrow(() => run());
});

test('app.js roda numa página com alguns elementos (instalação, consulta de CEP, carrossel)', () => {
  const lookup = fakeEl({ dataset: { lookup: 'cep' } });
  lookup.closest = () => fakeEl();
  assert.doesNotThrow(() => run({ 'input[data-lookup]': [lookup], '[data-install-banner]': [fakeEl()], '[data-os]': [fakeEl({ dataset: { os: 'android' } })] }));
});
