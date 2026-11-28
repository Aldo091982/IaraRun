// Melhorias progressivas: tudo funciona sem JavaScript.
(function () {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));

  const t = $('.menu-toggle');
  if (t) t.addEventListener('click', () => { const open = t.getAttribute('aria-expanded') === 'true'; t.setAttribute('aria-expanded', String(!open)); $('#menu').classList.toggle('open', !open); });

  $$('[data-share]').forEach((b) => b.addEventListener('click', async () => {
    const url = b.dataset.share;
    try { if (navigator.share) await navigator.share({ title: b.dataset.title, text: b.dataset.text || undefined, url }); else { await navigator.clipboard.writeText(url); b.textContent = 'Link copiado!'; } } catch (e) { /* cancelado */ }
  }));
  $$('[data-print]').forEach((b) => b.addEventListener('click', () => window.print()));
  $$('form[data-confirm]').forEach((f) => f.addEventListener('submit', (e) => { if (!confirm(f.dataset.confirm)) e.preventDefault(); }));
  $$('button[data-confirm]').forEach((b) => b.addEventListener('click', (e) => { if (!confirm(b.dataset.confirm)) e.preventDefault(); }));

  // Prévia de imagem
  $$('input[type=file][data-preview]').forEach((inp) => inp.addEventListener('change', () => {
    const img = document.getElementById(inp.dataset.preview); const f = inp.files[0];
    if (img && f && f.type.startsWith('image/')) { img.src = URL.createObjectURL(f); img.hidden = false; }
  }));

  // Máscaras simples
  const masks = { cpf: [3, 3, 3, 2, '..-'], cnpj: [2, 3, 3, 4, 2, './-'] };
  $$('input[data-mask]').forEach((inp) => inp.addEventListener('input', () => {
    const d = inp.value.replace(/\D/g, '');
    if (inp.dataset.mask === 'cpf') inp.value = d.slice(0, 11).replace(/(\d{3})(\d)/, '$1.$2').replace(/(\d{3})\.(\d{3})(\d)/, '$1.$2.$3').replace(/\.(\d{3})(\d{1,2})$/, '.$1-$2');
    if (inp.dataset.mask === 'cnpj') inp.value = d.slice(0, 14).replace(/^(\d{2})(\d)/, '$1.$2').replace(/^(\d{2})\.(\d{3})(\d)/, '$1.$2.$3').replace(/\.(\d{3})(\d)/, '.$1/$2').replace(/(\d{4})(\d)/, '$1-$2');
  }));
  void masks;

  // Campos do responsável legal aparecem para menores
  $$('input[data-minor-target]').forEach((inp) => {
    const box = document.getElementById(inp.dataset.minorTarget);
    const upd = () => { if (!inp.value) { box.hidden = false; return; } const age = (Date.now() - new Date(inp.value + 'T12:00:00')) / 31557600000; box.hidden = age >= 18; };
    inp.addEventListener('change', upd); upd();
  });

  // Cadastro do organizador: campos de empresa (CNPJ) ou pessoa física (CPF)
  $$('form[data-person-form]').forEach((form) => {
    const apply = () => {
      const pt = (form.querySelector('input[name=person_type]:checked') || {}).value || 'pj';
      $$('.only-pj', form).forEach((el) => { el.hidden = pt !== 'pj'; });
      $$('.only-pf', form).forEach((el) => { el.hidden = pt !== 'pf'; });
      $$('[data-label-pj]', form).forEach((inp) => { const lb = form.querySelector(`label[for="${inp.id}"]`); if (lb && lb.firstChild) lb.firstChild.textContent = pt === 'pf' ? inp.dataset.labelPf : inp.dataset.labelPj; });
    };
    $$('input[name=person_type]', form).forEach((r) => r.addEventListener('change', apply));
    apply();
  });
  // Dados de repasse: mostra só os campos da forma escolhida (chave Pix ou conta bancária). Sem JS, aparecem os dois grupos.
  $$('form[data-payout-form]').forEach((form) => {
    const sel = form.querySelector('select[name=kind]'); if (!sel) return;
    const apply = () => { $$('[data-kind]', form).forEach((fs) => { fs.hidden = fs.dataset.kind !== sel.value; }); };
    sel.addEventListener('change', apply); apply();
  });
  // Consulta de CNPJ/CEP: <input data-lookup="cnpj|cep"> preenche os campos data-fill="chave" do mesmo formulário.
  // Não sobrescreve o que a pessoa digitou (só campos vazios ou preenchidos pela consulta anterior).
  $('input[data-lookup]').forEach((inp) => {
    const kind = inp.dataset.lookup; const need = kind === 'cnpj' ? 14 : 8;
    const form = inp.form || document;
    const box = inp.closest('.field') || inp.parentElement;
    let status = box.querySelector('[data-lookup-status]');
    if (!status) { status = document.createElement('small'); status.className = 'hint lookup-status'; status.setAttribute('data-lookup-status', ''); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite'); box.appendChild(status); }
    let btn = inp.dataset.lookupBtn ? document.getElementById(inp.dataset.lookupBtn) : null;
    if (!btn) { btn = document.createElement('button'); btn.type = 'button'; btn.className = 'btn btn-ghost lookup-btn'; btn.textContent = 'Buscar'; inp.insertAdjacentElement('afterend', btn); }
    let last = ''; let busy = false;
    const say = (msg, tone) => { status.textContent = msg; status.className = `hint lookup-status${tone ? ` lookup-${tone}` : ''}`; };
    const put = (el, v) => {
      if (v === undefined || v === null || v === '') return;
      if (!el.matches('input,select,textarea')) return;
      const cur = el.value.trim();
      if (cur && !(el.dataset.lookupFilled === '1' && el.dataset.lookupValue === cur)) return; // digitado pela pessoa
      if (el.tagName === 'SELECT' && !Array.from(el.options).some((o) => o.value === v)) return;
      el.value = v; el.dataset.lookupFilled = '1'; el.dataset.lookupValue = el.value.trim();
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const run = async (force) => {
      const d = inp.value.replace(/\D/g, '');
      if (d.length !== need) { if (force) say(kind === 'cnpj' ? 'Informe os 14 dígitos do CNPJ.' : 'Informe os 8 dígitos do CEP.', 'error'); return; }
      if (busy || (!force && d === last)) return;
      busy = true; last = d; btn.disabled = true; say('Consultando…');
      try {
        const res = await fetch(`/api/consulta/${kind}/${d}${inp.dataset.lookupQuery || ''}`, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || !j.ok) { say(j.message || 'Não foi possível consultar agora. Preencha manualmente.', 'error'); return; }
        $('[data-fill]', form).forEach((el) => put(el, j.fill[el.dataset.fill]));
        $('[data-fill-text]', form).forEach((el) => { const v = j.fill[el.dataset.fillText]; if (v) { el.textContent = v; const extra = el.closest('[data-lookup-extra]'); if (extra) extra.hidden = false; } });
        say(`Dados consultados em ${j.source}. Confira antes de continuar.`, 'ok');
      } catch (e) { say('Não foi possível consultar agora. Preencha manualmente.', 'error'); } finally { busy = false; btn.disabled = false; }
    };
    btn.addEventListener('click', (e) => { e.preventDefault(); run(true); });
    inp.addEventListener('input', () => { if (inp.value.replace(/\D/g, '').length === need) run(false); });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(true); } });
  });
  // Máscara de CEP
  $('input[data-mask=cep]').forEach((inp) => inp.addEventListener('input', () => { const d = inp.value.replace(/\D/g, '').slice(0, 8); inp.value = d.length > 5 ? `${d.slice(0, 5)}-${d.slice(5)}` : d; }));

  // Envio automático ao escolher o arquivo (ex.: foto de perfil)
  $$('input[type=file][data-autosubmit]').forEach((inp) => inp.addEventListener('change', () => { if (inp.files.length) inp.form.submit(); }));

  // ---------- App instalável (PWA) ----------
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
  }
  const store = { get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* sem armazenamento */ } } };
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const ua = navigator.userAgent;
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isIOSSafari = isIOS && /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA/.test(ua);
  const banner = $('[data-install-banner]');
  const sheet = $('[data-ios-sheet]');
  const installBtns = $$('[data-install]');
  let deferred = null;
  const dismissedRecently = () => Number(store.get('install-dismissed') || 0) > Date.now() - 7 * 864e5;
  const showInstall = (withBanner) => {
    installBtns.forEach((b) => { b.hidden = false; });
    if (banner && withBanner && !dismissedRecently() && !$('.cookie')) banner.hidden = false; // não disputa espaço com o aviso de cookies
  };
  if (!standalone) {
    // Android/Chrome/Edge: o navegador avisa quando o app pode ser instalado
    window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; showInstall(true); });
    // iPhone/iPad: não há aviso automático; mostramos as instruções do Safari
    if (isIOS) {
      if (!isIOSSafari) { const hint = $('[data-install-hint]'); if (hint) hint.textContent = 'Abra este site no Safari para instalar na tela de início.'; }
      showInstall(true);
    }
  }
  installBtns.forEach((b) => b.addEventListener('click', async () => {
    if (deferred) {
      deferred.prompt();
      const choice = await deferred.userChoice.catch(() => null);
      deferred = null;
      if (choice && choice.outcome === 'accepted') { if (banner) banner.hidden = true; installBtns.forEach((x) => { x.hidden = true; }); }
    } else if (isIOS && sheet) {
      sheet.hidden = false;
    }
  }));
  const closeBanner = $('[data-install-close]');
  if (closeBanner) closeBanner.addEventListener('click', () => { banner.hidden = true; store.set('install-dismissed', String(Date.now())); });
  const closeSheet = $('[data-ios-close]');
  if (closeSheet) closeSheet.addEventListener('click', () => { sheet.hidden = true; });
  if (sheet) sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.hidden = true; });
  window.addEventListener('appinstalled', () => { if (banner) banner.hidden = true; installBtns.forEach((x) => { x.hidden = true; }); });
  if (standalone) document.documentElement.classList.add('is-app');

  // Mascote do banner: botão de pausar/retomar a animação (lembrado neste navegador)
  const mPause = $("[data-mascote-pause]");
  if (mPause) {
    const hero = mPause.closest(".hero");
    const setPaused = (p) => { hero.classList.toggle("mascote-paused", p); mPause.setAttribute("aria-pressed", String(p)); mPause.setAttribute("aria-label", p ? "Retomar animação do mascote" : "Pausar animação do mascote"); mPause.title = p ? "Retomar animação" : "Pausar animação"; mPause.textContent = p ? "▶" : "❚❚"; };
    setPaused(store.get("mascote-paused") === "1");
    mPause.addEventListener("click", () => { const p = !hero.classList.contains("mascote-paused"); setPaused(p); store.set("mascote-paused", p ? "1" : "0"); });
  }
  // Integrações: o resultado de um teste aparece dentro do cartão testado (a página volta rolada até ele)
  if (/^#int-[\w-]+$/.test(location.hash)) {
    const card = document.getElementById(location.hash.slice(1));
    const alerts = Array.from(document.querySelectorAll('main > .alert'));
    if (card && alerts.length) {
      card.open = true;
      const box = card.querySelector('.test-form') || card.lastElementChild;
      alerts.forEach((a) => { a.classList.add('alert-inline'); box.parentNode.insertBefore(a, box.nextSibling); });
      setTimeout(() => { alerts[0].scrollIntoView({ block: 'center' }); alerts[0].setAttribute('tabindex', '-1'); alerts[0].focus({ preventScroll: true }); }, 50);
    }
  }

  // Números da plataforma: sobem até o valor quando aparecem na tela (o valor final já vem no HTML)
  const counters = $$('[data-count]');
  if (counters.length && 'IntersectionObserver' in window && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const fmt = (n) => n.toLocaleString('pt-BR');
    const io = new IntersectionObserver((entries) => entries.forEach((en) => {
      if (!en.isIntersecting) return;
      io.unobserve(en.target);
      const el = en.target; const end = Number(el.dataset.count) || 0; if (end < 2) return;
      const t0 = performance.now(); const dur = 1200;
      const step = (t) => { const k = Math.min(1, (t - t0) / dur); const v = Math.round(end * (1 - Math.pow(1 - k, 3))); el.textContent = `+${fmt(v)}`; if (k < 1) requestAnimationFrame(step); };
      requestAnimationFrame(step);
    }), { threshold: 0.4 });
    counters.forEach((el) => io.observe(el));
  }

  // Contagem regressiva da reserva
  $$('[data-countdown]').forEach((el) => {
    const end = new Date(el.dataset.countdown).getTime();
    const tick = () => { const s = Math.max(0, Math.round((end - Date.now()) / 1000)); el.textContent = s ? `(restam ${Math.floor(s / 60)}min ${String(s % 60).padStart(2, '0')}s)` : '(reserva expirada — recarregue)'; if (s) setTimeout(tick, 1000); };
    tick();
  });
  // Compartilhar: botão nativo do celular quando disponível; copiar link com aviso
  if (navigator.share) $$('.share-opt[data-share][hidden]').forEach((b) => { b.hidden = false; });
  $$('[data-copy]').forEach((b) => b.addEventListener('click', async () => {
    const label = b.textContent;
    try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = b.dataset.copied || 'Link copiado!'; } catch (e) { const i = b.parentElement && b.parentElement.querySelector('input'); if (i) { i.focus(); i.select(); } b.textContent = 'Selecione e copie'; }
    setTimeout(() => { b.textContent = label; }, 2500);
  }));

  // Pix: consulta a situação do pedido e segue para o pedido quando o banco confirmar
  $$('[data-pix-poll]').forEach((box) => {
    const state = box.querySelector('[data-pix-state]'); let n = 0;
    const poll = async () => {
      n++;
      try {
        const r = await fetch(box.dataset.pixPoll, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
        const j = await r.json();
        if (j.done) { if (state) state.textContent = j.status === 'paid' ? 'Pagamento confirmado! Abrindo o pedido…' : 'Situação atualizada. Abrindo o pedido…'; location.href = box.dataset.pixDone; return; }
      } catch (e) { /* tenta de novo */ }
      if (n < 360) setTimeout(poll, n < 60 ? 5000 : 15000);
    };
    setTimeout(poll, 4000);
  });

  // Vídeos do YouTube: miniatura leve; o player (youtube-nocookie) só carrega ao clicar. Sem JS, o link abre no YouTube.
  $$('a.yt-facade[data-yt]').forEach((a) => a.addEventListener('click', (e) => {
    const id = a.dataset.yt; if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return;
    e.preventDefault();
    const f = document.createElement('iframe');
    f.src = 'https://www.youtube-nocookie.com/embed/' + id + '?autoplay=1';
    f.title = a.dataset.ytTitle || 'Vídeo do YouTube';
    f.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share';
    f.allowFullscreen = true; f.referrerPolicy = 'strict-origin-when-cross-origin'; f.className = 'yt-frame';
    a.replaceWith(f); f.focus();
  }));

  // Carrossel: rolagem nativa (scroll-snap); aqui só os botões anterior/próximo e o ponto ativo
  const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  $$('[data-carousel]').forEach((c) => {
    const track = $('.carousel-track', c); const slides = $$('.carousel-slide', c); const dots = $$('.carousel-dots a', c);
    if (!track || slides.length < 2) return;
    const cur = () => Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
    const go = (i) => { const n = (i + slides.length) % slides.length; track.scrollTo({ left: n * track.clientWidth, behavior: reduce ? 'auto' : 'smooth' }); };
    $$('[data-carousel-prev],[data-carousel-next]', c).forEach((b) => { b.hidden = false; b.addEventListener('click', () => go(cur() + (b.hasAttribute('data-carousel-next') ? 1 : -1))); });
    dots.forEach((d, i) => d.addEventListener('click', (e) => { e.preventDefault(); go(i); }));
    const status = $('[data-carousel-status]', c); let last = 0;
    const mark = () => { const k = cur(); dots.forEach((d, i) => { if (i === k) d.setAttribute('aria-current', 'true'); else d.removeAttribute('aria-current'); }); if (status && k !== last) status.textContent = `Slide ${k + 1} de ${slides.length}`; last = k; };
    let t; track.addEventListener('scroll', () => { clearTimeout(t); t = setTimeout(mark, 80); }, { passive: true });
    track.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight') { e.preventDefault(); go(cur() + 1); } if (e.key === 'ArrowLeft') { e.preventDefault(); go(cur() - 1); } });
    mark();
  });
})();
