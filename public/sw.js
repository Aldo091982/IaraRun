/* Service worker do app instalável.
 * - Arquivos estáticos (CSS, JS, ícones, fontes): cache primeiro, atualizado em segundo plano.
 * - Páginas: sempre da rede (dados de inscrição e pagamento precisam estar atualizados);
 *   sem conexão, mostra a página "sem internet".
 * - Exceção: as páginas de ingresso (/minha-conta/ingressos e /minha-conta/ingressos/<id>) vão para um cache
 *   próprio (TICKETS) para abrir sem internet no dia do evento. Rede primeiro; a cópia salva é usada sem conexão,
 *   quando a rede demora mais de NET_WAIT_MS (sinal fraco no local da retirada) ou quando o servidor responde com
 *   erro 5xx (atualização, proxy). A rede continua em segundo plano e atualiza a cópia.
 *   Só entram respostas 200 de navegação deste site que o servidor marcou com o cabeçalho X-Ticket-Offline
 *   e com a dona (X-Ticket-Owner, marca opaca da conta). Ao sair ou entrar com outra conta, o cache é apagado
 *   (mensagem "clear-tickets" ou limpeza feita pela própria página, em public/js/app.js). Se a conta perde o acesso
 *   ao ingresso (403/404/410, ex.: transferência de titularidade), a cópia daquele ingresso é apagada.
 * - A cópia salva leva a marca data-offline-copy no <body>: o CSS esconde o que precisa de internet (formulários,
 *   comprovante, envio) e mostra o aviso "abra com internet".
 * - Nada de formulários, login, pagamentos, arquivos privados ou outras páginas da conta vai para o cache.
 */
const VERSION = '__VERSION__';
const STATIC = `static-${VERSION}`;
const TICKETS = 'ingressos-v1';
const OWNER_KEY = '/__ingressos-dono__';
const TICKET_PATH = /^\/minha-conta\/ingressos(?:\/\d+)?\/?$/;
const TICKET_DETAIL = /^\/minha-conta\/ingressos\/\d+$/;
const TICKET_LIST = '/minha-conta/ingressos';
const MAX_TICKETS = 30;
const NET_WAIT_MS = 3500; // com cópia salva, espera a rede no máximo isso antes de mostrar a cópia
const GONE = [403, 404, 410]; // a conta não vê mais o ingresso: a cópia é apagada
const OFFLINE_URL = '/offline';
const PRECACHE = [OFFLINE_URL, '/static/css/app.css?v=__VERSION__', '/static/js/app.js?v=__VERSION__', '/static/js/ingressos.js?v=__VERSION__', '/static/img/icon-192.png', '/static/img/apple-touch-icon.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(STATIC).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== STATIC && k !== TICKETS).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

const isStatic = (url) => url.origin === self.location.origin && url.pathname.startsWith('/static/');
const isFont = (url) => url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com';
const ticketPath = (url) => (url.origin === self.location.origin && TICKET_PATH.test(url.pathname) ? url.pathname.replace(/\/$/, '') : null);

/** Guarda uma página de ingresso, se o servidor a marcou como "pode ficar no aparelho". */
async function saveTicket(path, res) {
  if (!res || res.status !== 200 || res.type !== 'basic' || res.redirected) return false;
  if (res.headers.get('X-Ticket-Offline') !== '1') return false;
  const owner = res.headers.get('X-Ticket-Owner') || '';
  if (!owner) return false;
  let cache = await caches.open(TICKETS);
  const prev = await cache.match(OWNER_KEY);
  if (prev && (await prev.text()) !== owner) { await caches.delete(TICKETS); cache = await caches.open(TICKETS); } // outra conta
  // a dona é gravada antes de ler a página: a limpeza feita pelo app.js (que compara a dona) nunca vê um cache sem dona
  await cache.put(OWNER_KEY, new Response(owner, { headers: { 'Content-Type': 'text/plain' } }));
  // O aviso "Sem internet — mostrando a versão salva em…" vem escondido; na cópia salva ele aparece
  // (o marcador tem aspas, que nunca aparecem assim em textos digitados: o servidor as converte em &quot;)
  const body = (await res.text()).replace('data-offline-note="1" hidden', 'data-offline-note="1"').replace('<body', '<body data-offline-copy');
  await cache.put(path, new Response(body, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Ticket-Offline': '1' } }));
  return true;
}
async function savedTicket(path) {
  const cache = await caches.open(TICKETS);
  return (await cache.match(path, { ignoreSearch: true, ignoreVary: true })) || null;
}
async function forgetTicket(path) {
  const cache = await caches.open(TICKETS);
  await cache.delete(path);
}
/** Resposta da rede para uma página de ingresso: atualiza a cópia salva ou, se a conta perdeu o acesso, apaga. */
async function storeTicket(path, res) {
  if (GONE.includes(res.status)) return forgetTicket(path);
  return saveTicket(path, res);
}
/**
 * Pedido da página "Meus ingressos": baixa e guarda a lista e os ingressos das próximas provas e descarta os que saíram
 * da lista. O cabeçalho X-Ticket-Prefetch avisa o servidor que não é uma visita (não entra na contagem de visitas).
 */
async function cacheTickets(urls) {
  const paths = [...new Set(urls.map((u) => { try { return ticketPath(new URL(u, self.location.origin)); } catch (e) { return null; } }).filter((p) => p && TICKET_DETAIL.test(p)))].slice(0, MAX_TICKETS);
  for (const p of [TICKET_LIST, ...paths]) {
    try { await storeTicket(p, await fetch(p, { credentials: 'same-origin', redirect: 'manual', cache: 'no-store', headers: { 'X-Ticket-Prefetch': '1' } })); } catch (e) { /* sem conexão: tenta na próxima visita */ }
  }
  const cache = await caches.open(TICKETS);
  for (const k of await cache.keys()) { const p = new URL(k.url).pathname; if (TICKET_DETAIL.test(p) && !paths.includes(p)) await cache.delete(k); }
}
/** Espera a rede até ms; devolve null se o tempo acabar antes (a rede continua). */
function within(promise, ms) {
  let timer = 0;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([promise.then((r) => r, () => null), timeout]).then((r) => { clearTimeout(timer); return r; });
}

self.addEventListener('message', (event) => {
  const d = event.data || {};
  if (d.type === 'clear-tickets') event.waitUntil(caches.delete(TICKETS));
  else if (d.type === 'cache-tickets' && Array.isArray(d.urls)) event.waitUntil(cacheTickets(d.urls));
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (req.mode === 'navigate') {
    const tp = ticketPath(url);
    if (tp) {
      event.respondWith((async () => {
        const net = fetch(req);
        // a rede continua em segundo plano: atualiza a cópia salva (ou apaga, se a conta perdeu o acesso)
        const store = net.then((res) => storeTicket(tp, res.clone())).catch(() => false);
        try { event.waitUntil(store); } catch (e) { /* o salvamento continua em andamento */ }
        const saved = await savedTicket(tp);
        if (!saved) { try { return await net; } catch (e) { return caches.match(OFFLINE_URL); } }
        const res = await within(net, NET_WAIT_MS); // sinal fraco: não deixa a pessoa esperando na fila da retirada
        if (!res || res.status >= 500) return saved; // sem conexão, rede lenta ou servidor fora do ar: a cópia salva
        return res;
      })());
      return;
    }
    event.respondWith(fetch(req).catch(() => caches.match(OFFLINE_URL)));
    return;
  }
  // Música e PDF: direto da rede. São grandes, o tocador pede por partes (Range/206, que o cache não guarda)
  // e não precisam funcionar sem internet.
  if (url.origin === self.location.origin && /^\/static\/(audio|docs)\//.test(url.pathname)) return;
  if (isStatic(url) || isFont(url)) {
    event.respondWith(caches.open(STATIC).then(async (cache) => {
      const hit = await cache.match(req);
      // Sem conexão e sem a versão exata (ingresso salvo antes de uma atualização): usa a mesma folha/script de outra versão
      const net = fetch(req).then((res) => { if (res.ok || res.type === 'opaque') cache.put(req, res.clone()); return res; })
        .catch(async () => hit || (isStatic(url) ? await cache.match(req, { ignoreSearch: true }) : undefined));
      return hit || net;
    }));
  }
});
