'use strict';
/**
 * Avatar do corredor paraense (ilustração própria, genérica) em estilo "game": formas arredondadas,
 * sombreado em degradê e contorno escuro. Gera duas versões:
 *  - public/img/para/corredor-anim.svg: passada de corrida em loop (SMIL), corpo subindo e descendo;
 *  - public/img/para/corredor.svg: pose parada (movimento reduzido e ícones).
 * Esqueleto articulado: ombro/cotovelo, quadril/joelho/tornozelo. Uso: node scripts/gen-corredor.js
 */
const fs = require('fs');
const path = require('path');

const DUR = 0.72; // segundos por ciclo (duas passadas)
const OUT = '#1a1020'; // contorno

// Ângulos (graus). Positivo = horário (membro vai para trás; o corredor olha para a direita).
const KT = '0;0.2;0.45;0.55;0.8;1';
const LEG = { thigh: [-48, -22, 22, 34, -8, -48], knee: [14, 6, 18, 96, 112, 14], ankle: [24, 16, -25, -85, -74, 24] };
const ARM = { upper: [38, 22, -28, -40, 6, 38], elbow: [-72, -82, -100, -96, -80, -72] };
const STATIC = { near: { thigh: -40, knee: 16, ankle: 19, upper: 34, elbow: -76 }, far: { thigh: 30, knee: 100, ankle: -85, upper: -36, elbow: -98 } };

const splines = (n) => Array(n).fill('.45 0 .55 1').join(';');
const anim = (values, begin) => `<animateTransform attributeName="transform" type="rotate" additive="sum" dur="${DUR}s" begin="${begin}s" repeatCount="indefinite" calcMode="spline" keyTimes="${KT}" keySplines="${splines(5)}" values="${values.join(';')}"/>`;
const joint = (animated, values, staticDeg, begin, inner) => (animated ? `<g>${anim(values, begin)}${inner}</g>` : `<g transform="rotate(${staticDeg})">${inner}</g>`);

/** Segmento arredondado e afunilado ao longo de y (0 -> len), com leve volume de músculo. */
function capsule(len, wTop, wBot, fill, bulge = 1.5) {
  const a = wTop / 2, b = wBot / 2;
  return `<path d="M${-a} 0 Q${-a - bulge} ${len * 0.42} ${-b} ${len} A${b} ${b} 0 0 0 ${b} ${len} Q${a + bulge} ${len * 0.36} ${a} 0 A${a} ${a} 0 0 0 ${-a} 0Z" fill="${fill}" stroke="${OUT}" stroke-width="1.8" stroke-linejoin="round"/>`;
}

function shoe(far) {
  return `<g>
    <path d="M-7 -6c2-6 12-8 19-5 6 2 12 6 15 10 1 2 0 5-3 5H-6c-3 0-4-6-1-10z" fill="url(#${far ? 'shoeD' : 'shoe'})" stroke="${OUT}" stroke-width="1.8" stroke-linejoin="round"/>
    <path d="M-8 4h33c1 0 2 1 2 2v1c0 1-1 2-2 2H-7c-2 0-3-1-3-2s1-3 2-3z" fill="#2a2630" stroke="${OUT}" stroke-width="1.4"/>
    <path d="M-7 3.4h31" stroke="#f2b705" stroke-width="2"/>
    <path d="M1 -4c5 1 10 4 13 8" fill="none" stroke="#f2b705" stroke-width="2.6" stroke-linecap="round"/>
    <path d="M6 -8l3 3M10 -7l3 3" stroke="#9aa3ad" stroke-width="1.3" stroke-linecap="round"/>
  </g>`;
}

function leg(animated, far) {
  const s = far ? STATIC.far : STATIC.near; const b = far ? -DUR / 2 : 0;
  const J = far ? 'url(#jeansD)' : 'url(#jeans)';
  const foot = joint(animated, LEG.ankle, s.ankle, b, shoe(far));
  const shin = `${capsule(44, 15, 11, J, 1)}<path d="M-6 40h12" stroke="${OUT}" stroke-width="1.2" opacity=".5"/><g transform="translate(0 45)">${foot}</g>`;
  const knee = joint(animated, LEG.knee, s.knee, b, shin);
  const thigh = `${capsule(48, 22, 15, J, 2.5)}<path d="M4 6Q6 26 3 44" fill="none" stroke="${far ? '#2a456b' : '#8db1dc'}" stroke-width="1.4" opacity=".7"/><g transform="translate(0 47)">${knee}</g>`;
  return joint(animated, LEG.thigh, s.thigh, b, thigh);
}

function arm(animated, far) {
  // cada braço balança oposto à perna do mesmo lado
  const s = far ? STATIC.near : STATIC.far; const b = far ? 0 : -DUR / 2;
  const K = far ? 'url(#skinD)' : 'url(#skin)';
  const fist = `<g transform="translate(0 26)"><circle r="6.2" fill="${K}" stroke="${OUT}" stroke-width="1.8"/><path d="M-3 -2q3 2 6 0" fill="none" stroke="${OUT}" stroke-width="1.1" opacity=".6"/></g>`;
  const fore = `${capsule(24, 10, 8, K, 1.2)}${fist}`;
  const elbow = joint(animated, ARM.elbow, s.elbow, b, fore);
  const sleeve = `<path d="M-9 -3Q-11 8 -8 15L8 15Q11 8 9 -3A9 9 0 0 0 -9 -3Z" fill="url(#flor)" stroke="${OUT}" stroke-width="1.8" stroke-linejoin="round"/><path d="M-9 -3Q-11 8 -8 15L8 15Q11 8 9 -3A9 9 0 0 0 -9 -3Z" fill="url(#shade)"/>`;
  const upper = `${capsule(28, 11, 9, K, 1.6)}${sleeve}<g transform="translate(0 27)">${elbow}</g>`;
  return joint(animated, ARM.upper, s.upper, b, upper);
}

function torso() {
  const body = 'M-13 5Q-17 -28 -9 -57Q2 -70 19 -61Q27 -44 18 -22Q13 -9 13 6Q0 10 -13 5Z';
  return `
    <path d="${body}" fill="url(#flor)" stroke="${OUT}" stroke-width="2" stroke-linejoin="round"/>
    <path d="${body}" fill="url(#shade)"/>
    <path d="M16 -58Q12 -30 9 5" fill="none" stroke="${OUT}" stroke-width="1.4" opacity=".7"/>
    <g fill="#f4efe6" stroke="${OUT}" stroke-width=".8"><circle cx="14.6" cy="-46" r="1.6"/><circle cx="13.2" cy="-32" r="1.6"/><circle cx="11.6" cy="-18" r="1.6"/><circle cx="10.2" cy="-5" r="1.6"/></g>
    <path d="M4 -64l7 9 6-9" fill="url(#flor)" stroke="${OUT}" stroke-width="1.6" stroke-linejoin="round"/>
    <path d="M-14 3Q0 8 14 5" fill="none" stroke="#3a2a1a" stroke-width="5" stroke-linecap="round"/>
    <path d="M-14 3Q0 8 14 5" fill="none" stroke="${OUT}" stroke-width="1" opacity=".6"/>`;
}

function head() {
  const face = 'M11 -99C17 -107 31 -106 34 -96L34.6 -91L38.4 -86.6C39 -85.6 38.4 -84.8 37.4 -84.6L35 -84.2C35.6 -81.8 34.8 -80 33 -79.4C33.6 -76.6 32 -73.6 28.6 -72.8C22 -71.4 14.4 -74.4 11 -80.6C7 -87.4 6.6 -94.4 11 -99Z';
  return `
    ${capsule(12, 11, 10, 'url(#skin)', 0.6).replace('<path ', '<path transform="translate(15 -75) rotate(-14)" ')}
    <path d="M9 -95c-3 4-3 11 1 15 1-6 3-10 7-12z" fill="#2a1d16" stroke="${OUT}" stroke-width="1.2"/>
    <path d="${face}" fill="url(#face)" stroke="${OUT}" stroke-width="1.8" stroke-linejoin="round"/>
    <path d="M12 -97c4-4 12-6 20-4l1 6c-8-2-15-1-21 2z" fill="#000" opacity=".22"/>
    <ellipse cx="16.5" cy="-87" rx="3.4" ry="4.8" fill="url(#skinD)" stroke="${OUT}" stroke-width="1.3"/>
    <path d="M16 -89q1.6 2 0 4" fill="none" stroke="${OUT}" stroke-width=".9" opacity=".6"/>
    <path d="M25 -94.6q3.4-1.4 6.6 0" fill="none" stroke="#2a1d16" stroke-width="1.8" stroke-linecap="round"/>
    <ellipse cx="29.4" cy="-89.6" rx="1.3" ry="1.6" fill="${OUT}"/>
    <rect x="25.4" y="-92.6" width="8.4" height="6" rx="2" fill="#cfe9f5" fill-opacity=".3" stroke="${OUT}" stroke-width="1.7"/>
    <path d="M25.4 -90L18 -89" stroke="${OUT}" stroke-width="1.5" stroke-linecap="round"/>
    <path d="M30 -78.6q2.4 1.2 4.6-.4" fill="none" stroke="#6a3a28" stroke-width="1.3" stroke-linecap="round"/>
    <path d="M27.6 -76c1.6 2.6 5 2.8 6.4.4-.2 3.4-4.8 5-6.4-.4z" fill="#2a1d16"/>
    <path d="M14 -80c3 4 8 6 13 6" fill="none" stroke="#2a1d16" stroke-width="1.2" opacity=".45"/>
    <g transform="rotate(-9 20 -99)">
      <path d="M-7 -97.5c4-5 50-5 54 0 0 4-50 7-54 0z" fill="url(#brim)" stroke="#6e5226" stroke-width="1.6"/>
      <path d="M8 -99c0-10 5-15 12.5-15S33 -109 33 -100c-7 3.4-18 3.4-25 1z" fill="url(#palha)" stroke="#6e5226" stroke-width="1.6"/>
      <path d="M8 -99c0-10 5-15 12.5-15S33 -109 33 -100c-7 3.4-18 3.4-25 1z" fill="url(#shade)"/>
      <path d="M8.3 -102c7 2.2 17 2.2 24.4-.4" fill="none" stroke="#4a2e1a" stroke-width="3"/>
    </g>`;
}

function figure(animated) {
  const body = `<g transform="translate(10 -59)">${arm(animated, true)}</g>${leg(animated, true)}${torso()}${leg(animated, false)}${head()}<g transform="translate(14 -57)">${arm(animated, false)}</g>`;
  const bob = animated ? `<animateTransform attributeName="transform" type="translate" additive="sum" dur="${DUR}s" repeatCount="indefinite" calcMode="spline" keyTimes="0;0.25;0.5;0.75;1" keySplines="${splines(4)}" values="0 0;0 -5;0 0;0 -5;0 0"/>` : '';
  return `<g transform="translate(122 132)"><g>${bob}<g transform="rotate(8)">${body}</g></g></g>`;
}

function defs() {
  const lg = (id, stops, x2 = 1, y2 = 0) => `<linearGradient id="${id}" x1="0" y1="0" x2="${x2}" y2="${y2}">${stops.map(([o, c, a = 1]) => `<stop offset="${o}" stop-color="${c}" stop-opacity="${a}"/>`).join('')}</linearGradient>`;
  return `<defs>
    <pattern id="flor" width="20" height="20" patternUnits="userSpaceOnUse" patternTransform="rotate(-14)">
      <rect width="20" height="20" fill="#2446a8"/>
      <g transform="translate(6 6)"><g fill="#f27fa5"><circle cy="-2.8" r="2.3"/><circle cx="2.7" cy="-.8" r="2.3"/><circle cx="1.7" cy="2.3" r="2.3"/><circle cx="-1.7" cy="2.3" r="2.3"/><circle cx="-2.7" cy="-.8" r="2.3"/></g><circle r="1.2" fill="#ffd34d"/></g>
      <path d="M12 13c3-3 6-3 7 0-3 1-4 2-7 0z" fill="#3fa35c"/>
      <g transform="translate(16 17) scale(.55)"><g fill="#e2566f"><circle cy="-2.8" r="2.3"/><circle cx="2.7" cy="-.8" r="2.3"/><circle cx="1.7" cy="2.3" r="2.3"/><circle cx="-1.7" cy="2.3" r="2.3"/><circle cx="-2.7" cy="-.8" r="2.3"/></g></g>
    </pattern>
    <pattern id="palha" width="4.5" height="4.5" patternUnits="userSpaceOnUse" patternTransform="rotate(20)">
      <rect width="4.5" height="4.5" fill="#e3bf76"/><path d="M0 2.25h4.5" stroke="#c49a4f" stroke-width="1.1"/><path d="M2.25 0v4.5" stroke="#b88d45" stroke-width=".7"/>
    </pattern>
    ${lg('skin', [[0, '#d39a6e'], [0.45, '#b07a52'], [1, '#7f5236']])}
    ${lg('skinD', [[0, '#a6714c'], [1, '#6e4630']])}
    ${lg('face', [[0, '#9a6744'], [0.55, '#b98259'], [1, '#d6a077']])}
    ${lg('jeans', [[0, '#7aa2d4'], [0.45, '#4a73a8'], [1, '#2c4b78']])}
    ${lg('jeansD', [[0, '#3d6191'], [1, '#22395c']])}
    ${lg('shoe', [[0, '#ffffff'], [1, '#c9d0d8']], 0, 1)}
    ${lg('shoeD', [[0, '#d9dee4'], [1, '#9aa3ad']], 0, 1)}
    ${lg('brim', [[0, '#f0d08c'], [0.6, '#d9b26a'], [1, '#a98243']], 0, 1)}
    ${lg('shade', [[0, '#ffffff', 0.18], [0.45, '#ffffff', 0], [1, '#000000', 0.32]])}
    <radialGradient id="glow" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#ffd34d" stop-opacity=".55"/><stop offset="1" stop-color="#ffd34d" stop-opacity="0"/></radialGradient>
  </defs>`;
}

function svg(animated) {
  const shadow = animated
    ? `<ellipse cx="128" cy="243" rx="50" ry="6" fill="#000" opacity=".3"><animate attributeName="rx" dur="${DUR}s" repeatCount="indefinite" values="50;42;50;42;50"/></ellipse>`
    : '<ellipse cx="128" cy="243" rx="50" ry="6" fill="#000" opacity=".3"/>';
  const blink = (d, w, begin) => `<path d="${d}" stroke-width="${w}">${animated ? `<animate attributeName="opacity" dur="${DUR}s" begin="${begin}s" repeatCount="indefinite" values="1;.35;1"/>` : ''}</path>`;
  const lines = `<g stroke="#f2b705" stroke-linecap="round" opacity=".85">${blink('M20 112h38', 6, 0)}${blink('M8 138h36', 5, -0.2)}${blink('M22 164h26', 4, -0.4)}</g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 260 260">
  <!-- Avatar do corredor paraense (ilustração própria, genérica): chapéu de palha, óculos, camisa florida, jeans e tênis. Gerado por scripts/gen-corredor.js -->
  ${defs()}
  ${shadow}
  ${lines}
  ${figure(animated)}
</svg>
`;
}

const dir = path.join(__dirname, '..', 'public', 'img', 'para');
fs.writeFileSync(path.join(dir, 'corredor-anim.svg'), svg(true));
fs.writeFileSync(path.join(dir, 'corredor.svg'), svg(false));
console.log('ok: corredor.svg e corredor-anim.svg');
