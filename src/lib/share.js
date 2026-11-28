'use strict';
// Divulgação: prévia de compartilhamento (Open Graph), links rápidos com contagem de cliques e banners.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../db');
const config = require('../config');
const { UserError } = require('./util');

const DEFAULT_IMAGE = { image: `${config.baseUrl}/static/img/og-default.png`, imageWidth: 1200, imageHeight: 630 };
const abs = (p) => (/^https?:\/\//.test(p) ? p : `${config.baseUrl}${p.startsWith('/') ? '' : '/'}${p}`);

/** Texto curto: o de divulgação ou o começo da descrição, cortado em palavra inteira. */
function shortText(ev, max = 200) {
  if (ev.share_text?.trim()) return ev.share_text.trim().slice(0, max);
  const d = String(ev.description || '').replace(/\s+/g, ' ').trim();
  if (d.length <= max) return d;
  const cut = d.slice(0, max - 1); const sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[,.;:!?-]+$/, '')}…`;
}
/** Largura/altura reais lidas do cabeçalho PNG (IHDR) ou JPEG (SOF); null se não der para saber. */
const sizeCache = new Map();
function imageSize(rel) {
  if (sizeCache.has(rel)) return sizeCache.get(rel);
  let out = null;
  try {
    const b = fs.readFileSync(path.join(config.publicUploadDir, rel));
    if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) out = { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
    else if (b[0] === 0xff && b[1] === 0xd8) {
      for (let i = 2; i + 9 < b.length;) {
        if (b[i] !== 0xff) { i++; continue; }
        const m = b[i + 1]; const len = b.readUInt16BE(i + 2);
        if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) { out = { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) }; break; }
        i += 2 + len;
      }
    }
  } catch { out = null; }
  if (out && !(out.w > 0 && out.h > 0)) out = null;
  sizeCache.set(rel, out);
  return out;
}
/** Imagem da prévia: banner de compartilhamento > capa (exceto WebP, mal exibido no WhatsApp) > padrão da plataforma. */
function eventImage(ev) {
  if (ev.share_banner_path) { const s = imageSize(ev.share_banner_path); return { image: abs(`/media/${ev.share_banner_path}`), ...(s ? { imageWidth: s.w, imageHeight: s.h } : {}) }; }
  if (ev.cover_path && !/.webp$/i.test(ev.cover_path)) { const s = imageSize(ev.cover_path); return { image: abs(`/media/${ev.cover_path}`), ...(s ? { imageWidth: s.w, imageHeight: s.h } : {}) }; }
  return DEFAULT_IMAGE;
}
/** Opções de page() para as páginas públicas do evento. */
const eventMeta = (ev, path = `/e/${ev.slug}`) => ({ description: shortText(ev), url: abs(path), ...eventImage(ev) });

// Código curto: base62 sem caracteres confundíveis (0/O/o, 1/l/I)
const ALPHABET = '23456789abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ';
function newCode(len = 7) { const b = crypto.randomBytes(len); return Array.from(b, (x) => ALPHABET[x % ALPHABET.length]).join(''); }
async function uniqueCode() { for (let i = 0; i < 20; i++) { const c = newCode(); if (!await db.one('SELECT 1 FROM share_links WHERE code=?', c)) return c; } throw new Error('Não foi possível gerar código curto.'); }

const shortUrl = (link) => `${config.baseUrl}/l/${link.code}`;
const clean = (v, max = 80) => { const s = String(v ?? '').trim().slice(0, max); return s || null; };
const utm = (v) => { const s = clean(v, 60); if (s && !/^[\w.\-+ ]+$/.test(s)) throw new UserError('Parâmetros UTM aceitam letras, números, ponto, hífen e sublinhado.'); return s; };

async function createLink(ev, b, userId, { isDefault = false } = {}) {
  const label = clean(b.label, 60);
  if (!label) throw new UserError('Dê um nome ao link (ex.: Instagram).');
  const destination = b.destination === 'registration' ? 'registration' : 'event';
  let coupon = clean(b.coupon_code, 40);
  if (coupon) {
    const c = await db.one('SELECT code FROM coupons WHERE event_id=? AND code=? AND active=1', ev.id, coupon);
    if (!c) throw new UserError(`O cupom ${coupon} não existe ou está inativo neste evento.`);
    coupon = c.code;
  }
  const r = await db.run('INSERT INTO share_links(event_id,code,label,destination,coupon_code,utm_source,utm_medium,utm_campaign,is_default,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ev.id, await uniqueCode(), label, destination, coupon, utm(b.utm_source), utm(b.utm_medium), utm(b.utm_campaign), isDefault ? 1 : 0, userId || null);
  return await db.one('SELECT * FROM share_links WHERE id=?', Number(r.lastInsertRowid));
}
/** Link padrão do evento (criado na primeira vez em que é pedido). */
async function defaultLink(ev, userId) {
  const cur = await db.one('SELECT * FROM share_links WHERE event_id=? AND is_default=1 ORDER BY id LIMIT 1', ev.id);
  if (cur) return cur;
  return await db.tx(async () => (await db.one('SELECT * FROM share_links WHERE event_id=? AND is_default=1 ORDER BY id LIMIT 1', ev.id))
    || createLink(ev, { label: 'Link padrão do evento', utm_source: 'compartilhamento', utm_medium: 'link' }, userId, { isDefault: true }));
}

/** Caminho interno de destino com cupom e UTM. */
function destinationPath(link, ev) {
  const q = new URLSearchParams();
  if (link.coupon_code) q.set('cupom', link.coupon_code);
  for (const k of ['utm_source', 'utm_medium', 'utm_campaign']) if (link[k]) q.set(k, link[k]);
  const s = q.toString();
  return `/e/${ev.slug}${link.destination === 'registration' ? '/inscricao' : ''}${s ? `?${s}` : ''}`;
}

const BOT_RE = /bot\b|bot\/|crawler|spider|preview|facebookexternalhit|facebookcatalog|whatsapp|twitterbot|telegrambot|linkedinbot|slackbot|slack-imgproxy|discordbot|googlebot|google-inspectiontool|bingbot|yandex|baiduspider|duckduckbot|applebot|pinterest|skypeuripreview|embedly|vkshare|redditbot|headless|curl\/|wget\/|python-requests|node-fetch|axios\//i;
const isBot = (ua) => !ua || BOT_RE.test(ua);

/** Links para compartilhar já com texto e endereço. */
function shareTargets(url, title, text) {
  const msg = `${title}${text ? ` — ${text}` : ''}`;
  const e = encodeURIComponent;
  return [
    ['whatsapp', 'WhatsApp', `https://wa.me/?text=${e(`${msg}\n${url}`)}`],
    ['telegram', 'Telegram', `https://t.me/share/url?url=${e(url)}&text=${e(msg)}`],
    ['facebook', 'Facebook', `https://www.facebook.com/sharer/sharer.php?u=${e(url)}`],
    ['x', 'X (Twitter)', `https://twitter.com/intent/tweet?text=${e(title)}&url=${e(url)}`],
    ['linkedin', 'LinkedIn', `https://www.linkedin.com/sharing/share-offsite/?url=${e(url)}`],
    ['email', 'E-mail', `mailto:?subject=${e(title)}&body=${e(`${msg}\n\n${url}`)}`],
  ];
}

/** Link interno ("/caminho") ou https://; o resto é recusado. */
function safeLink(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  if (/^\/(?![/\\])[^\s]*$/.test(s) || /^https:\/\/[^\s/]+\.[^\s]+$/i.test(s)) return s.slice(0, 500);
  throw new UserError('Link inválido: use um caminho interno começando com "/" (ex.: /eventos) ou um endereço https://.');
}

module.exports = { shortText, eventImage, eventMeta, DEFAULT_IMAGE, abs, newCode, uniqueCode, shortUrl, createLink, defaultLink, destinationPath, isBot, shareTargets, safeLink, ALPHABET };
