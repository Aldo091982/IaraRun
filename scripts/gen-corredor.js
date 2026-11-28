'use strict';
/**
 * Avatar do corredor paraense (ilustração própria, genérica), estilo semi-realista:
 * anatomia (coxa/panturrilha/ombro), dobras do jeans, sombreado suave, contorno fino e tênis de corrida moderno.
 * Gera duas versões:
 *  - public/img/para/corredor-anim.svg: passada de corrida em loop (SMIL), corpo subindo e descendo;
 *  - public/img/para/corredor.svg: pose parada (movimento reduzido e ícones).
 * Esqueleto articulado: ombro/cotovelo, quadril/joelho/tornozelo. Uso: node scripts/gen-corredor.js
 */
const fs = require('fs');
const path = require('path');

const DUR = 0.72; // segundos por ciclo (duas passadas)

// Ângulos (graus). Positivo = horário (membro vai para trás; o corredor olha para a direita).
const KT = '0;0.2;0.45;0.55;0.8;1';
const LEG = { thigh: [-48, -22, 22, 34, -8, -48], knee: [14, 6, 18, 96, 112, 14], ankle: [24, 16, -25, -85, -74, 24] };
const ARM = { upper: [38, 22, -28, -40, 6, 38], elbow: [-72, -82, -100, -96, -80, -72] };
const STATIC = { near: { thigh: -40, knee: 16, ankle: 19, upper: 34, elbow: -76 }, far: { thigh: 30, knee: 100, ankle: -85, upper: -36, elbow: -98 } };

const splines = (n) => Array(n).fill('.45 0 .55 1').join(';');
const anim = (values, begin) => `<animateTransform attributeName="transform" type="rotate" additive="sum" dur="${DUR}s" begin="${begin}s" repeatCount="indefinite" calcMode="spline" keyTimes="${KT}" keySplines="${splines(5)}" values="${values.join(';')}"/>`;
const joint = (animated, values, staticDeg, begin, inner) => (animated ? `<g>${anim(values, begin)}${inner}</g>` : `<g transform="rotate(${staticDeg})">${inner}</g>`);
// contorno fino, da cor da própria peça escurecida (visual de pintura, não de desenho animado)
const edge = (c) => `stroke="${c}" stroke-width="1" stroke-linejoin="round"`;

// ---------------------------------------------------------------- tênis de corrida (genérico, sem marca)
function shoe(far) {
  const p = far ? 'D' : '';
  return `<g>
    <path d="M-9 1V-7Q-9 -12 -3 -12L3 -12L6 -16L10 -11Q19 -7 26 0L28 4H-9Z" fill="url(#upper${p})" ${edge('#5b6470')}/>
    <path d="M-9 1V-7Q-9 -12 -3 -12L3 -12L6 -16L10 -11Q19 -7 26 0L28 4H-9Z" fill="url(#mesh)" opacity=".5"/>
    <path d="M-9 -6Q-11 -11 -8 -13L-4 -12L-6 -5Z" fill="#2b2f36"/>
    <path d="M-2 -1Q8 -9 20 -4" fill="none" stroke="#f2b705" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M-1 3Q10 -3 24 1" fill="none" stroke="#f2b705" stroke-width="1.2" stroke-linecap="round" opacity=".8"/>
    <path d="M5 -12.5l3 2.5M8 -11.5l3 2.4M11 -10l3 2.2" stroke="#ffffff" stroke-width="1.3" stroke-linecap="round"/>
    <path d="M6 -15.6L10 -11.4" stroke="#8b95a1" stroke-width="1"/>
    <path d="M-10 1H28Q31 2 30 6Q28 10 22 10H-6Q-11 10 -11 5Z" fill="url(#foam${p})" ${edge('#9aa3ad')}/>
    <path d="M-9 6.4H27" stroke="#d3d9e0" stroke-width=".8"/>
    <path d="M-10 9.4H23Q27 9.4 29 7.6" fill="none" stroke="#24272c" stroke-width="2.6" stroke-linecap="round"/>
    <path d="M-7 11h3M-1 11h3M5 11h3M11 11h3M17 11h3" stroke="#24272c" stroke-width="1.6" stroke-linecap="round"/>
  </g>`;
}

// ---------------------------------------------------------------- pernas (jeans) e braços (pele)
function leg(animated, far) {
  const s = far ? STATIC.far : STATIC.near; const b = far ? -DUR / 2 : 0;
  const J = far ? 'url(#jeansD)' : 'url(#jeans)'; const E = edge(far ? '#1c3252' : '#27446c');
  const foot = joint(animated, LEG.ankle, s.ankle, b, shoe(far));
  const shin = `<circle r="7.6" fill="${J}" ${E}/><path d="M-7.5 -2C-11.5 9 -10 22 -6.5 38L-6 46L6 46L6.4 32C7.6 20 8.2 8 7.5 -2Z" fill="${J}" ${E}/>
    <path d="M-6.5 40L6 40M-6.3 43L6.2 43" stroke="${far ? '#1c3252' : '#2c4b78'}" stroke-width="1" opacity=".7"/>
    <path d="M-3 6Q-6 14 -3 22" fill="none" stroke="#ffffff" stroke-width="1" opacity="${far ? 0 : 0.25}"/>
    <path d="M-5 44h10v5h-10z" fill="#f2f2ee" stroke="#9aa3ad" stroke-width=".6"/><g transform="translate(0 46)">${foot}</g>`;
  const knee = joint(animated, LEG.knee, s.knee, b, shin);
  const thigh = `<path d="M-12 -4C-14 14 -11 34 -7.5 49L7.5 49C10 38 14 20 12.5 -4Z" fill="${J}" ${E}/>
    <path d="M5 10Q8.5 26 5 44" fill="none" stroke="${far ? '#1c3252' : '#9cc0e8'}" stroke-width="1.2" opacity=".6"/>
    <path d="M-6 43q4 2 8 0M-5 46q4 2 9 0" fill="none" stroke="${far ? '#152741' : '#27446c'}" stroke-width="1" opacity=".8"/>
    <g transform="translate(0 47)">${knee}</g>`;
  return joint(animated, LEG.thigh, s.thigh, b, thigh);
}

function arm(animated, far) {
  // cada braço balança oposto à perna do mesmo lado
  const s = far ? STATIC.near : STATIC.far; const b = far ? 0 : -DUR / 2;
  const K = far ? 'url(#skinD)' : 'url(#skin)'; const E = edge(far ? '#4f3221' : '#6b4329');
  const fist = `<g transform="translate(0 24)">
    <path d="M-5 -2Q-6 5 -2 8Q3 9 6 6Q7 1 5 -2Z" fill="${K}" ${E}/>
    <path d="M5 0Q7 3 5 5" fill="none" stroke="#6b4329" stroke-width=".9"/>
    <path d="M-2 1.5h5M-2 4h5" stroke="#6b4329" stroke-width=".7" opacity=".7"/></g>`;
  const fore = `<circle r="4.9" fill="${K}" ${E}/><path d="M-4.8 -1C-6 8 -4.6 17 -3.6 24L3.6 24C4.6 16 6 8 5 -1Z" fill="${K}" ${E}/>${fist}`;
  const elbow = joint(animated, ARM.elbow, s.elbow, b, fore);
  const upperSkin = `<path d="M-6.5 -2C-7.5 10 -6 20 -4.8 28L4.8 28C6 20 7.5 10 6.5 -2Z" fill="${K}" ${E}/>`;
  const sleeve = `<path d="M-9.5 -4Q-11 7 -8.5 15.5Q0 17.5 8.5 15.5Q11 6 9 -4Q0 -10 -9.5 -4Z" fill="url(#flor)" ${edge('#132a6e')}/>
    <path d="M-9.5 -4Q-11 7 -8.5 15.5Q0 17.5 8.5 15.5Q11 6 9 -4Q0 -10 -9.5 -4Z" fill="url(#shade)"/>
    <path d="M-8 13q8 3 16 0" fill="none" stroke="#132a6e" stroke-width=".9" opacity=".7"/>`;
  return joint(animated, ARM.upper, s.upper, b, `${upperSkin}${sleeve}<g transform="translate(0 27)">${elbow}</g>`);
}

// ---------------------------------------------------------------- tronco, cabeça e chapéu
function torso() {
  const body = 'M-14 6Q-18 -26 -11 -55Q0 -70 20 -62Q29 -46 21 -24Q16 -10 15 7Q0 12 -14 6Z';
  return `
    <path d="${body}" fill="url(#flor)" ${edge('#132a6e')}/>
    <path d="${body}" fill="url(#shade)"/>
    <path d="M-10 -44Q-4 -40 -8 -30M-2 -14Q4 -20 10 -16M2 -36Q6 -30 4 -24" fill="none" stroke="#0e1f55" stroke-width="1.1" opacity=".55"/>
    <path d="M17.5 -59Q13 -30 10.4 6" fill="none" stroke="#132a6e" stroke-width="1.1"/>
    <g fill="#efe9dc" stroke="#7a7466" stroke-width=".6"><circle cx="16" cy="-46" r="1.25"/><circle cx="14.4" cy="-32" r="1.25"/><circle cx="12.8" cy="-18" r="1.25"/><circle cx="11.4" cy="-5" r="1.25"/></g>
    <path d="M5 -65l7 10 6.6-10" fill="url(#flor)" ${edge('#132a6e')}/>
    <path d="M-15 4Q0 9 16 6L15.4 9.6Q0 12.6 -15 7.6Z" fill="#3b2a1c" ${edge('#22170f')}/>
    <rect x="6" y="5.4" width="5" height="4.2" rx=".8" fill="#c9a24a" stroke="#7a5f22" stroke-width=".6"/>`;
}

function head() {
  const face = 'M11 -99C17 -107 31 -106 34 -96L34.6 -91L38.6 -86.4C39.2 -85.4 38.6 -84.6 37.6 -84.4L35.2 -84C35.8 -81.6 35 -79.8 33.2 -79.2C33.8 -76.4 32 -73.2 28.4 -72.4C22 -71 14.6 -74.2 11.2 -80.4C7.2 -87.2 6.6 -94.4 11 -99Z';
  return `
    <path d="M12 -78L19 -62L10 -60L7 -74Z" fill="url(#skinD)" ${edge('#4f3221')}/>
    <path d="M9 -96c-3.4 4-3.6 11 .6 15.6 1-6 3-10 7.4-12.4z" fill="#241913"/>
    <path d="${face}" fill="url(#face)" ${edge('#5d3a24')}/>
    <path d="M24 -84Q28 -80 31 -82" fill="none" stroke="#8a5a3a" stroke-width="1.2" opacity=".6"/>
    <path d="M12 -97c4-4 12-6 20-4l1.4 6.4c-8-2-15.4-1-21.4 2z" fill="#000" opacity=".25"/>
    <path d="M14 -83c3 5 8 8 14 8" fill="none" stroke="#3a2416" stroke-width="2.4" opacity=".35" stroke-linecap="round"/>
    <ellipse cx="16.6" cy="-87" rx="3.3" ry="4.6" fill="url(#skinD)" ${edge('#4f3221')}/>
    <path d="M16 -89q1.6 2 0 4" fill="none" stroke="#4f3221" stroke-width=".8"/>
    <path d="M24.6 -94.4q3.6-1.6 7 .2" fill="none" stroke="#241913" stroke-width="1.6" stroke-linecap="round"/>
    <path d="M28 -89.8q1.4-1 2.8 0q-1.4 1.2-2.8 0z" fill="#1c1410"/>
    <rect x="25.2" y="-92.6" width="8.6" height="6" rx="1.8" fill="url(#lens)" stroke="#121015" stroke-width="1.3"/>
    <path d="M26.4 -91.6l2.6 3" stroke="#ffffff" stroke-width=".8" opacity=".7"/>
    <path d="M25.2 -90L18 -88.8" stroke="#121015" stroke-width="1.2" stroke-linecap="round"/>
    <path d="M30.2 -78.6q2.4 1.2 4.6-.4" fill="none" stroke="#7a3f2c" stroke-width="1.2" stroke-linecap="round"/>
    <path d="M27.4 -76.2c1.6 2.8 5.2 3 6.6.4-.2 3.6-5 5.2-6.6-.4z" fill="#241913" opacity=".9"/>
    <path d="M14 -79c1 2 3 4 5 5" fill="none" stroke="#241913" stroke-width="1.2" stroke-dasharray="1 1.4" opacity=".6"/>
    <g transform="rotate(-9 20 -99)">
      <ellipse cx="20" cy="-98" rx="27" ry="6.2" fill="url(#brim)" ${edge('#6e5226')}/>
      <ellipse cx="20" cy="-98" rx="27" ry="6.2" fill="url(#palha)" opacity=".55"/>
      <path d="M8 -99c0-10 5-15 12.5-15S33 -109 33 -100c-7 3.4-18 3.4-25 1z" fill="url(#palha)" ${edge('#6e5226')}/>
      <path d="M8 -99c0-10 5-15 12.5-15S33 -109 33 -100c-7 3.4-18 3.4-25 1z" fill="url(#shade)"/>
      <path d="M8.3 -102c7 2.2 17 2.2 24.4-.4" fill="none" stroke="#3e2615" stroke-width="2.8"/>
      <path d="M-5 -96.6q25 5.4 50 0" fill="none" stroke="#000" stroke-width="1.6" opacity=".18"/>
    </g>`;
}

function figure(animated) {
  const body = `<g transform="translate(10 -59)">${arm(animated, true)}</g>${leg(animated, true)}${torso()}${leg(animated, false)}${head()}<g transform="translate(15 -57)">${arm(animated, false)}</g>`;
  const bob = animated ? `<animateTransform attributeName="transform" type="translate" additive="sum" dur="${DUR}s" repeatCount="indefinite" calcMode="spline" keyTimes="0;0.25;0.5;0.75;1" keySplines="${splines(4)}" values="0 0;0 -5;0 0;0 -5;0 0"/>` : '';
  return `<g transform="translate(122 132)"><g>${bob}<g transform="rotate(8)">${body}</g></g></g>`;
}

function defs() {
  const lg = (id, stops, x2 = 1, y2 = 0) => `<linearGradient id="${id}" x1="0" y1="0" x2="${x2}" y2="${y2}">${stops.map(([o, c, a = 1]) => `<stop offset="${o}" stop-color="${c}" stop-opacity="${a}"/>`).join('')}</linearGradient>`;
  const flower = (fill, k = 1) => `<g transform="scale(${k})"><g fill="${fill}"><ellipse cy="-3" rx="2" ry="2.8"/><ellipse cx="2.9" cy="-.9" rx="2" ry="2.8" transform="rotate(72 2.9 -.9)"/><ellipse cx="1.8" cy="2.4" rx="2" ry="2.8" transform="rotate(144 1.8 2.4)"/><ellipse cx="-1.8" cy="2.4" rx="2" ry="2.8" transform="rotate(216 -1.8 2.4)"/><ellipse cx="-2.9" cy="-.9" rx="2" ry="2.8" transform="rotate(288 -2.9 -.9)"/></g><circle r="1.1" fill="#ffd34d"/><path d="M0 0l1.6 -2.4" stroke="#c0392b" stroke-width=".5"/></g>`;
  return `<defs>
    <pattern id="flor" width="20" height="20" patternUnits="userSpaceOnUse" patternTransform="rotate(-14)">
      <rect width="20" height="20" fill="#22429e"/>
      <g transform="translate(6 6)">${flower('#f07aa2')}</g>
      <path d="M11 13c3-3 6-3 7.4 0-3 1.2-4.4 2-7.4 0zM2 16c2-2 4-2 5 0-2 1-3 1.4-5 0z" fill="#2f9152"/>
      <g transform="translate(16 17)">${flower('#de5070', 0.55)}</g>
    </pattern>
    <pattern id="palha" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(20)">
      <rect width="4" height="4" fill="#e1be78"/><path d="M0 2h4" stroke="#c39a52" stroke-width="1"/><path d="M2 0v4" stroke="#b38946" stroke-width=".6"/>
    </pattern>
    <pattern id="mesh" width="2.4" height="2.4" patternUnits="userSpaceOnUse"><circle cx="1.2" cy="1.2" r=".45" fill="#7d8794"/></pattern>
    ${lg('skin', [[0, '#cf9468'], [0.5, '#b07a52'], [1, '#86573a']])}
    ${lg('skinD', [[0, '#9f6b47'], [1, '#6e4630']])}
    ${lg('face', [[0, '#94623f'], [0.55, '#b98259'], [1, '#d29c72']])}
    ${lg('jeans', [[0, '#6d95c8'], [0.5, '#46699c'], [1, '#2a4770']])}
    ${lg('jeansD', [[0, '#39598a'], [1, '#203658']])}
    ${lg('upper', [[0, '#f5f7fa'], [0.6, '#d7dde4'], [1, '#aab3be']], 0, 1)}
    ${lg('upperD', [[0, '#c9d0d8'], [1, '#8d96a2']], 0, 1)}
    ${lg('foam', [[0, '#ffffff'], [1, '#dfe4ea']], 0, 1)}
    ${lg('foamD', [[0, '#d7dce2'], [1, '#aeb6bf']], 0, 1)}
    ${lg('brim', [[0, '#f0d08c'], [0.6, '#d6ad66'], [1, '#a17a3d']], 0, 1)}
    ${lg('lens', [[0, '#e6f4fb', 0.45], [1, '#9cc4d6', 0.25]], 1, 1)}
    ${lg('shade', [[0, '#ffffff', 0.14], [0.45, '#ffffff', 0], [1, '#000000', 0.34]])}
  </defs>`;
}

function svg(animated) {
  const shadow = animated
    ? `<ellipse cx="128" cy="244" rx="50" ry="5.6" fill="#000" opacity=".3"><animate attributeName="rx" dur="${DUR}s" repeatCount="indefinite" values="50;42;50;42;50"/></ellipse>`
    : '<ellipse cx="128" cy="244" rx="50" ry="5.6" fill="#000" opacity=".3"/>';
  const blink = (d, w, begin) => `<path d="${d}" stroke-width="${w}">${animated ? `<animate attributeName="opacity" dur="${DUR}s" begin="${begin}s" repeatCount="indefinite" values="1;.35;1"/>` : ''}</path>`;
  const lines = `<g stroke="#f2b705" stroke-linecap="round" opacity=".7">${blink('M24 112h32', 4, 0)}${blink('M12 138h30', 3.4, -0.2)}${blink('M26 164h20', 3, -0.4)}</g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 260 260">
  <!-- Avatar do corredor paraense (ilustração própria, genérica): chapéu de palha, óculos, camisa florida, jeans e tênis de corrida. Gerado por scripts/gen-corredor.js -->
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
