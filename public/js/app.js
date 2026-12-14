// Melhorias progressivas: tudo funciona sem JavaScript.
(function () {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));

  // Resultado de uma ação + volta para uma seção (#ancora): a mensagem sai do topo e vai para dentro da seção,
  // onde a pessoa está olhando (ex.: "Testar conexão" em Recebimentos). Sem JS, ela continua no topo da página.
  (() => {
    const bar = $('.topbar');
    if (bar) document.documentElement.style.scrollPaddingTop = `${bar.offsetHeight + 12}px`; // o cabeçalho fixo não cobre a seção
    let target = null;
    try { target = location.hash.length > 1 ? document.getElementById(decodeURIComponent(location.hash.slice(1))) : null; } catch { /* âncora inválida */ }
    const flashes = $$('main > [data-flash]');
    if (!target || !flashes.length || !target.closest('main') || target.tagName === 'MAIN') return;
    const box = document.createDocumentFragment(); flashes.forEach((f) => box.append(f));
    const head = $(':scope > summary, :scope > h2, :scope > h3', target);
    if (head) head.after(box); else target.prepend(box);
    requestAnimationFrame(() => target.scrollIntoView({ block: 'start' }));
  })();

  const t = $('.menu-toggle');
  if (t) t.addEventListener('click', () => { const open = t.getAttribute('aria-expanded') === 'true'; t.setAttribute('aria-expanded', String(!open)); $('#menu').classList.toggle('open', !open); });

  $$('[data-share]').forEach((b) => b.addEventListener('click', async () => {
    const url = b.dataset.share;
    try { if (navigator.share) await navigator.share({ title: b.dataset.title, text: b.dataset.text || undefined, url }); else { await navigator.clipboard.writeText(url); b.textContent = 'Link copiado!'; } } catch (e) { /* cancelado */ }
  }));
  $$('[data-print]').forEach((b) => b.addEventListener('click', () => window.print()));
  $$('form[data-confirm]').forEach((f) => f.addEventListener('submit', (e) => { if (!confirm(f.dataset.confirm)) e.preventDefault(); }));
  $$('button[data-confirm]').forEach((b) => b.addEventListener('click', (e) => { if (!confirm(b.dataset.confirm)) e.preventDefault(); }));
  // Envios demorados (IA): o botão avisa que está trabalhando e um segundo clique não manda outro pedido.
  // Registrado depois de data-confirm: se a pessoa cancelar a confirmação, o envio nem começa.
  $$('form[data-busy]').forEach((f) => {
    let sent = false;
    const b = f.querySelector('button:not([type=button])'); const st = f.querySelector('[data-busy-status]');
    const label = b ? b.textContent : ''; const idle = st ? st.textContent : '';
    f.addEventListener('submit', (e) => {
      if (e.defaultPrevented) return;
      if (sent) { e.preventDefault(); return; }
      sent = true;
      if (b) { b.setAttribute('aria-disabled', 'true'); b.classList.add('is-busy'); b.textContent = f.dataset.busyLabel || 'Gerando…'; }
      if (st) st.textContent = f.dataset.busy;
    });
    // Voltar pelo navegador (página restaurada da memória): o formulário volta a aceitar envio
    window.addEventListener('pageshow', (e) => {
      if (!e.persisted) return;
      sent = false;
      if (b) { b.removeAttribute('aria-disabled'); b.classList.remove('is-busy'); b.textContent = label; }
      if (st) st.textContent = idle;
    });
  });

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
  $$('input[data-lookup]').forEach((inp) => {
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
        $$('[data-fill]', form).forEach((el) => put(el, j.fill[el.dataset.fill]));
        $$('[data-fill-text]', form).forEach((el) => { const v = j.fill[el.dataset.fillText]; if (v) { el.textContent = v; const extra = el.closest('[data-lookup-extra]'); if (extra) extra.hidden = false; } });
        say(`Dados consultados em ${j.source}. Confira antes de continuar.`, 'ok');
      } catch (e) { say('Não foi possível consultar agora. Preencha manualmente.', 'error'); } finally { busy = false; btn.disabled = false; }
    };
    btn.addEventListener('click', (e) => { e.preventDefault(); run(true); });
    inp.addEventListener('input', () => { if (inp.value.replace(/\D/g, '').length === need) run(false); });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(true); } });
  });
  // Máscara de CEP
  $$('input[data-mask=cep]').forEach((inp) => inp.addEventListener('input', () => { const d = inp.value.replace(/\D/g, '').slice(0, 8); inp.value = d.length > 5 ? `${d.slice(0, 5)}-${d.slice(5)}` : d; }));

  // Lotes do evento: mostra o preço só na inscrição paga e o item só na doação de alimento. Sem JS, os dois aparecem.
  $$('select[data-lot-kind]').forEach((sel) => {
    const form = sel.form || document;
    const apply = () => { $$('[data-lot-show]', form).forEach((el) => { el.hidden = el.dataset.lotShow !== sel.value; }); };
    sel.addEventListener('change', apply); apply();
  });

  // Ingressos guardados no aparelho (uso sem internet): pertencem a uma conta. Ao sair ou ao entrar com outra
  // conta, a cópia é apagada. O dono fica gravado no próprio cache (não depende do localStorage).
  try {
    const owner = (document.body && document.body.dataset && document.body.dataset.account) || '';
    if (typeof caches !== 'undefined' && caches && caches.has) {
      caches.has('ingressos-v1').then((has) => (has ? caches.open('ingressos-v1').then((c) => c.match('/__ingressos-dono__')).then((res) => (res ? res.text() : '')).then((saved) => {
        // sem conta (saiu) ou cópia de outra conta: apaga. Cópia ainda sem dona gravada (sendo salva agora pelo service
        // worker nesta mesma visita): não mexe, para não apagar a lista que acabou de ser guardada
        if (!owner || (saved && saved !== owner)) return caches.delete('ingressos-v1');
        return null;
      }) : null)).catch(() => {});
      $$('form[action="/sair"]').forEach((f) => f.addEventListener('submit', () => {
        try { caches.delete('ingressos-v1'); } catch (e) { /* sem cache */ }
        try { if (navigator.serviceWorker && navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage({ type: 'clear-tickets' }); } catch (e) { /* sem service worker */ }
      }));
    }
  } catch (e) { /* navegador sem Cache Storage */ }

  // Envio automático ao escolher o arquivo (ex.: foto de perfil)
  $$('input[type=file][data-autosubmit]').forEach((inp) => inp.addEventListener('change', () => { if (inp.files.length) inp.form.submit(); }));

  // ---------- App instalável (PWA): Android, iPhone e computador ----------
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
  }
  const store = { get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* sem armazenamento */ } } };
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const ua = navigator.userAgent;
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);
  const inApp = /FBAN|FBAV|Instagram|Line\/|MicroMessenger|Snapchat|TikTok|WhatsApp|; wv\)/i.test(ua); // navegador embutido em outro app
  const isIOSSafari = isIOS && /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA/.test(ua) && !inApp;
  const isPhone = /iPhone|iPod/.test(ua) || (isAndroid && /Mobile/.test(ua));
  const mobile = isIOS || isAndroid;
  const banner = $('[data-install-banner]');
  const sheet = $('[data-install-sheet]');
  const sheetBody = $('[data-install-sheet-body]');
  const arrow = $('[data-ios-arrow]');
  let deferred = null;
  const SHARE = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-4px"><path d="M12 3v12M8 7l4-4 4 4"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg>';
  const copyBlock = (ghost) => `<p><button type="button" class="btn btn-block${ghost ? ' btn-ghost' : ''}" data-copy-url>Copiar endereço</button></p><p class="muted" data-copy-msg aria-live="polite"></p>`;
  function sheetHtml(kind) {
    const k = kind || (isIOS ? (isIOSSafari ? 'ios' : 'ios-other') : isAndroid ? (inApp ? 'android-inapp' : 'android') : 'desktop');
    if (k === 'ios') return `<ol><li>Toque em <strong>Compartilhar</strong> ${SHARE} ${isPhone ? '(na barra de baixo; nas versões mais novas, toque antes em <strong>⋯</strong>)' : '(no alto da tela)'}.</li><li>Role e toque em <strong>Adicionar à Tela de Início</strong>.</li><li>Toque em <strong>Adicionar</strong>. O ícone aparece junto dos seus apps.</li></ol>`;
    if (k === 'ios-other') return `<p>No iPhone, só o <strong>Safari</strong> instala sites na tela de início. Copie o endereço e cole no Safari (fora do WhatsApp, Instagram ou Chrome).</p>${copyBlock(false)}`;
    if (k === 'android-inapp') return `<p>Você abriu o site dentro de outro aplicativo. Para instalar:</p><ol><li>Toque nos <strong>três pontinhos ⋮</strong> e em <strong>Abrir no navegador</strong> (ou <strong>Abrir no Chrome</strong>).</li><li>No Chrome, toque em <strong>⋮</strong> e em <strong>Instalar aplicativo</strong>.</li></ol>${copyBlock(true)}`;
    if (k === 'android') return `<ol><li>Toque nos <strong>três pontinhos ⋮</strong> no canto de cima do Chrome.</li><li>Toque em <strong>Instalar aplicativo</strong> ou <strong>Adicionar à tela inicial</strong>.</li><li>Confirme em <strong>Instalar</strong>.</li></ol><p class="muted">Se a opção não aparecer, abra o endereço direto no Chrome.</p>`;
    return '<p>No computador, use o ícone de instalar na barra de endereço do Chrome ou do Edge.</p><p>Para o celular, veja o passo a passo e o QR Code em <a href="/instalar">Instalar o app</a>.</p>';
  }
  function openSheet(kind) {
    if (!sheet || !sheetBody) { location.href = '/instalar'; return; }
    sheetBody.innerHTML = sheetHtml(kind);
    const title = $('#install-sheet-title');
    if (title) title.textContent = (kind || '').startsWith('ios') || (!kind && isIOS) ? 'Instalar no iPhone' : (kind || '').startsWith('android') || (!kind && isAndroid) ? 'Instalar no Android' : 'Instalar o app';
    if (arrow) arrow.hidden = !((kind === 'ios' || (!kind && isIOSSafari)) && isPhone);
    sheet.hidden = false;
    const b = sheet.querySelector('[data-install-sheet-close]'); if (b) b.focus();
  }
  const closeSheet = () => { if (sheet) sheet.hidden = true; };
  const dismissedRecently = () => Number(store.get('install-dismissed') || 0) > Date.now() - 7 * 864e5;
  function refresh() {
    $$('[data-install-now]').forEach((el) => { el.hidden = standalone || !deferred; });
    $$('[data-install-done]').forEach((el) => { el.hidden = !standalone; });
    $$('[data-os]').forEach((c) => c.classList.toggle('is-mine', c.dataset.os === (isIOS ? 'ios' : isAndroid ? 'android' : 'desktop')));
    if (!banner) return;
    banner.hidden = !(!standalone && (mobile || deferred) && !dismissedRecently());
    banner.classList.toggle('at-top', !!$('.cookie')); // com o aviso de cookies embaixo, a faixa fica no topo
    const cta = banner.querySelector('[data-install]'); if (cta) cta.textContent = deferred ? 'Instalar' : 'Como instalar';
    const hint = $('[data-install-hint]'); if (hint && isIOS && !isIOSSafari) hint.textContent = 'Abra no Safari para instalar na tela de início.';
  }
  async function install() {
    if (deferred) {
      deferred.prompt();
      const choice = await deferred.userChoice.catch(() => null);
      deferred = null;
      if (choice && choice.outcome === 'accepted' && banner) banner.hidden = true;
      refresh();
      return;
    }
    openSheet();
  }
  async function copyUrl(btn) {
    const url = location.origin + location.pathname;
    const msg = sheet && sheet.querySelector('[data-copy-msg]');
    try { await navigator.clipboard.writeText(url); if (msg) msg.textContent = 'Endereço copiado. Abra o Safari (ou o Chrome) e cole na barra de endereço.'; btn.textContent = 'Copiado ✓'; } catch (e) { if (msg) msg.textContent = url; }
  }
  if (!standalone) window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; refresh(); });
  window.addEventListener('appinstalled', () => { deferred = null; if (banner) banner.hidden = true; refresh(); });
  document.addEventListener('click', (e) => {
    const t = e.target.closest && e.target.closest('[data-install],[data-ios-guide],[data-install-sheet-close],[data-install-close],[data-copy-url]');
    if (!t) { if (sheet && e.target === sheet) closeSheet(); return; }
    if (t.matches('[data-install]')) { e.preventDefault(); install(); }
    else if (t.matches('[data-ios-guide]')) openSheet('ios');
    else if (t.matches('[data-install-sheet-close]')) closeSheet();
    else if (t.matches('[data-install-close]')) { if (banner) banner.hidden = true; store.set('install-dismissed', String(Date.now())); }
    else if (t.matches('[data-copy-url]')) copyUrl(t);
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && sheet && !sheet.hidden) closeSheet(); });
  // iPhone/iPad: o guia aparece sozinho uma vez (como não há aviso automático do navegador)
  // Não nas telas de uso rápido (leitor de QR Code da equipe, ingresso) nem com o leitor aberto: o guia ficaria por
  // trás da câmera e roubaria o foco
  const busyScreen = () => !!$('[data-scanner]') || !!$('[data-ticket]') || !!(document.documentElement && document.documentElement.classList && document.documentElement.classList.contains('scanner-open'));
  if (isIOS && !standalone && !store.get('ios-guia-visto') && !$('.cookie') && !busyScreen()) {
    setTimeout(() => { if (sheet && sheet.hidden && !busyScreen()) { openSheet(); store.set('ios-guia-visto', '1'); } }, 1500);
  }
  if (standalone) document.documentElement.classList.add('is-app');
  refresh();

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

  // Copiar o conteúdo atual de um campo (rascunhos do agente de divulgação, já com as edições)
  $$('[data-copy-from]').forEach((b) => b.addEventListener('click', async () => {
    const src = document.getElementById(b.dataset.copyFrom); if (!src) return;
    const label = b.textContent;
    try { await navigator.clipboard.writeText(src.value); b.textContent = b.dataset.copied || 'Copiado!'; } catch (e) { src.focus(); src.select(); b.textContent = 'Selecione e copie'; }
    setTimeout(() => { b.textContent = label; }, 2500);
  }));
  // Campanhas: botões que inserem {nome}, {evento}, {data} e {link} na posição do cursor (sem JS, digita-se)
  $$('[data-vars-for]').forEach((box) => {
    const ta = document.getElementById(box.dataset.varsFor); if (!ta) return;
    box.hidden = false;
    $$('[data-insert-var]', box).forEach((b) => b.addEventListener('click', () => {
      const v = b.dataset.insertVar || ''; const s = typeof ta.selectionStart === 'number' ? ta.selectionStart : ta.value.length; const e = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : s;
      ta.value = ta.value.slice(0, s) + v + ta.value.slice(e); ta.focus(); try { ta.selectionStart = ta.selectionEnd = s + v.length; } catch (err) { /* campo sem seleção */ }
    }));
  });
  // Contador do X (links contam 23 caracteres)
  $$('textarea[data-x-count]').forEach((ta) => {
    const hint = document.getElementById(ta.id + '-hint'); if (!hint) return;
    ta.addEventListener('input', () => {
      const n = ta.value.replace(/\b(?:https?:\/\/|www\.)[^\s<>"']+/gi, 'x'.repeat(23)).length;
      hint.textContent = n + ' de 280 caracteres (no X, cada link conta 23).' + (n > 280 ? ' Passou do limite.' : '');
    });
  });

  // Atendente virtual: sem JS é um formulário comum; aqui vira painel com botão (aria-expanded), foco
  // gerenciado (abre no campo da pergunta, Esc fecha e volta ao botão) e respostas anunciadas (aria-live).
  // Pergunta e resposta entram como texto (textContent): nada da resposta vira HTML.
  $$('[data-ai-chat]').forEach((box) => {
    const toggle = $('[data-ai-chat-open]', box); const panel = $('[data-ai-chat-panel]', box);
    const form = $('[data-ai-chat-form]', box); const log = $('[data-ai-chat-log]', box);
    const status = $('[data-ai-chat-status]', box); const closeBtn = $('[data-ai-chat-close]', box);
    const contact = $('[data-ai-contact]', box); const contactMsg = $('[data-ai-contact-msg]', box);
    if (!toggle || !panel || !form || !log || !window.fetch || !window.URLSearchParams) return;
    const ta = $('textarea', form); const send = $('button', form); const openLabel = toggle.textContent; const sendLabel = send.textContent;
    const hintId = ta.getAttribute('aria-describedby') || '';
    // Status visível (e anunciado): validação, "buscando" e avisos; ligado ao campo enquanto houver mensagem
    const say = (t, invalid = false) => {
      if (status) status.textContent = t;
      ta.setAttribute('aria-describedby', t && status ? `${hintId} ${status.id}`.trim() : hintId);
      if (invalid) ta.setAttribute('aria-invalid', 'true'); else ta.removeAttribute('aria-invalid');
    };
    let busy = false;
    const setBusy = (on) => {
      busy = on; // aria-disabled em vez de disabled: o botão com o foco não some do teclado durante a espera
      if (on) { send.setAttribute('aria-disabled', 'true'); send.textContent = 'Buscando…'; } else { send.removeAttribute('aria-disabled'); send.textContent = sendLabel; }
    };
    const openContact = (q) => { if (contactMsg && !contactMsg.value) contactMsg.value = q; if (contact) contact.open = true; };
    const setOpen = (open) => {
      panel.hidden = !open; toggle.setAttribute('aria-expanded', String(open));
      toggle.textContent = open ? 'Fechar o atendente virtual' : openLabel;
      (open ? ta : toggle).focus();
    };
    panel.hidden = true; toggle.hidden = false; toggle.setAttribute('aria-expanded', 'false'); if (closeBtn) closeBtn.hidden = false;
    toggle.addEventListener('click', () => setOpen(panel.hidden));
    if (closeBtn) closeBtn.addEventListener('click', () => setOpen(false));
    panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); setOpen(false); } });
    const bubble = (cls, who, text) => {
      const d = document.createElement('div'); d.className = 'ai-msg ' + cls;
      const s = document.createElement('strong'); s.textContent = who;
      const p = document.createElement('p'); p.className = 'ai-answer'; p.textContent = text;
      d.appendChild(s); d.appendChild(p); log.appendChild(d); log.scrollTop = log.scrollHeight;
    };
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      const q = ta.value.trim();
      if (q.length < 3) { say('Escreva sua pergunta (pelo menos 3 caracteres).', true); ta.focus(); return; }
      setBusy(true); say('Buscando a resposta… pode levar alguns segundos.');
      bubble('ai-msg-q', 'Você', q);
      try {
        const r = await fetch(form.action, { method: 'POST', headers: { Accept: 'application/json' }, credentials: 'same-origin', body: new URLSearchParams(new FormData(form)) });
        if (!(r.headers.get('content-type') || '').includes('application/json')) throw new Error('resposta inesperada');
        const j = await r.json();
        const invalid = j.error === 'empty' || j.error === 'too_long';
        if (j.ok && (j.outcome === 'limit' || j.outcome === 'error')) {
          // aviso do sistema (limite ou falha técnica): não é resposta da IA
          bubble('ai-msg-err', 'Aviso', j.answer); openContact(q);
          say('O atendente virtual está indisponível agora. Você pode falar com o organizador logo abaixo.');
        } else if (j.ok) {
          bubble('ai-msg-a', j.ai ? 'Atendente virtual (resposta gerada por IA)' : 'Atendente virtual', j.answer);
          ta.value = '';
          if (!j.known) { openContact(q); say('Não encontrei a resposta nas informações do evento. Você pode falar com o organizador logo abaixo.'); } else say('');
        } else { bubble('ai-msg-err', 'Aviso', j.message || 'Não foi possível responder agora.'); say(invalid ? j.message : '', invalid); }
      } catch (err) { bubble('ai-msg-err', 'Aviso', 'Não foi possível enviar a pergunta. Recarregue a página e tente de novo.'); say(''); }
      setBusy(false); ta.focus();
    });
  });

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

  // Trilha oficial (rodapé): música de fundo com botão Ouvir/Pausar no lugar do tocador do navegador.
  // - Nas páginas com data-trilha-auto (público e atleta) começa sozinha: tenta tocar ao abrir e, se o navegador
  //   bloquear som automático (primeira visita, iPhone, Firefox), começa no primeiro toque, clique ou tecla na página.
  // - Continua de onde estava ao trocar de página (sessionStorage). Enquanto toca, um botão no topo permite pausar.
  // - Quem pausa não ouve de novo sozinho, nem nas próximas visitas (localStorage), até apertar Ouvir.
  // - Com economia de dados ligada no celular, não começa sozinha (o arquivo tem 3,7 MB).
  (() => {
    const box = $('[data-trilha]'); const audio = box && $('[data-trilha-audio]', box);
    const btn = box && $('[data-trilha-btn]', box); const label = box && $('[data-trilha-label]', box);
    if (!audio || !btn || !label || typeof audio.play !== 'function') return;
    const KEY = 'trilha-v1'; const OFF = 'trilha-desligada'; const ico = $('.trilha-ico', btn);
    const auto = box.dataset.trilhaAuto === '1';
    let wants = false; let top = null;
    audio.removeAttribute('controls'); btn.hidden = false; audio.volume = 0.5;
    const off = (v) => { try { if (v === undefined) return localStorage.getItem(OFF) === '1'; if (v) localStorage.setItem(OFF, '1'); else localStorage.removeItem(OFF); } catch { /* modo privado */ } return false; };
    const store = () => { try { sessionStorage.setItem(KEY, JSON.stringify({ on: wants, t: audio.currentTime || 0, at: Date.now() })); } catch { /* modo privado */ } };
    // primeiro gesto da pessoa na página: é quando o navegador libera o som
    const GESTURES = ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown'];
    const onGesture = (e) => {
      if (!wants || !audio.paused) { disarm(); return; }
      if (e.target && e.target.closest && e.target.closest('[data-trilha-btn], .trilha-top, .trilha-aviso-fechar')) return; // o próprio botão decide
      audio.play().then(disarm, () => { /* ainda bloqueado: tenta no próximo gesto */ });
    };
    const arm = () => GESTURES.forEach((t) => document.addEventListener(t, onGesture, true));
    function disarm() { GESTURES.forEach((t) => document.removeEventListener(t, onGesture, true)); }
    // Celular (e PC na primeira visita): o navegador só libera som depois de um toque; rolar a página não conta.
    // Uma faixa logo abaixo do topo convida ao toque (qualquer toque na página também inicia) e tem o × "sem música".
    let hint = null; let resumed = false;
    const hideHint = () => { if (hint) { hint.remove(); hint = null; } };
    const showHint = () => {
      const bar = $('.topbar'); if (hint || !wants || !bar) return;
      const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
      hint = document.createElement('div'); hint.className = 'trilha-aviso';
      const play = document.createElement('button'); play.type = 'button'; play.className = 'trilha-aviso-tocar';
      play.textContent = `♪ ${coarse ? 'Toque' : 'Clique'} para ${resumed ? 'continuar a música' : 'ouvir a trilha oficial'}`;
      play.addEventListener('click', () => { wants = true; off(false); audio.play().catch(() => {}); });
      const no = document.createElement('button'); no.type = 'button'; no.className = 'trilha-aviso-fechar';
      no.setAttribute('aria-label', 'Sem música'); no.title = 'Sem música'; no.textContent = '×';
      no.addEventListener('click', () => { wants = false; off(true); disarm(); hideHint(); sync(); store(); });
      hint.append(play, no); bar.append(hint);
      document.documentElement.style.setProperty('--trilha-aviso-h', `${hint.offsetHeight}px`);
    };
    const start = () => audio.play().catch(() => { sync(); arm(); showHint(); });
    const topButton = () => {
      if (top) return top;
      const bar = $('.topbar-in'); if (!bar) return null;
      top = document.createElement('button'); top.type = 'button'; top.className = 'trilha-top';
      top.append(document.createElement('span'), document.createElement('span'));
      top.addEventListener('click', () => toggle());
      bar.insertBefore(top, $('.menu-toggle', bar));
      return top;
    };
    const sync = () => {
      const on = !audio.paused;
      btn.setAttribute('aria-pressed', String(on)); label.textContent = on ? 'Pausar' : 'Ouvir'; if (ico) ico.textContent = on ? '❚❚' : '▶';
      if (on || wants || top) { // esperando o primeiro toque ou pausada: o botão do topo fica como "Tocar música"
        const t = topButton(); if (!t) return;
        t.setAttribute('aria-pressed', String(on));
        t.setAttribute('aria-label', on ? 'Pausar música de fundo' : 'Tocar música de fundo');
        t.firstChild.textContent = on ? '♪ ❚❚' : '♪ ▶'; t.lastChild.textContent = on ? 'Pausar música' : 'Tocar música';
      }
    };
    function toggle() {
      if (audio.paused) { wants = true; off(false); audio.play().catch(() => sync()); } else { wants = false; off(true); disarm(); hideHint(); audio.pause(); }
      sync(); store();
    }
    btn.addEventListener('click', toggle);
    audio.addEventListener('play', () => { wants = true; hideHint(); disarm(); sync(); store(); });
    audio.addEventListener('pause', () => { sync(); store(); });
    window.addEventListener('pagehide', store);
    document.addEventListener('visibilitychange', () => { if (document.hidden) store(); });
    let saved = null; try { saved = JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch { saved = null; }
    const saveData = Boolean(navigator.connection && navigator.connection.saveData);
    if (saved && saved.on && Date.now() - saved.at < 30 * 60000) { // vinha tocando na página anterior: continua
      wants = true; resumed = true;
      // ponto da música: onde estava + o tempo da troca de página. O iPhone só carrega o áudio depois do toque,
      // então tenta tocar já e posiciona quando os dados chegarem (sem esperar por eles para pedir o toque).
      const at = Number(saved.t || 0) + Math.min(10, (Date.now() - saved.at) / 1000);
      const seek = () => { try { audio.currentTime = audio.duration ? at % audio.duration : at; } catch { /* volta do início */ } };
      if (audio.readyState >= 1) seek(); else audio.addEventListener('loadedmetadata', seek, { once: true });
      audio.preload = 'auto'; start(); sync();
    } else if (auto && !off() && !saveData) { // começa sozinha (quem pausou antes fica sem música)
      wants = true; audio.preload = 'auto'; start(); sync();
    }
  })();

  // Administração › Saúde do servidor: linha que acompanha o ponteiro (ou as setas do teclado) nos gráficos e
  // atualização da tela a cada 30 s sem recarregar a página. Sem JS, a tabela abaixo dos gráficos tem os mesmos números.
  const healthCharts = (root) => $$('.hc-plot[data-pts]', root).forEach((plot) => {
    let pts; try { pts = JSON.parse(plot.dataset.pts); } catch { return; }
    const cross = $('.hc-x', plot); const dot = $('.hc-dot', plot); const tip = $('.hc-tip', plot);
    if (!Array.isArray(pts) || !pts.length || !cross || !dot || !tip) return;
    let cur = pts.length - 1;
    const off = () => { cross.hidden = true; dot.hidden = true; tip.hidden = true; };
    const show = (i) => {
      cur = Math.max(0, Math.min(pts.length - 1, i));
      const [x, y, when, val, more] = pts[cur];
      cross.style.left = `${x}%`; dot.style.left = `${x}%`; dot.style.top = `${y}%`;
      const head = document.createElement('div'); const key = document.createElement('span'); key.className = 'hc-key';
      const v = document.createElement('strong'); v.textContent = val; head.append(key, v); // valor primeiro, o resto depois
      if (more) head.append(document.createTextNode(` · ${more}`));
      const t = document.createElement('small'); t.textContent = when;
      tip.replaceChildren(head, t);
      cross.hidden = false; dot.hidden = false; tip.hidden = false;
      const w = plot.clientWidth; const h = plot.clientHeight; const px = (x / 100) * w; const py = (y / 100) * h;
      tip.style.left = `${Math.max(0, Math.min(w - tip.offsetWidth, px > w / 2 ? px - tip.offsetWidth - 12 : px + 12))}px`;
      tip.style.top = `${py < h * 0.45 ? py + 12 : Math.max(-8, py - tip.offsetHeight - 12)}px`;
    };
    plot.addEventListener('pointermove', (e) => {
      const r = plot.getBoundingClientRect(); if (!r.width) return;
      const fx = ((e.clientX - r.left) / r.width) * 100;
      let best = 0; for (let i = 1; i < pts.length; i++) if (Math.abs(pts[i][0] - fx) < Math.abs(pts[best][0] - fx)) best = i;
      show(best);
    });
    plot.addEventListener('pointerleave', () => { if (document.activeElement !== plot) off(); });
    plot.addEventListener('focus', () => show(cur));
    plot.addEventListener('blur', off);
    plot.addEventListener('keydown', (e) => {
      const go = { ArrowLeft: cur - 1, ArrowRight: cur + 1, Home: 0, End: pts.length - 1 }[e.key];
      if (go !== undefined) { e.preventDefault(); show(go); } else if (e.key === 'Escape') plot.blur();
    });
  });
  const healthLive = $('[data-health-refresh]');
  if (healthLive) {
    healthCharts(healthLive);
    const every = Math.max(15, Number(healthLive.dataset.healthRefresh) || 30) * 1000;
    let busy = false;
    setInterval(async () => {
      if (busy || document.hidden || !window.fetch) return;
      if (healthLive.contains(document.activeElement) && document.activeElement.matches('.hc-plot')) return; // quem lê pelo teclado não perde o ponto
      busy = true; healthLive.classList.add('is-refreshing'); // mantém o desenho anterior, mais claro, até chegar o novo
      try {
        const u = new URL(location.href); u.searchParams.set('parcial', '1'); u.hash = '';
        const res = await fetch(u, { credentials: 'same-origin', headers: { accept: 'text/html' } });
        if (res.ok && !res.redirected) {
          const open = $$('details[open][id]', healthLive).map((d) => d.id);
          healthLive.innerHTML = await res.text();
          open.forEach((id) => { const d = document.getElementById(id); if (d) d.open = true; });
          healthCharts(healthLive);
        }
      } catch { /* sem conexão: tenta de novo na próxima volta */ } finally { busy = false; healthLive.classList.remove('is-refreshing'); }
    }, every);
  }
})();
