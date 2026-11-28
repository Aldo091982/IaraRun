'use strict';
/**
 * Vídeos do YouTube nos eventos (integração "YouTube" em Administração › Integrações).
 *
 * - parseId aceita youtube.com/watch?v=, youtu.be/, /shorts/, /embed/ e /live/ (e o ID puro).
 * - Com chave da YouTube Data API v3, verify() confere se o vídeo existe e é público e traz o título.
 *   Sem chave, o vídeo é aceito pelo ID, sem conferência (a tela avisa).
 * - A chave fica só no servidor; nunca vai para o navegador.
 * - O resultado do último teste (ou uso) da chave fica guardado (settings "youtube:key_check", com uma
 *   impressão digital da chave, nunca a chave): a tela só diz "conferida" depois de um sucesso real.
 */
const crypto = require('node:crypto');
const config = require('../config');
const db = require('../db');
const { nowIso } = require('./util');

// Aviso ao organizador quando o vídeo não pôde ser conferido (o motivo técnico vai só para a auditoria)
const NOT_CHECKED = 'Não conseguimos conferir automaticamente: confira no YouTube se ele está público ou não listado.';
const keyFp = (k) => crypto.createHash('sha256').update(`youtube:${k}`).digest('hex').slice(0, 16);
let lastCheck = null;
/** Último resultado conhecido da chave atual: { ok, at, reason } ou null (nunca testada). */
function keyCheck() { return lastCheck && config.youtube.apiKey && lastCheck.fp === keyFp(config.youtube.apiKey) ? lastCheck : null; }
async function loadKeyCheck() { try { lastCheck = await db.setting('youtube:key_check', null); } catch { /* mantém o da memória */ } }
async function recordKeyCheck(ok, reason = null) {
  const prev = keyCheck();
  if (prev && prev.ok === ok && ok) return; // sucesso repetido: não grava a cada vídeo
  lastCheck = { fp: keyFp(config.youtube.apiKey), ok, reason, at: nowIso() };
  try { await db.setSetting('youtube:key_check', lastCheck); } catch (e) { console.error('[youtube] situação da chave', e.message); }
}

const MAX_VIDEOS = 5;
const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com', 'youtu.be', 'www.youtu.be']);

let defaultFetch = null;
/** Para testes: injeta um fetch falso (null volta ao fetch global). */
function setFetch(fn) { defaultFetch = fn; }

const enabled = () => config.youtube.enabled === 'on';
const hasKey = () => !!config.youtube.apiKey;

/** Extrai o ID de 11 caracteres de um endereço do YouTube; null se não for reconhecido. */
function parseId(input) {
  const s = String(input || '').trim();
  if (ID_RE.test(s)) return s;
  let u;
  try { u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`); } catch { return null; }
  if (!['http:', 'https:'].includes(u.protocol) || !HOSTS.has(u.hostname.toLowerCase())) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const parts = u.pathname.split('/').filter(Boolean);
  let id = null;
  if (host === 'youtu.be') id = parts[0];
  else if (u.pathname === '/watch') id = u.searchParams.get('v');
  else if (['shorts', 'embed', 'live', 'v'].includes(parts[0])) id = parts[1];
  // /embed/videoseries?list=… é uma playlist (o nome tem 11 caracteres, mas não é um vídeo)
  if (id === 'videoseries') id = u.searchParams.get('v');
  return id && ID_RE.test(id) ? id : null;
}

const thumb = (id) => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
const watchUrl = (id) => `https://www.youtube.com/watch?v=${id}`;
const embedUrl = (id) => `https://www.youtube-nocookie.com/embed/${id}?autoplay=1`;

async function callApi(id, key, { fetchImpl, timeoutMs = 8000 } = {}) {
  const doFetch = fetchImpl || defaultFetch || globalThis.fetch;
  const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,status&id=${encodeURIComponent(id)}&key=${encodeURIComponent(key)}`;
  const res = await doFetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
  let j = null; try { j = await res.json(); } catch { /* corpo inválido */ }
  return { res, j };
}

/**
 * Confere o vídeo. Retorna:
 *  { ok: true, verified: true, title }               -> conferido pela API
 *  { ok: true, verified: false, warning, reason }    -> sem chave, chave recusada ou API indisponível: aceito sem
 *                                                       conferência (warning é para o organizador; reason, para a auditoria)
 *  { ok: false, message }                            -> não existe, não é público ou incorporação bloqueada
 */
async function verify(id, opts = {}) {
  if (!ID_RE.test(String(id || ''))) return { ok: false, message: 'Endereço do YouTube inválido.' };
  const key = config.youtube.apiKey;
  const unchecked = (reason) => ({ ok: true, verified: false, warning: NOT_CHECKED, reason });
  if (!key) return unchecked('no_key');
  try {
    const { res, j } = await callApi(id, key, opts);
    if (res.status === 400 || res.status === 403) { await recordKeyCheck(false, j?.error?.errors?.[0]?.reason || `HTTP ${res.status}`); return unchecked('key_refused'); }
    if (!res.ok || !j) return unchecked('api_unavailable');
    await recordKeyCheck(true);
    const item = (j.items || [])[0];
    if (!item) return { ok: false, message: 'Vídeo não encontrado no YouTube. Confira o endereço.' };
    if (item.status?.privacyStatus === 'private') return { ok: false, message: 'Este vídeo é privado no YouTube. Torne-o público ou não listado.' };
    if (item.status?.embeddable === false) return { ok: false, message: 'O dono deste vídeo não permite exibi-lo em outros sites.' };
    return { ok: true, verified: true, title: String(item.snippet?.title || '').slice(0, 100) };
  } catch {
    return unchecked('api_unavailable');
  }
}

/** Botão "Testar chave": lança erro com mensagem amigável se a chave não funcionar. */
async function testKey(opts = {}) {
  const key = config.youtube.apiKey;
  if (!key) throw new Error('Informe e salve a chave da YouTube Data API v3 antes de testar.');
  let out;
  try { out = await callApi('dQw4w9WgXcQ', key, opts); } catch { throw new Error('O YouTube não respondeu. Tente novamente.'); }
  const { res, j } = out;
  if (res.ok && j && Array.isArray(j.items)) { await recordKeyCheck(true); return true; }
  const reason = j?.error?.errors?.[0]?.reason || j?.error?.status || `HTTP ${res.status}`;
  await recordKeyCheck(false, String(reason).slice(0, 80));
  throw new Error(`Chave recusada pelo YouTube (${String(reason).slice(0, 80)}). Confira se a YouTube Data API v3 está ativada para ela.`);
}

module.exports = { MAX_VIDEOS, NOT_CHECKED, parseId, verify, testKey, enabled, hasKey, thumb, watchUrl, embedUrl, setFetch, keyCheck, loadKeyCheck };
