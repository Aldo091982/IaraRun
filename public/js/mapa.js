// Mapas do local e do percurso (Leaflet servido pelo próprio site + blocos do OpenStreetMap).
// Melhoria progressiva: sem JavaScript, os botões do mapa ficam escondidos e continuam funcionando os links
// "Como chegar", "Baixar GPX", o link do percurso e, no assistente, os campos de latitude/longitude e do link.
// - Página do evento: [data-map="venue"] (data-lat, data-lng) e [data-map="route"] (data-route-src: JSON com os
//   pontos já limpos). Nada é baixado de terceiros antes do toque em "Mostrar mapa" / "Ver percurso": o endereço
//   dos blocos do mapa só existe neste arquivo.
// - Assistente do evento (etapa 2): [data-map-picker] com marcador arrastável que preenche [data-map-lat] e
//   [data-map-lng]; "Localizar o endereço no mapa" pergunta ao servidor (que consulta o Nominatim) sem recarregar.
(function () {
  const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  const ATTRIBUTION = '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
  const facades = Array.prototype.slice.call(document.querySelectorAll('[data-map]') || []);
  const picker = document.querySelector('[data-map-picker]');
  if (!facades.length && !picker) return;
  const isTouch = !!(navigator && navigator.maxTouchPoints > 0);
  const say = (el, t) => { if (el) el.textContent = t; };

  let loading = null;
  /** Carrega o Leaflet (JS e CSS do próprio site) uma vez só, na primeira vez que alguém abre um mapa. */
  function loadLeaflet(js, css) {
    if (window.L && typeof window.L.map === 'function') return Promise.resolve(window.L);
    if (loading) return loading;
    loading = new Promise((resolve, reject) => {
      if (css) { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = css; (document.head || document.body).appendChild(l); }
      const s = document.createElement('script');
      s.src = js; s.async = true;
      s.onload = () => (window.L && typeof window.L.map === 'function' ? resolve(window.L) : reject(new Error('leaflet')));
      s.onerror = () => reject(new Error('leaflet'));
      (document.head || document.body).appendChild(s);
    });
    loading.catch(() => { loading = null; });
    return loading;
  }
  function baseMap(L, el, opts) {
    const map = L.map(el, Object.assign({ scrollWheelZoom: false }, opts || {}));
    L.tileLayer(TILES, { maxZoom: 19, attribution: ATTRIBUTION }).addTo(map);
    return map;
  }
  // Marcadores desenhados em CSS (sem imagens): L = largada, C = chegada
  const pin = (L, cls, label) => L.divIcon({ className: 'map-pin ' + cls, html: '<span>' + label + '</span>', iconSize: [32, 32], iconAnchor: [16, 16] });

  /* ---------- página do evento: "Mostrar mapa" e "Ver percurso" ---------- */
  function setupFacade(box) {
    const btn = box.querySelector('[data-map-show]');
    const canvas = box.querySelector('[data-map-canvas]');
    const note = box.querySelector('[data-map-note]');
    if (!btn || !canvas) return;
    const d = box.dataset || {};
    if (d.map === 'route' ? !d.routeSrc : !(isFinite(Number(d.lat)) && isFinite(Number(d.lng)) && d.lat !== '' && d.lng !== '')) return;
    btn.hidden = false;
    if (note) note.hidden = false;
    const labelShow = btn.textContent;
    let map = null; let open = false; let busy = false;
    const labelHide = d.map === 'route' ? 'Esconder percurso' : 'Esconder mapa'; // cada botão fala do que mostra
    const toggle = (on) => { open = on; canvas.hidden = !on; btn.textContent = on ? labelHide : labelShow; btn.setAttribute('aria-expanded', on ? 'true' : 'false'); };
    btn.addEventListener('click', () => {
      if (busy) return;
      if (map) { toggle(!open); if (open && map.invalidateSize) map.invalidateSize(); return; }
      busy = true; btn.textContent = 'Carregando o mapa…'; btn.setAttribute('aria-busy', 'true');
      const route = d.map === 'route'
        ? fetch(d.routeSrc, { credentials: 'same-origin', headers: { Accept: 'application/json' } }).then((r) => (r.ok ? r.json() : Promise.reject(new Error('percurso'))))
        : Promise.resolve(null);
      Promise.all([loadLeaflet(d.leaflet, d.leafletCss), route]).then((res) => {
        const L = res[0]; const data = res[1];
        canvas.hidden = false;
        map = baseMap(L, canvas, { dragging: !isTouch, tap: false });
        if (d.map === 'route') {
          const pts = ((data && data.points) || []).filter((p) => p && isFinite(p[0]) && isFinite(p[1]));
          if (pts.length < 2) throw new Error('percurso');
          const line = L.polyline(pts, { color: '#e4572e', weight: 4, opacity: 0.9 }).addTo(map);
          map.fitBounds(line.getBounds(), { padding: [24, 24] });
          const a = pts[0]; const b = pts[pts.length - 1];
          const loop = map.distance ? map.distance(a, b) < 60 : false;
          L.marker(a, { icon: pin(L, 'map-pin-start', loop ? 'L/C' : 'L'), title: loop ? 'Largada e chegada' : 'Largada', keyboard: false }).addTo(map);
          if (!loop) L.marker(b, { icon: pin(L, 'map-pin-end', 'C'), title: 'Chegada', keyboard: false }).addTo(map);
          say(note, loop ? 'L/C = largada e chegada no mesmo ponto. Mapa: OpenStreetMap.' : 'L = largada · C = chegada. Mapa: OpenStreetMap.');
        } else {
          const ll = [Number(d.lat), Number(d.lng)];
          map.setView(ll, 16);
          L.marker(ll, { icon: pin(L, 'map-pin-venue', ''), title: d.mapTitle || 'Local do evento', keyboard: false }).addTo(map);
          say(note, 'Mapa: OpenStreetMap. Use + e − para aproximar ou afastar.');
        }
        toggle(true);
      }).catch(() => {
        if (map && map.remove) { try { map.remove(); } catch (e) { /* ignora */ } }
        map = null; toggle(false);
        say(note, 'Não foi possível carregar o mapa agora. Verifique a conexão e tente de novo.');
      }).then(() => { busy = false; btn.removeAttribute('aria-busy'); });
    });
  }
  facades.forEach(setupFacade);

  /* ---------- assistente do evento: marcar o ponto do local ---------- */
  function setupPicker(box) {
    const q = (s) => box.querySelector(s);
    const latIn = q('[data-map-lat]'); const lngIn = q('[data-map-lng]'); const canvas = q('[data-map-canvas]');
    const btnGeo = q('[data-map-geocode]'); const btnShow = q('[data-map-show]'); const status = q('[data-map-status]'); const dragHint = q('[data-map-drag-hint]');
    if (!latIn || !lngIn || !canvas) return;
    const form = box.closest ? box.closest('form') : null;
    const d = box.dataset || {};
    let L = null; let map = null; let marker = null;
    const num = (v) => { const s = String(v == null ? '' : v).trim().replace(',', '.'); return /^[+-]?\d+(\.\d+)?$/.test(s) ? Number(s) : NaN; };
    const current = () => { const a = num(latIn.value); const b = num(lngIn.value); return isFinite(a) && isFinite(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180 && !(a === 0 && b === 0) ? [a, b] : null; };
    const fix = (n) => String(Math.round(n * 1e6) / 1e6);
    const setInputs = (ll) => {
      latIn.value = fix(ll[0]); lngIn.value = fix(ll[1]);
      const link = form && form.querySelector('[name="map_link"]'); if (link) link.value = ''; // o link colado teria prioridade ao salvar
    };
    function place(ll, zoom) {
      if (!map) return;
      if (!marker) {
        marker = L.marker(ll, { draggable: true, autoPan: true, icon: pin(L, 'map-pin-venue', ''), title: 'Local do evento' }).addTo(map);
        marker.on('dragend', () => { const p = marker.getLatLng(); setInputs([p.lat, p.lng]); say(status, 'Ponto ajustado. Lembre de salvar.'); });
      } else marker.setLatLng(ll);
      map.setView(ll, zoom || Math.max(map.getZoom ? map.getZoom() : 16, 16));
    }
    function openMap() {
      if (map) { canvas.hidden = false; if (map.invalidateSize) map.invalidateSize(); return Promise.resolve(true); }
      say(status, 'Carregando o mapa…');
      return loadLeaflet(d.leaflet, d.leafletCss).then((lib) => {
        L = lib; canvas.hidden = false; if (dragHint) dragHint.hidden = false;
        map = baseMap(L, canvas, {});
        const ll = current();
        if (ll) place(ll, 17); else map.setView([-14.24, -51.93], 4); // Brasil inteiro até marcar o ponto
        map.on('click', (e) => { const p = [e.latlng.lat, e.latlng.lng]; place(p); setInputs(p); say(status, 'Ponto marcado. Lembre de salvar.'); });
        if (btnShow) btnShow.hidden = true;
        say(status, ll ? 'Arraste o marcador ou toque no mapa para ajustar o ponto.' : 'Toque no mapa para marcar o local do evento.');
        return true;
      }).catch(() => { say(status, 'Não foi possível carregar o mapa agora. Digite as coordenadas ou cole o link do Google Maps.'); return false; });
    }
    if (btnShow) { btnShow.hidden = false; btnShow.addEventListener('click', () => { openMap(); }); }
    [latIn, lngIn].forEach((el) => el.addEventListener('change', () => { const ll = current(); if (ll && map) place(ll); }));
    if (btnGeo && d.geocode && form) {
      btnGeo.addEventListener('click', (e) => {
        if (e && e.preventDefault) e.preventDefault();
        const get = (n) => { const el = form.querySelector('[name="' + n + '"]'); return el ? el.value : ''; };
        btnGeo.disabled = true; say(status, 'Procurando o endereço no mapa…');
        fetch(d.geocode, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ _csrf: get('_csrf'), address: get('address'), city: get('city'), state: get('state') }) })
          .then((r) => r.json().catch(() => ({ ok: false })))
          .then((j) => {
            if (!j || !j.ok || !isFinite(j.lat) || !isFinite(j.lng)) { say(status, (j && j.message) || 'Não foi possível localizar agora. Marque o ponto no mapa ou digite as coordenadas.'); return null; }
            setInputs([j.lat, j.lng]);
            return openMap().then((ok) => { if (ok) place([j.lat, j.lng], 17); say(status, 'Encontrado: ' + (j.label || 'endereço') + '. Confira o ponto, arraste o marcador se precisar e salve.'); });
          })
          .catch(() => say(status, 'Sem conexão para localizar o endereço. Tente de novo.'))
          .then(() => { btnGeo.disabled = false; });
      });
    }
  }
  if (picker) setupPicker(picker);
}());
