'use strict';
/**
 * Gera o corredor paraense (ilustração própria) em duas versões:
 *  - public/img/para/corredor-anim.svg: passada de corrida em loop (SMIL), corpo subindo e descendo;
 *  - public/img/para/corredor.svg: pose parada (para quem prefere menos movimento e para os ícones).
 * Esqueleto articulado: ombro/cotovelo, quadril/joelho/tornozelo. Uso: node scripts/gen-corredor.js
 */
const fs = require('fs');
const path = require('path');

const DUR = 0.72; // segundos por ciclo (duas passadas)
const C = { skin: '#b07a52', skinD: '#956543', jeans: '#4a73a8', jeansD: '#335684', shirt: '#2446a8', outline: '#14101c' };

// Ângulos (graus) ao longo do ciclo. Positivo = gira no sentido horário (membro vai para trás; o corredor olha para a direita).
const KT = '0;0.2;0.45;0.55;0.8;1';
const LEG = { thigh: [-48, -22, 22, 34, -8, -48], knee: [14, 6, 18, 96, 112, 14], ankle: [24, 16, -25, -85, -74, 24] };
const ARM = { upper: [38, 22, -28, -40, 6, 38], elbow: [-72, -82, -100, -96, -80, -72] };
const STATIC = { near: { thigh: -40, knee: 16, ankle: 19, upper: 34, elbow: -76 }, far: { thigh: 30, knee: 100, ankle: -85, upper: -36, elbow: -98 } };

const anim = (values, begin) => `<animateTransform attributeName="transform" type="rotate" additive="sum" dur="${DUR}s" begin="${begin}s" repeatCount="indefinite" calcMode="spline" keyTimes="${KT}" keySplines="${Array(5).fill('.45 0 .55 1').join(';')}" values="${values.join(';')}"/>`;
const rot = (animated, values, staticDeg, begin) => (animated ? anim(values, begin) : '') + '';
const g = (animated, values, staticDeg, begin, inner, extra = '') => animated
  ? `<g${extra}>${anim(values, begin)}${inner}</g>`
  : `<g${extra} transform="rotate(${staticDeg})">${inner}</g>`;

function leg(animated, far) {
  const s = far ? STATIC.far : STATIC.near; const b = far ? -DUR / 2 : 0;
  const jeans = far ? C.jeansD : C.jeans;
  const shoe = `<path d="M-6 -5c3-4 13-5 20-1 5 2 9 5 9 9v2h-31c-2 0-2-6 2-10z" fill="#f6f6f4" stroke="${C.outline}" stroke-width="2.4" stroke-linejoin="round"/><path d="M-8 5h33" stroke="${C.outline}" stroke-width="3.4" stroke-linecap="round"/><path d="M2 -3l9 3" stroke="#f2b705" stroke-width="3" stroke-linecap="round"/>`;
  const foot = g(animated, LEG.ankle, s.ankle, b, shoe);
  const shin = `<path d="M0 0L0 44" stroke="${jeans}" stroke-width="15" stroke-linecap="round"/><path d="M-5 38h10" stroke="${far ? '#2a456b' : '#3b6190'}" stroke-width="5" stroke-linecap="round"/><g transform="translate(0 46)">${foot}</g>`;
  const knee = g(animated, LEG.knee, s.knee, b, shin);
  const thigh = `<path d="M0 0L0 48" stroke="${jeans}" stroke-width="19" stroke-linecap="round"/><path d="M3 8L3 40" stroke="${far ? '#2a456b' : '#5d86ba'}" stroke-width="2" stroke-linecap="round" opacity=".7"/><g transform="translate(0 48)">${knee}</g>`;
  return g(animated, LEG.thigh, s.thigh, b, thigh);
}
function arm(animated, far) {
  // o braço de cada lado balança oposto à perna do mesmo lado
  const s = far ? STATIC.near : STATIC.far; const b = far ? 0 : -DUR / 2;
  const skin = far ? C.skinD : C.skin;
  const fore = `<path d="M0 0L0 25" stroke="${skin}" stroke-width="9" stroke-linecap="round"/><circle cx="0" cy="27" r="5.6" fill="${skin}"/>`;
  const elbow = g(animated, ARM.elbow, s.elbow, b, fore);
  const upper = `<path d="M0 0L0 28" stroke="${skin}" stroke-width="10" stroke-linecap="round"/><path d="M0 0L0 13" stroke="${C.outline}" stroke-width="17" stroke-linecap="round"/><path d="M0 0L0 13" stroke="url(#flor)" stroke-width="14" stroke-linecap="round"/><g transform="translate(0 28)">${elbow}</g>`;
  return g(animated, ARM.upper, s.upper, b, upper);
}

function figure(animated) {
  const torso = `
    <path d="M-13 4 L13 6 L24 -58 Q14 -68 -3 -62 Q-12 -30 -13 4z" fill="url(#flor)" stroke="${C.outline}" stroke-width="2.4" stroke-linejoin="round"/>
    <path d="M6 -63 Q12 -64 16 -61 L8 4 Q4 5 0 4z" fill="#eef1f4"/>
    <path d="M5 -40 Q9 -39 13 -41 L10 -20 Q7 -19 3 -20z" fill="#2a2f38" opacity=".85"/>
    <path d="M5 -63l3 14-8-3z M17 -60l-5 13 9-4z" fill="url(#flor)" stroke="${C.outline}" stroke-width="1.8" stroke-linejoin="round"/>
    <path d="M-14 2 L14 4" stroke="#3a2a1a" stroke-width="5" stroke-linecap="round"/>`;
  const head = `
    <path d="M14 -64 L18 -74" stroke="${C.skin}" stroke-width="10" stroke-linecap="round"/>
    <path d="M10 -88c0-8 6-13 13-13 8 0 13 6 13 13 0 2-1 4 0 5l3 3c1 1 0 2-1 2l-2 1c0 5-5 9-11 9-9 0-15-8-15-20z" fill="${C.skin}"/>
    <ellipse cx="15" cy="-86" rx="3.2" ry="4.6" fill="${C.skinD}"/>
    <path d="M9 -92c1-6 7-10 14-10" fill="none" stroke="#2a1d16" stroke-width="4.5" stroke-linecap="round"/>
    <path d="M28 -74c2 2 5 2 7 0-1 4-6 5-7 0z" fill="#2a1d16"/>
    <path d="M29 -79c2 1 4 1 6-1" fill="none" stroke="#5a3424" stroke-width="1.6" stroke-linecap="round"/>
    <rect x="24" y="-92" width="9" height="6.5" rx="2" fill="#d9eef7" fill-opacity=".35" stroke="${C.outline}" stroke-width="2"/>
    <path d="M24 -89l-8-1" stroke="${C.outline}" stroke-width="1.8" stroke-linecap="round"/>
    <circle cx="30" cy="-89" r="1.1" fill="${C.outline}"/>
    <g transform="rotate(-9 20 -99)">
      <ellipse cx="20" cy="-98" rx="25" ry="5.6" fill="url(#palha)" stroke="#8a6a32" stroke-width="1.8"/>
      <path d="M8 -99c0-9 5-14 12-14s12 5 12 13c-7 3-17 3-24 1z" fill="url(#palha)" stroke="#8a6a32" stroke-width="1.8"/>
      <path d="M8.3 -101.5c7 2 17 2 23.4-.4" fill="none" stroke="#4a2e1a" stroke-width="3.2"/>
    </g>`;
  const body = `${arm(animated, true)}${leg(animated, true)}${torso}${leg(animated, false)}${head}<g transform="translate(14 -58)">${arm(animated, false)}</g>`;
  // o braço de trás nasce no ombro também
  const bodyFixed = body.replace(arm(animated, true), `<g transform="translate(10 -60)">${arm(animated, true)}</g>`);
  const bob = animated ? `<animateTransform attributeName="transform" type="translate" additive="sum" dur="${DUR}s" repeatCount="indefinite" calcMode="spline" keyTimes="0;0.25;0.5;0.75;1" keySplines="${Array(4).fill('.45 0 .55 1').join(';')}" values="0 0;0 -5;0 0;0 -5;0 0"/>` : '';
  return `<g transform="translate(122 132)"><g>${bob}<g transform="rotate(8)">${bodyFixed}</g></g></g>`;
}

function svg(animated) {
  const shadow = animated
    ? `<ellipse cx="128" cy="242" rx="52" ry="6" fill="#000" opacity=".28"><animate attributeName="rx" dur="${DUR}s" repeatCount="indefinite" values="52;44;52;44;52"/></ellipse>`
    : '<ellipse cx="128" cy="242" rx="52" ry="6" fill="#000" opacity=".28"/>';
  const lines = animated
    ? `<g stroke="#f2b705" stroke-linecap="round" opacity=".85"><path d="M20 110h40" stroke-width="6"><animate attributeName="opacity" dur="${DUR}s" repeatCount="indefinite" values="1;.4;1"/></path><path d="M8 136h38" stroke-width="5"><animate attributeName="opacity" dur="${DUR}s" begin="-0.2s" repeatCount="indefinite" values="1;.4;1"/></path><path d="M22 162h28" stroke-width="4"><animate attributeName="opacity" dur="${DUR}s" begin="-0.4s" repeatCount="indefinite" values="1;.4;1"/></path></g>`
    : '<g stroke="#f2b705" stroke-linecap="round" opacity=".85"><path d="M20 110h40" stroke-width="6"/><path d="M8 136h38" stroke-width="5"/><path d="M22 162h28" stroke-width="4"/></g>';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 260 260">
  <!-- Corredor paraense (ilustração própria, genérica): chapéu de palha, óculos, camisa florida e jeans. Gerado por scripts/gen-corredor.js -->
  <defs>
    <pattern id="flor" width="22" height="22" patternUnits="userSpaceOnUse" patternTransform="rotate(-12)">
      <rect width="22" height="22" fill="${C.shirt}"/>
      <g transform="translate(7 7)"><g fill="#f27fa5"><circle cy="-3" r="2.5"/><circle cx="2.9" cy="-.9" r="2.5"/><circle cx="1.8" cy="2.5" r="2.5"/><circle cx="-1.8" cy="2.5" r="2.5"/><circle cx="-2.9" cy="-.9" r="2.5"/></g><circle r="1.3" fill="#ffd34d"/></g>
      <path d="M14 14c3-3 7-3 8 0-3 1-5 2-8 0z" fill="#3fa35c"/>
      <g transform="translate(17 19) scale(.6)"><g fill="#e2566f"><circle cy="-3" r="2.5"/><circle cx="2.9" cy="-.9" r="2.5"/><circle cx="1.8" cy="2.5" r="2.5"/><circle cx="-1.8" cy="2.5" r="2.5"/><circle cx="-2.9" cy="-.9" r="2.5"/></g></g>
    </pattern>
    <pattern id="palha" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(20)">
      <rect width="5" height="5" fill="#e0bb72"/><path d="M0 2.5h5" stroke="#c49a4f" stroke-width="1.2"/><path d="M2.5 0v5" stroke="#b88d45" stroke-width=".8"/>
    </pattern>
  </defs>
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
