/* Checador — the wall tablet in each sucursal. Plain JS, no libraries.

   The employee types their 4-digit PIN, sees their name and whether this is
   their entrada or salida, and confirms. The time that counts is the server's.
   Without internet the mark is kept on the tablet (with the tablet's time)
   and uploaded later; the server corrects the tablet's clock offset and flags
   it as taken offline. A retry never duplicates a mark (each carries an id). */
'use strict';
(() => {
  const app = document.getElementById('app');
  const TZ = 'America/Monterrey';
  const RESET_MS = 3500;          // confirmation on screen, then back to the keypad
  const IDLE_MS = 30e3;           // any half-finished screen goes back on its own

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full: the mark still goes now if online */ } }
  };
  const uid = () => (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : 'm-' + Date.now() + '-' + Math.random().toString(36).slice(2);

  const S = { boot: LS.get('ch.boot', null), offset: 0, view: 'pad', pin: '', who: null, msg: '', online: navigator.onLine, timer: null, rejected: 0 };
  const now = () => Date.now() + S.offset;                    // the server's clock, as best we know it
  const fmtTime = ms => new Date(ms).toLocaleTimeString('es-MX', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
  const fmtClock = ms => new Date(ms).toLocaleTimeString('es-MX', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const fmtDate = ms => new Date(ms).toLocaleDateString('es-MX', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });

  async function api(method, path, body) {
    let res;
    try {
      res = await fetch('/api' + path, { method, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined });
    } catch { setOnline(false); const e = new Error('Sin conexión'); e.offline = true; throw e; }
    setOnline(true);
    let data = {}; try { data = await res.json(); } catch { /* empty */ }
    if (!res.ok) { const e = new Error(data.error || 'Algo salió mal'); e.status = res.status; e.code = data.code; throw e; }
    return data;
  }

  // ---------------------------------------------------------- outbox -------
  const outbox = () => LS.get('ch.outbox', []);
  const setOutbox = l => LS.set('ch.outbox', l);
  let syncing = false;
  async function sync() {
    const list = outbox();
    if (syncing || !list.length) return drawBar();
    syncing = true;
    try {
      const r = await api('POST', '/c/marks', { marks: list, device_now: Date.now() });
      const done = new Set(r.results.filter(x => x.ok || x.final).map(x => x.uid));
      S.rejected += r.results.filter(x => !x.ok && x.final).length;
      setOutbox(outbox().filter(m => !done.has(m.uid)));
      return r.results;
    } catch { return null; }
    finally { syncing = false; drawBar(); }
  }
  function setOnline(v) { if (S.online === v) return; S.online = v; drawBar(); if (v) sync(); }
  window.addEventListener('online', () => setOnline(true));
  window.addEventListener('offline', () => setOnline(false));
  setInterval(sync, 20e3);

  // ------------------------------------------------------------- views -----
  function barHtml() {
    const pend = outbox().length;
    const cls = !S.online ? 'off' : pend ? 'pending' : '';
    const label = !S.online ? `Sin conexión${pend ? ` · ${pend} por subir` : ''}` : pend ? `${pend} por subir` : 'Al día';
    return `<div class="bar"><span>${esc(S.boot ? S.boot.location.name : '')}</span>
      <span class="sync ${cls}"><i></i>${label}${S.rejected ? ` · ${S.rejected} rechazada${S.rejected > 1 ? 's' : ''} (PIN incorrecto)` : ''}</span></div>`;
  }
  function drawBar() { const b = app.querySelector('.bar'); if (b) b.outerHTML = barHtml(); }

  const VIEWS = {
    noaccess: () => `<div class="screen"><div class="hello">Tablet sin registrar</div>
      <div class="note">Ábrela una vez como administrador en <b>/gerente</b> y elige la sucursal. Después vuelve a <b>/checador</b>.</div></div>`,
    pad: () => `${barHtml()}<div class="screen">
      <div class="clock" id="clock">${fmtClock(now())}</div><div class="date" id="date">${fmtDate(now())}</div>
      <div class="note" style="font-size:22px;margin-top:8px">Escribe tu PIN para marcar</div>
      <div class="dots">${[0, 1, 2, 3].map(i => `<i class="${i < S.pin.length ? 'on' : ''}"></i>`).join('')}</div>
      <div class="msg">${esc(S.msg)}</div>
      <div class="pad">${[1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => `<button data-d="${n}">${n}</button>`).join('')}
        <button class="ghost" data-act="clear">Borrar</button><button data-d="0">0</button><button class="ghost" data-act="back">⌫</button></div></div>`,
    accept: () => `${barHtml()}<div class="screen">
      <div class="hello">Hola, ${esc(S.who.employee.name)}</div>
      <div class="accept">${esc(S.boot.accept_text)}</div>
      <button class="big ok" data-act="accept">Acepto</button>
      <button class="link" data-act="cancel">Cancelar</button></div>`,
    confirm: () => {
      const t = S.who.next;
      return `${barHtml()}<div class="screen">
      <div class="hello">Hola, ${esc(S.who.employee.name)}</div>
      <div class="kind">${fmtDate(now())} · ${fmtTime(now())}</div>
      ${S.who.stale_open ? `<div class="warn">Tu entrada de las ${esc(S.who.stale_open)} no tiene salida. Avísale a tu gerente para corregirla.</div>` : ''}
      <button class="big ${t}" data-act="mark">${t === 'in' ? 'Marcar ENTRADA' : 'Marcar SALIDA'}</button>
      <button class="link" data-act="cancel">No soy yo / cancelar</button></div>`;
    },
    done: () => `${barHtml()}<div class="screen">
      <div class="check ${S.done.queued ? 'queued' : S.done.type === 'out' ? 'out' : ''}">${S.done.queued ? '⏳' : '✓'}</div>
      <div class="done">${S.done.queued ? 'Marca guardada'
        : `${S.done.name ? esc(S.done.name.split(' ')[0]) + ', ' : ''}${S.done.type === 'in' ? 'entrada' : 'salida'} registrada`}
        <small>${S.done.queued ? 'Sin conexión: se confirma sola al volver el internet' : esc(S.done.time)}</small></div></div>`
  };

  function go(view) {
    S.view = view;
    app.innerHTML = VIEWS[view]();
    clearTimeout(S.timer);
    if (view === 'done') S.timer = setTimeout(reset, RESET_MS);
    else if (view !== 'pad' && view !== 'noaccess') S.timer = setTimeout(reset, IDLE_MS);
  }
  function reset() { S.pin = ''; S.who = null; S.msg = ''; S.done = null; go('pad'); }

  // The clock ticks without redrawing the keypad.
  setInterval(() => {
    const c = document.getElementById('clock'), d = document.getElementById('date');
    if (c) c.textContent = fmtClock(now());
    if (d) d.textContent = fmtDate(now());
  }, 1000);

  // --------------------------------------------------------- actions -------
  app.addEventListener('click', async ev => {
    const b = ev.target.closest('button');
    if (!b || b.disabled) return;
    if (b.dataset.d !== undefined) return digit(b.dataset.d);
    const act = b.dataset.act;
    if (act === 'back') { S.pin = S.pin.slice(0, -1); S.msg = ''; return go('pad'); }
    if (act === 'clear') { S.pin = ''; S.msg = ''; return go('pad'); }
    if (act === 'cancel') return reset();
    if (act === 'accept') {
      b.disabled = true;
      try { await api('POST', '/c/accept', { pin: S.pin }); S.who.needs_acceptance = false; go('confirm'); }
      catch (e) { const msg = e.offline ? 'Sin conexión. Inténtalo en un momento.' : e.message; reset(); S.msg = msg; go('pad'); }
      return;
    }
    if (act === 'mark') { b.disabled = true; return mark(); }
  });

  async function digit(d) {
    if (S.pin.length >= 4) return;
    S.pin += d; S.msg = '';
    go('pad');
    if (S.pin.length < 4) return;
    try {
      S.who = await api('POST', '/c/identify', { pin: S.pin });
      go(S.who.needs_acceptance ? 'accept' : 'confirm');
    } catch (e) {
      if (e.offline) return queueOffline();                  // no internet: keep the mark, confirm later
      S.pin = ''; S.msg = e.message; go('pad');
    }
  }

  // Into the outbox FIRST, then sent: a dead connection never loses it.
  async function mark() {
    const m = { uid: uid(), pin: S.pin, device_ts: Date.now() };
    setOutbox([...outbox(), m]);
    const results = await sync();
    const mine = results && results.find(r => r.uid === m.uid);
    if (mine && mine.ok) {
      S.done = { type: mine.type, name: mine.name, time: fmtTime(Date.parse(mine.event_ts)) };
    } else if (mine && !mine.ok) {
      S.pin = ''; S.msg = mine.error; return go('pad');
    } else {
      S.done = { queued: true };
    }
    S.pin = ''; go('done');
  }
  function queueOffline() {
    setOutbox([...outbox(), { uid: uid(), pin: S.pin, device_ts: Date.now() }]);
    S.done = { queued: true }; S.pin = ''; go('done');
  }

  // ------------------------------------------------------------- boot ------
  async function start() {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/checador/sw.js', { scope: '/checador/' }).catch(() => {});
    // Keep the screen on (where the browser allows it).
    const wake = async () => { try { if (navigator.wakeLock) await navigator.wakeLock.request('screen'); } catch { /* not allowed */ } };
    wake(); document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); });
    try {
      const t0 = Date.now();
      S.boot = await api('GET', '/c/boot');
      S.offset = S.boot.server_now - Math.round((t0 + Date.now()) / 2);
      LS.set('ch.boot', S.boot);
    } catch (e) {
      if (e.code === 'tablet') { localStorage.removeItem('ch.boot'); return go('noaccess'); }
      if (!S.boot) return go('noaccess');                    // never booted here and offline
    }
    go('pad'); sync();
  }
  start();
})();
