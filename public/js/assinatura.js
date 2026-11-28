// Quadro de assinatura com o dedo (entrega do kit com assinatura, aparelho da equipe).
// Melhoria progressiva: sem JavaScript o quadro fica escondido e a equipe usa "Atleta não pode assinar" com o motivo.
// - Pointer events (dedo, caneta ou mouse) num canvas com touch-action: none (a página não rola ao assinar).
// - "Limpar" apaga o quadro. Assinatura vazia ou curta demais não é enviada (o servidor confere de novo).
// - Ao confirmar, o desenho vira um PNG (fundo branco, traço preto) num campo escondido do próprio formulário.
// - "Retirado por outra pessoa": mostra nome e documento (obrigatórios) só quando marcado.
(function () {
  const list = (s, el) => Array.prototype.slice.call((el || document).querySelectorAll(s));

  list('[data-third-toggle]').forEach((box) => {
    const target = document.getElementById(box.getAttribute('aria-controls'));
    if (!target) return;
    const inputs = list('input', target);
    const upd = () => {
      target.hidden = !box.checked;
      box.setAttribute('aria-expanded', String(!!box.checked));
      inputs.forEach((i) => { i.required = !!box.checked; });
    };
    box.addEventListener('change', upd);
    upd();
  });

  // Texto do termo: o servidor manda as frases que ficam guardadas (doação recebida ou não; o próprio atleta ou outra
  // pessoa). Aqui só escolhemos a certa e preenchemos nome e documento com as mesmas regras do servidor.
  list('[data-term-preview]').forEach((box) => {
    let tp = null;
    try { tp = JSON.parse(box.dataset.termPreview || box.getAttribute('data-term-preview') || 'null'); } catch (e) { tp = null; }
    const out = box.querySelector('[data-term-text]');
    const form = box.closest ? box.closest('form') : null;
    if (!tp || !tp.self || !out || !form) return;
    const pickEl = (name) => form.querySelector(`[name="${name}"]`);
    const oneLine = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
    const maskDoc = (doc) => { const s = String(doc || '').replace(/\s+/g, ''); if (!s) return '—'; return s.length <= 3 ? '***' : '*'.repeat(Math.min(8, s.length - 3)) + s.slice(-3); };
    const upd = () => {
      const donation = pickEl('donation_received'); const third = pickEl('third');
      const thirdOn = !!(third && third.checked);
      const variant = thirdOn ? tp.third : tp.self;
      let text = donation && donation.checked ? variant.yes : variant.no;
      if (thirdOn) {
        const name = oneLine((pickEl('third_name') || {}).value, 120) || '[nome de quem retira]';
        const doc = oneLine((pickEl('third_doc') || {}).value, 40);
        text = text.split('{{nome}}').join(name).split('{{documento}}').join(doc ? maskDoc(doc) : '[documento]');
      }
      out.textContent = text;
    };
    ['input', 'change'].forEach((t) => form.addEventListener(t, upd));
    upd();
  });

  list('[data-signature-pad]').forEach(setup);

  function setup(pad) {
    const canvas = pad.querySelector('[data-signature-canvas]');
    const form = pad.closest ? pad.closest('form') : null;
    if (!canvas || !form || typeof canvas.getContext !== 'function') return;
    const ctx = canvas.getContext('2d');
    const out = form.querySelector('[data-signature-value]');
    if (!ctx || !out) return;
    const msg = form.querySelector('[data-signature-msg]');
    const hint = pad.querySelector('[data-signature-hint]');
    const clearBtn = pad.querySelector('[data-signature-clear]');
    pad.hidden = false;

    let strokes = []; // traços em coordenadas relativas (0 a 1), para redesenhar em qualquer tamanho
    let cur = null; let length = 0; let submitter = null;
    const box = () => canvas.getBoundingClientRect();
    const say = (t) => { if (msg) msg.textContent = t; };

    function style(c, scale) { c.strokeStyle = '#111'; c.lineWidth = 2.6 * scale; c.lineCap = 'round'; c.lineJoin = 'round'; }
    function redraw() {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      style(ctx, canvas.width / Math.max(1, box().width));
      strokes.forEach((s) => drawStroke(ctx, s, canvas.width, canvas.height));
    }
    function drawStroke(c, s, w, h) {
      if (!s.length) return;
      c.beginPath(); c.moveTo(s[0].x * w, s[0].y * h);
      if (s.length === 1) c.lineTo(s[0].x * w + 0.5, s[0].y * h + 0.5);
      for (let i = 1; i < s.length; i++) c.lineTo(s[i].x * w, s[i].y * h);
      c.stroke();
    }
    function resize() {
      const r = box(); const dpr = Math.min(window.devicePixelRatio || 1, 3);
      const w = Math.max(1, Math.round(r.width * dpr)); const h = Math.max(1, Math.round(r.height * dpr));
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      redraw();
    }
    const pos = (e) => { const r = box(); return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / Math.max(1, r.width))), y: Math.min(1, Math.max(0, (e.clientY - r.top) / Math.max(1, r.height))) }; };
    function span() {
      let min = 1; let max = 0;
      strokes.forEach((s) => s.forEach((p) => { if (p.x < min) min = p.x; if (p.x > max) max = p.x; }));
      return max > min ? max - min : 0;
    }
    const enough = () => length >= 60 && span() >= 0.1;
    function status() {
      if (hint) hint.textContent = !strokes.length ? 'Assine dentro do quadro' : enough() ? 'Assinatura feita. Toque em “Limpar” para refazer.' : 'Continue: assine o nome completo.';
    }

    canvas.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      e.preventDefault();
      try { canvas.setPointerCapture(e.pointerId); } catch (x) { /* sem captura */ }
      cur = [pos(e)]; strokes.push(cur); say('');
      style(ctx, canvas.width / Math.max(1, box().width)); drawStroke(ctx, cur, canvas.width, canvas.height);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!cur) return;
      e.preventDefault();
      const r = box();
      const evs = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
      (evs.length ? evs : [e]).forEach((ce) => {
        const p = pos(ce); const prev = cur[cur.length - 1];
        length += Math.hypot((p.x - prev.x) * r.width, (p.y - prev.y) * r.height);
        cur.push(p);
        ctx.beginPath(); ctx.moveTo(prev.x * canvas.width, prev.y * canvas.height); ctx.lineTo(p.x * canvas.width, p.y * canvas.height); ctx.stroke();
      });
    });
    const end = () => { if (cur) { cur = null; status(); } };
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((t) => canvas.addEventListener(t, end));
    if (clearBtn) clearBtn.addEventListener('click', () => { strokes = []; length = 0; cur = null; out.value = ''; redraw(); status(); say(''); });
    window.addEventListener('resize', resize);
    resize(); status();

    /** PNG com fundo branco e traço preto, até 1200 px de largura (bem abaixo do limite de 300 KB). */
    function exportPng() {
      const r = box();
      const W = Math.min(1200, Math.max(400, Math.round(r.width * 2)));
      const H = Math.min(1000, Math.max(120, Math.round(W * (r.height / Math.max(1, r.width)))));
      const c = document.createElement('canvas'); c.width = W; c.height = H;
      const x = c.getContext('2d');
      x.fillStyle = '#ffffff'; x.fillRect(0, 0, W, H);
      style(x, W / Math.max(1, r.width)); x.strokeStyle = '#000000';
      strokes.forEach((s) => drawStroke(x, s, W, H));
      return c.toDataURL('image/png');
    }

    list('button', form).forEach((b) => b.addEventListener('click', () => { submitter = b; }));
    form.addEventListener('submit', (e) => {
      const sub = e.submitter || submitter;
      if (sub && sub.hasAttribute && sub.hasAttribute('data-signature-skip')) { out.value = ''; return; } // "Atleta não pode assinar"
      if (form.dataset.sent === '1') { e.preventDefault(); return; } // evita envio duplo
      if (!enough()) { e.preventDefault(); say('Assinatura vazia ou curta demais. Peça para a pessoa assinar o nome no quadro.'); if (canvas.scrollIntoView) canvas.scrollIntoView({ block: 'center' }); return; }
      const url = exportPng();
      if (url.length > 400000) { e.preventDefault(); say('A assinatura ficou grande demais. Toque em “Limpar” e assine de novo.'); return; }
      out.value = url;
      form.dataset.sent = '1';
    });
    window.addEventListener('pageshow', (e) => { if (e.persisted) form.dataset.sent = ''; });
  }
})();
