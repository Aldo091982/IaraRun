// Meus ingressos: melhorias progressivas (sem JavaScript, o ingresso aparece e imprime normalmente).
// - Lista: pede ao service worker para guardar os ingressos das próximas provas (uso sem internet).
// - Cópia salva: mostra o horário em que foi salva no fuso do aparelho.
// - Ingresso: "Salvar imagem do ingresso" gera um PNG no próprio navegador (canvas), com o QR Code e os dados principais.
(function () {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));

  // Aviso da cópia salva: horário no fuso do aparelho
  $$('[data-offline-note] [data-saved-at]').forEach((el) => {
    try {
      const d = new Date(el.dataset.savedAt);
      if (isNaN(d.getTime())) return;
      const p2 = (n) => String(n).padStart(2, '0');
      el.textContent = `${p2(d.getDate())}/${p2(d.getMonth() + 1)} às ${p2(d.getHours())}:${p2(d.getMinutes())}`;
    } catch (e) { /* mantém o texto do servidor */ }
  });
  const fromCache = $$('[data-offline-note]').some((n) => !n.hidden);

  // Lista "Meus ingressos" aberta com internet: guarda os ingressos das próximas provas no aparelho
  const list = $('[data-ticket-cache]');
  if (list && !fromCache && navigator.serviceWorker && navigator.serviceWorker.ready) {
    let urls = [];
    try { urls = JSON.parse(list.dataset.ticketCache || '[]'); } catch (e) { urls = []; }
    if (Array.isArray(urls)) {
      navigator.serviceWorker.ready.then((reg) => {
        const sw = (reg && reg.active) || navigator.serviceWorker.controller;
        if (sw) sw.postMessage({ type: 'cache-tickets', urls });
      }).catch(() => {});
    }
  }

  // Salvar imagem do ingresso (PNG)
  const ticket = $('[data-ticket]');
  const btn = $('[data-ticket-png]');
  if (!ticket || !btn || typeof document.createElement !== 'function') return;
  const probe = document.createElement('canvas');
  if (!probe || typeof probe.getContext !== 'function' || typeof window.XMLSerializer === 'undefined') return;
  btn.hidden = false;
  const status = $('[data-ticket-png-status]');
  const out = $('[data-ticket-png-out]');
  const say = (m) => { if (status) status.textContent = m; };

  const loadImage = (src) => new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = reject; img.src = src; });
  function lines(ctx, text, maxW) {
    const words = String(text || '').split(/\s+/).filter(Boolean); const outL = []; let cur = '';
    words.forEach((w) => { const t = cur ? `${cur} ${w}` : w; if (cur && ctx.measureText(t).width > maxW) { outL.push(cur); cur = w; } else cur = t; });
    if (cur) outL.push(cur);
    return outL;
  }
  async function render() {
    const d = ticket.dataset; const W = 1080; const P = 72; const QR = 720;
    const c = document.createElement('canvas'); c.width = W; c.height = 2400;
    const ctx = c.getContext('2d');
    const font = (size, bold) => `${bold ? '700' : '400'} ${size}px system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif`;
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, c.height);
    ctx.fillStyle = '#0b0b0b'; ctx.fillRect(0, 0, W, 130);
    ctx.fillStyle = '#ffffff'; ctx.font = font(40, true); ctx.textBaseline = 'middle'; ctx.fillText(`${d.brand || ''} · Ingresso`, P, 65);
    ctx.textBaseline = 'alphabetic';
    let y = 220;
    const text = (t, size, bold, color, gap) => { if (!t) return; ctx.font = font(size, bold); ctx.fillStyle = color || '#111111'; lines(ctx, t, W - 2 * P).slice(0, 3).forEach((l) => { ctx.fillText(l, P, y); y += Math.round(size * 1.3); }); y += gap || 0; };
    text(d.event, 56, true, '#111111', 6);
    text(d.when, 34, false, '#333333', 0);
    text(d.where, 30, false, '#555555', 24);
    const svg = $('.ticket-qr svg', ticket);
    if (svg) {
      const clone = svg.cloneNode(true); clone.setAttribute('width', String(QR)); clone.setAttribute('height', String(QR));
      const img = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(clone))}`);
      ctx.drawImage(img, (W - QR) / 2, y, QR, QR);
      y += QR + 50;
    }
    ctx.textAlign = 'center'; ctx.font = font(30, false); ctx.fillStyle = '#333333'; ctx.fillText('Apresente este QR Code na retirada do kit', W / 2, y); ctx.textAlign = 'left';
    y += 80;
    text(d.name, 50, true, '#111111', 0);
    text(`Número de peito: ${d.bib || 'a definir'}`, 44, true, '#111111', 4);
    text(d.modality, 34, false, '#222222', 0);
    text(d.kit ? `Kit: ${d.kit}` : '', 34, false, '#222222', 0);
    text(d.donation ? `Doação: leve ${d.donation} na retirada do kit` : '', 34, true, '#7a4b00', 0);
    text(d.code ? `Pedido ${d.code}` : '', 30, false, '#555555', 0);
    const H = Math.min(c.height, y + P);
    const fin = document.createElement('canvas'); fin.width = W; fin.height = H;
    fin.getContext('2d').drawImage(c, 0, 0);
    return await new Promise((resolve) => fin.toBlob(resolve, 'image/png'));
  }
  let busy = false;
  btn.addEventListener('click', async () => {
    if (busy) return;
    busy = true; say('Gerando a imagem…');
    try {
      const blob = await render();
      if (!blob) throw new Error('sem imagem');
      const name = `${ticket.dataset.file || 'ingresso'}.png`;
      const touch = navigator.maxTouchPoints > 0;
      if (touch && typeof File === 'function' && navigator.canShare) {
        const file = new File([blob], name, { type: 'image/png' });
        if (navigator.canShare({ files: [file] })) {
          try { await navigator.share({ files: [file], title: ticket.dataset.event || 'Ingresso' }); say('Pronto. Escolha "Salvar imagem" para guardar na galeria.'); return; } catch (e) { if (e && e.name === 'AbortError') { say(''); return; } }
        }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      if (out) { out.innerHTML = ''; const img = document.createElement('img'); img.src = url; img.alt = `Imagem do ingresso de ${ticket.dataset.name || ''}`; img.className = 'ticket-png-preview'; out.appendChild(img); }
      say('Imagem salva. Se o download não começar, toque e segure a imagem abaixo e escolha "Salvar imagem".');
    } catch (e) { say('Não foi possível gerar a imagem neste navegador. Use "Imprimir / salvar PDF" ou faça uma captura de tela.'); } finally { busy = false; }
  });
})();
