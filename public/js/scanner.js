// Leitor de QR Code da equipe (aba "Kits e check-in"). Melhoria progressiva: sem JavaScript ou sem câmera,
// a busca por QR Code, número, nome ou CPF da página continua funcionando.
// - Câmera traseira (getUserMedia, facingMode "environment"). A imagem nunca sai do aparelho: só o texto lido
//   é consultado no servidor.
// - Decodificação: BarcodeDetector (formato qr_code) quando o navegador tem; senão jsQR (carregado só quando
//   precisa, de /static/vendor), lendo cerca de 8 quadros por segundo de um canvas.
// - Resultado: cartão verde (pode entregar), âmbar (já entregue) ou vermelho (não confirmada, cancelada,
//   outro evento, não reconhecido), com sinal sonoro, vibração e anúncio para leitor de tela.
//   A mesma leitura é ignorada por 3 segundos (e enquanto o cartão dela estiver na tela).
// - QR Code que nem tem formato de ingresso (patrocinador, Pix, rede social) é recusado aqui mesmo, sem consultar o
//   servidor (e sem contar para o limite contra varredura).
// - Acessibilidade: Esc fecha e o Tab fica preso no leitor enquanto ele está aberto; ao trocar o cartão, o foco vai
//   para a ação principal ("Entregar kit") ou para o título do cartão novo.
(function () {
  const root = document.querySelector('[data-scanner]');
  const overlay = document.querySelector('[data-scanner-overlay]');
  if (!root || !overlay) return;
  const pick = (s) => overlay.querySelector(s);
  const video = pick('[data-scanner-video]');
  const msg = pick('[data-scanner-msg]');
  const result = pick('[data-scanner-result]');
  const live = pick('[data-scanner-live]');
  const btnClose = pick('[data-scanner-close]');
  const btnTorch = pick('[data-scanner-torch]');
  const btnSwitch = pick('[data-scanner-switch]');
  const btnRetry = pick('[data-scanner-retry]');
  const openBtn = root.querySelector('[data-scanner-open]');
  const support = root.querySelector('[data-scanner-support]');
  if (!video || !msg || !result || !openBtn) return;

  // A tela do leitor fica fora do conteúdo da página (que cria o seu próprio empilhamento): assim cobre o topo e os avisos
  if (document.body && overlay.parentNode !== document.body) document.body.appendChild(overlay);

  const md = navigator.mediaDevices;
  const canCamera = !!(md && typeof md.getUserMedia === 'function');
  const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  root.hidden = false;
  if (window.isSecureContext === false && support) support.textContent = 'A câmera só funciona com o site aberto em endereço seguro (https://). Use a busca abaixo.';
  else if (!canCamera && support) support.textContent = 'Este navegador não permite usar a câmera aqui. Use a busca abaixo ou um leitor de QR Code.';

  const FRAME_MS = 125; // ~8 leituras por segundo
  const SAME_MS = 3000;
  let stream = null; let track = null; let timer = 0; let detector = null; let jsqrLoading = null; let canvas = null; let ctx = null;
  let busy = false; let paused = false; let lastText = ''; let lastAt = 0; let shownText = ''; let audio = null; let torchOn = false;
  let devices = []; let devIdx = 0; let opener = null; let seq = 0;

  const say = (t) => { msg.textContent = t; };
  const announce = (t) => { if (!live) return; live.textContent = ''; setTimeout(() => { live.textContent = t; }, 60); };
  const make = (tag, cls, text) => { const x = document.createElement(tag); if (cls) x.className = cls; if (text != null) x.textContent = text; return x; };

  // ---------- som e vibração ----------
  function unlockAudio() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      audio = audio || new AC();
      if (audio.state === 'suspended' && audio.resume) audio.resume();
    } catch (e) { audio = null; }
  }
  function beep(kind) {
    try {
      unlockAudio();
      if (!audio) return;
      const tones = kind === 'ok' ? [[880, 0, 0.12], [1320, 0.13, 0.1]] : kind === 'warn' ? [[520, 0, 0.12], [520, 0.2, 0.12]] : [[200, 0, 0.4]];
      tones.forEach(([f, at, d]) => {
        const o = audio.createOscillator(); const g = audio.createGain();
        o.type = kind === 'error' ? 'square' : 'sine'; o.frequency.value = f; g.gain.value = 0.12;
        o.connect(g); g.connect(audio.destination);
        const t0 = audio.currentTime + at; o.start(t0); o.stop(t0 + d);
      });
    } catch (e) { /* sem som neste aparelho */ }
  }
  function feedback(tone) {
    const kind = tone === 'ok' ? 'ok' : tone === 'warn' ? 'warn' : 'error';
    beep(kind);
    try { if (navigator.vibrate) navigator.vibrate(kind === 'ok' ? 80 : kind === 'warn' ? [60, 80, 60] : [220, 100, 220]); } catch (e) { /* sem vibração */ }
  }

  // ---------- câmera ----------
  function cameraError(err) {
    const n = err && err.name;
    if (n === 'NotAllowedError' || n === 'SecurityError' || n === 'PermissionDeniedError') {
      return isIOS
        ? 'A câmera não foi liberada. No iPhone, abra Ajustes › Safari › Câmera (no iOS 18 ou mais novo: Ajustes › Apps › Safari › Câmera) e escolha "Permitir" — ou, no Safari, toque em "aA" na barra de endereço › Ajustes do Site › Câmera. Depois toque em "Abrir a câmera de novo". Ou feche e use a busca por nome, número ou CPF.'
        : 'A câmera não foi liberada. Toque no ícone à esquerda do endereço do site (cadeado ou ajustes) › Permissões › Câmera › Permitir. No app instalado: Configurações do celular › Apps › Chrome › Permissões › Câmera. Depois toque em "Abrir a câmera de novo". Ou feche e use a busca por nome, número ou CPF.';
    }
    if (n === 'NotFoundError' || n === 'OverconstrainedError' || n === 'DevicesNotFoundError') return 'Nenhuma câmera encontrada neste aparelho. Use a busca por nome, número ou CPF.';
    if (n === 'NotReadableError' || n === 'TrackStartError' || n === 'AbortError') return 'A câmera está sendo usada por outro aplicativo. Feche-o e toque em "Abrir a câmera de novo". Ou use a busca por nome, número ou CPF.';
    return 'Não foi possível abrir a câmera. Use a busca por nome, número ou CPF.';
  }
  // Sem imagem da câmera, o quadro de mira some (senão parece que a câmera está funcionando)
  const noCamera = (on) => { try { overlay.classList[on ? 'add' : 'remove']('no-camera'); } catch (e) { /* navegador antigo */ } };
  function stopCamera() {
    clearTimeout(timer); timer = 0;
    if (stream) stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) { /* já parada */ } });
    stream = null; track = null; torchOn = false;
    try { video.srcObject = null; } catch (e) { /* navegador antigo */ }
  }
  async function startCamera(deviceId) {
    stopCamera();
    if (btnRetry) btnRetry.hidden = true;
    if (window.isSecureContext === false) { noCamera(true); say('A câmera só funciona com o site aberto em endereço seguro (https://). Abra o endereço com https ou use a busca.'); return; }
    if (!canCamera) { noCamera(true); say('Este navegador não permite usar a câmera aqui. Use a busca por nome, número ou CPF, ou um leitor de QR Code.'); return; }
    say('Abrindo a câmera…');
    const video0 = deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } };
    try { stream = await md.getUserMedia({ audio: false, video: video0 }); } catch (err) { noCamera(true); say(cameraError(err)); if (btnRetry) btnRetry.hidden = false; return; }
    noCamera(false);
    if (overlay.hidden) { stopCamera(); return; } // fechou enquanto abria
    track = (stream.getVideoTracks && stream.getVideoTracks()[0]) || null;
    video.setAttribute('playsinline', ''); video.muted = true; video.srcObject = stream;
    try { await video.play(); } catch (e) { /* alguns navegadores começam sozinhos */ }
    setupTools();
    await setupDecoder();
    if (!detector && !window.jsQR) { say('Não foi possível carregar o leitor de QR Code. Use a busca por nome, número ou CPF.'); return; }
    say(paused ? 'Leitura pausada.' : 'Aponte a câmera para o QR Code do ingresso.');
    loop();
  }
  function setupTools() {
    if (btnTorch) {
      let caps = {};
      try { caps = track && track.getCapabilities ? track.getCapabilities() : {}; } catch (e) { caps = {}; }
      btnTorch.hidden = !caps.torch; btnTorch.setAttribute('aria-pressed', 'false'); btnTorch.textContent = 'Lanterna';
    }
    if (btnSwitch && md && md.enumerateDevices) {
      md.enumerateDevices().then((list) => {
        devices = list.filter((x) => x.kind === 'videoinput');
        btnSwitch.hidden = devices.length < 2;
        const cur = track && track.getSettings ? track.getSettings().deviceId : null;
        const i = devices.findIndex((x) => x.deviceId === cur);
        devIdx = i >= 0 ? i : 0;
      }).catch(() => { btnSwitch.hidden = true; });
    }
  }
  async function setupDecoder() {
    if (detector || window.jsQR) return;
    if ('BarcodeDetector' in window) {
      try {
        const formats = window.BarcodeDetector.getSupportedFormats ? await window.BarcodeDetector.getSupportedFormats() : ['qr_code'];
        if (formats.indexOf('qr_code') >= 0) { detector = new window.BarcodeDetector({ formats: ['qr_code'] }); return; }
      } catch (e) { detector = null; }
    }
    await loadJsQR();
  }
  function loadJsQR() {
    if (window.jsQR) return Promise.resolve();
    if (!jsqrLoading) {
      jsqrLoading = new Promise((resolve) => {
        const s = document.createElement('script');
        s.src = root.dataset.jsqr; s.async = true;
        s.onload = () => resolve();
        s.onerror = () => { jsqrLoading = null; resolve(); };
        (document.head || document.body).appendChild(s);
      });
    }
    return jsqrLoading;
  }
  async function decodeFrame() {
    if (detector) { const codes = await detector.detect(video); return codes && codes.length ? codes[0].rawValue : null; }
    if (!window.jsQR) return null;
    const vw = video.videoWidth; const vh = video.videoHeight;
    if (!vw || !vh) return null;
    const scale = Math.min(1, 720 / Math.max(vw, vh));
    const w = Math.round(vw * scale); const h = Math.round(vh * scale);
    if (!canvas) { canvas = document.createElement('canvas'); ctx = canvas.getContext('2d', { willReadFrequently: true }); }
    if (!ctx) return null;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    ctx.drawImage(video, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h);
    const code = window.jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' });
    return code && code.data ? code.data : null;
  }
  function loop() {
    clearTimeout(timer);
    if (!stream || overlay.hidden) return;
    timer = setTimeout(async () => {
      if (!paused && !busy && video.readyState >= 2) {
        let text = null;
        try { text = await decodeFrame(); } catch (e) { text = null; }
        if (text) handle(String(text));
      }
      loop();
    }, FRAME_MS);
  }

  // ---------- leitura e consulta ----------
  // Formato do ingresso: o endereço …/k/<código> ou só o código (o servidor confere de novo)
  const TICKET = /\/k\/[A-Za-z0-9_-]{16,64}(?:[/?#]|$)/;
  const BARE = /^[A-Za-z0-9_-]{16,64}$/;
  const looksLikeTicket = (t) => TICKET.test(String(t).trim()) || BARE.test(String(t).trim());
  function handle(text) {
    const now = Date.now();
    if (text === shownText || (text === lastText && now - lastAt < SAME_MS)) return; // mesma leitura repetida
    lastText = text; lastAt = now;
    if (!looksLikeTicket(text)) { // patrocinador, Pix, rede social…: nem consulta o servidor
      show({ status: 'unknown', tone: 'danger', title: 'QR Code não reconhecido', message: 'Este QR Code não é um ingresso. Aponte para o QR Code do ingresso (em Meus ingressos) ou use a busca por nome, número ou CPF.' }, text);
      return;
    }
    lookup(text);
  }
  const currentPoint = () => { const sel = document.querySelector('.op-search select[name=ponto]'); return sel ? sel.value : (root.dataset.point || ''); };
  async function getJson(url, opts) {
    try {
      const res = await fetch(url, Object.assign({ credentials: 'same-origin', cache: 'no-store' }, opts));
      const type = (res.headers && res.headers.get('content-type')) || '';
      return { status: res.status, data: type.indexOf('application/json') >= 0 ? await res.json() : null };
    } catch (e) { return { status: 0, data: null }; }
  }
  const offlineCard = (status) => ({ tone: 'danger', title: status ? 'Sessão expirada' : 'Sem conexão', message: status ? 'Feche o leitor, recarregue a página e entre de novo.' : 'Não foi possível consultar. Confira a internet e tente de novo, ou use a busca.' });
  async function lookup(text) {
    busy = true; say('Consultando…');
    const { status, data } = await getJson(`${root.dataset.lookup}?q=${encodeURIComponent(text)}`, { headers: { Accept: 'application/json' } });
    busy = false;
    show(data || offlineCard(status), data ? text : '');
  }

  function field(name, label, type) {
    const id = `scan-${name}-${++seq}`;
    const wrap = make('div', type === 'checkbox' ? 'field field-check' : 'field');
    const inp = make('input'); inp.type = type || 'text'; inp.name = name; inp.id = id;
    if (type === 'checkbox') inp.value = '1'; else inp.autocomplete = 'off';
    const lab = make('label', null, label); lab.htmlFor = id;
    if (type === 'checkbox') { wrap.appendChild(inp); wrap.appendChild(lab); } else { wrap.appendChild(lab); wrap.appendChild(inp); }
    return wrap;
  }
  function postForm(url, form) {
    const body = new URLSearchParams();
    body.set('_csrf', root.dataset.csrf || ''); body.set('ponto', currentPoint());
    if (form && typeof FormData === 'function') new FormData(form).forEach((v, k) => { if (typeof v === 'string') body.append(k, v); });
    return getJson(url, { method: 'POST', body, headers: { Accept: 'application/json' } });
  }
  function deliverAction(d) {
    const form = make('form', 'stack scan-form'); form.method = 'post'; form.action = d.action.url;
    if (d.action.donation) form.appendChild(field('donation_received', `Doação: ${d.action.donation} — recebida?`, 'checkbox'));
    if (d.action.allowThird) {
      const det = make('details'); det.appendChild(make('summary', null, 'Retirado por outra pessoa'));
      det.appendChild(field('third_name', 'Nome de quem retira')); det.appendChild(field('third_doc', 'Documento de quem retira'));
      form.appendChild(det);
    }
    const btn = make('button', 'btn btn-lg btn-block btn-xl', d.action.label || 'Entregar kit'); btn.type = 'submit';
    form.appendChild(btn);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (busy) return;
      busy = true; btn.disabled = true; say('Registrando a entrega…');
      const { status, data } = await postForm(d.action.url, form);
      busy = false;
      if (data && data.ok) showDone(data.message, data.receiptUrl);
      else { btn.disabled = false; showProblem(data && data.error ? data.error : offlineCard(status).message); }
    });
    return form;
  }
  function signAction(d) {
    const a = make('a', 'btn btn-lg btn-block btn-xl', d.action.label || 'Entregar kit (com assinatura)');
    const p = currentPoint();
    a.href = `${d.action.url}?leitor=1${p ? `&ponto=${encodeURIComponent(p)}` : ''}`;
    a.addEventListener('click', () => stopCamera());
    return a;
  }
  function presenceAction(d) {
    const b = make('button', 'btn btn-ghost btn-block', 'Registrar presença'); b.type = 'button';
    b.addEventListener('click', async () => {
      if (busy) return;
      busy = true; b.disabled = true;
      const { status, data } = await postForm(d.presence.url, null);
      busy = false;
      if (data && data.ok) { b.textContent = 'Presença registrada'; say(data.message); announce(data.message); feedback('ok'); } else { b.disabled = false; showProblem(data && data.error ? data.error : offlineCard(status).message); }
    });
    return b;
  }
  function nextButton() {
    const b = make('button', 'btn btn-ghost btn-block', 'Ler o próximo'); b.type = 'button';
    b.addEventListener('click', resume);
    return b;
  }
  function card(tone, title, message) {
    const c = make('article', `scan-card tone-${tone}`);
    c.setAttribute('aria-label', title);
    const h = make('h3', null, title); h.setAttribute('tabindex', '-1');
    c.appendChild(h);
    if (message) c.appendChild(make('p', null, message));
    return c;
  }
  function show(d, text) {
    const tone = d.tone === 'ok' ? 'ok' : d.tone === 'warn' ? 'warn' : 'danger';
    const c = card(tone, d.title || 'Resultado', d.message);
    const p = d.person;
    if (p) {
      c.appendChild(make('p', 'scan-name', `${p.name}${p.bib ? ` · nº ${p.bib}` : ''}`));
      const dl = make('dl', 'scan-data');
      const row = (k, v) => { if (!v) return; const box = make('div'); box.appendChild(make('dt', null, k)); box.appendChild(make('dd', null, v)); dl.appendChild(box); };
      row('CPF', p.cpf); row('Modalidade', `${p.modality || ''}${p.category ? ` · ${p.category}` : ''}`);
      row('Kit', p.kit ? `${p.kit}${p.size ? ` · camiseta ${p.size}` : ''}` : 'Sem kit');
      if (p.extras && p.extras.length) row('Produtos extras', p.extras.join('; '));
      row('Doação', p.donation); row('Responsável', p.guardian); row('Situação', p.statusLabel);
      if (d.pickup && d.pickup.method) row('Como foi entregue', d.pickup.method);
      if (d.pickup && d.pickup.ack) row('Confirmação do atleta', d.pickup.ack);
      row('Presença', d.checkin ? `registrada ${d.checkin.at}` : '');
      c.appendChild(dl);
    }
    const actions = make('div', 'scan-actions');
    if (d.status === 'ok' && d.action) actions.appendChild(d.action.type === 'link' ? signAction(d) : deliverAction(d));
    if (d.presence) actions.appendChild(presenceAction(d));
    if (d.pickup && d.pickup.receiptUrl) { const a = make('a', 'btn btn-ghost btn-block', 'Ver comprovante da retirada'); a.href = d.pickup.receiptUrl; actions.appendChild(a); }
    actions.appendChild(nextButton());
    c.appendChild(actions);
    result.textContent = ''; result.appendChild(c);
    shownText = text || '';
    paused = d.status === 'ok'; // com "pode entregar", espera a ação; nos demais, continua lendo outros códigos
    say(d.status === 'ok' ? 'Confira os dados e entregue o kit.' : 'Lendo o próximo código…');
    announce(`${d.title || ''}${p ? `: ${p.name}` : ''}`);
    feedback(tone);
    reveal(c, d.status === 'ok' ? actions.querySelector('button[type=submit], a.btn') : null);
  }
  /** Mostra o cartão novo: câmera menor (o cartão e o botão principal cabem na tela), rola até ele e leva o foco para
   * a ação principal (ou para o título), sem deixar o foco cair fora do leitor. */
  function reveal(c, primary) {
    try { overlay.classList.add('has-result'); } catch (e) { /* navegador antigo */ }
    try { if (c.scrollIntoView) c.scrollIntoView({ block: 'start' }); } catch (e) { /* sem rolagem suave */ }
    const target = primary || c.querySelector('h3');
    try { if (target && target.focus) target.focus({ preventScroll: true }); } catch (e) { if (target && target.focus) target.focus(); }
  }
  function showDone(message, receiptUrl) {
    const c = card('ok', 'Kit entregue', message);
    const actions = make('div', 'scan-actions');
    if (receiptUrl) { const a = make('a', 'btn btn-ghost btn-block', 'Ver comprovante'); a.href = receiptUrl; actions.appendChild(a); }
    actions.appendChild(nextButton());
    c.appendChild(actions);
    result.textContent = ''; result.appendChild(c);
    shownText = ''; paused = false;
    if (stream) say('Pronto. Aponte para o próximo QR Code.'); // sem câmera, continua o aviso de como liberar
    announce(message || 'Kit entregue'); feedback('ok');
    reveal(c, null);
  }
  function showProblem(message) {
    say(message); announce(message); feedback('error');
    const p = make('p', 'scan-error', message); p.setAttribute('role', 'alert');
    const old = result.querySelector('.scan-error'); if (old && old.remove) old.remove();
    const c = result.querySelector('.scan-card'); if (c) c.appendChild(p); else result.appendChild(p);
  }
  function resume() {
    result.textContent = ''; shownText = ''; lastText = ''; paused = false;
    try { overlay.classList.remove('has-result'); } catch (e) { /* navegador antigo */ }
    if (btnClose && btnClose.focus) btnClose.focus(); // o botão que tinha o foco saiu da tela
    say('Aponte a câmera para o QR Code do ingresso.');
    if (!stream) startCamera().catch(() => {}); else loop();
  }

  // ---------- abrir e fechar ----------
  async function open() {
    opener = document.activeElement || openBtn;
    overlay.hidden = false;
    if (document.documentElement && document.documentElement.classList) document.documentElement.classList.add('scanner-open');
    result.textContent = ''; paused = false; shownText = ''; lastText = '';
    try { overlay.classList.remove('has-result'); } catch (e) { /* navegador antigo */ }
    unlockAudio(); // o som precisa ser liberado por um toque
    if (btnClose && btnClose.focus) btnClose.focus();
    await startCamera();
  }
  function close() {
    stopCamera();
    overlay.hidden = true;
    if (document.documentElement && document.documentElement.classList) document.documentElement.classList.remove('scanner-open');
    if (opener && opener.focus) opener.focus();
  }
  const safeOpen = () => { open().catch(() => say('Não foi possível abrir o leitor. Use a busca por nome, número ou CPF.')); };
  openBtn.addEventListener('click', safeOpen);
  if (btnClose) btnClose.addEventListener('click', close);
  if (btnRetry) btnRetry.addEventListener('click', () => { startCamera().catch(() => {}); });
  if (btnSwitch) btnSwitch.addEventListener('click', () => { if (devices.length < 2) return; devIdx = (devIdx + 1) % devices.length; startCamera(devices[devIdx].deviceId).catch(() => {}); });
  if (btnTorch) btnTorch.addEventListener('click', async () => {
    if (!track || !track.applyConstraints) return;
    const on = !torchOn;
    try { await track.applyConstraints({ advanced: [{ torch: on }] }); torchOn = on; btnTorch.setAttribute('aria-pressed', String(on)); btnTorch.textContent = on ? 'Desligar lanterna' : 'Lanterna'; } catch (e) { say('A lanterna não pôde ser ligada nesta câmera.'); }
  });
  // No documento (e não só no leitor): se o foco cair fora, Esc e Tab continuam funcionando
  document.addEventListener('keydown', (e) => {
    if (overlay.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key !== 'Tab') return; // mantém o foco dentro do leitor
    const items = Array.prototype.slice.call(overlay.querySelectorAll('button:not([hidden]):not([disabled]), a[href], input, summary')).filter((x) => x.offsetParent !== null);
    if (!items.length) return;
    const first = items[0]; const last = items[items.length - 1];
    const inside = overlay.contains ? overlay.contains(document.activeElement) : true;
    if (!inside) { e.preventDefault(); (e.shiftKey ? last : first).focus(); return; }
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); } else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  document.addEventListener('visibilitychange', () => {
    if (overlay.hidden) return;
    if (document.hidden) stopCamera(); else startCamera().catch(() => {});
  });
  window.addEventListener('pagehide', stopCamera);
  if (root.dataset.autostart === '1') { // voltou da entrega com assinatura: continua lendo, mostrando o aviso da entrega
    const doneMsg = root.dataset.doneMsg;
    open().then(() => { if (doneMsg) showDone(doneMsg, root.dataset.doneReceipt || ''); }).catch(() => say('Não foi possível abrir o leitor. Use a busca por nome, número ou CPF.'));
  }
})();
