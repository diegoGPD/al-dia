/* Vista de Gerente — shared tablet. Plain JS, no libraries, one file.
   The gerente can scan loyalty cards, log an expense, run the apertura /
   cierre checklist, see the checador, count inventory (→ what to buy) and
   mark the day's prep (bases, proteínas, toppings, salsas…) as listo.

   Checklist progress is written to the tablet on EVERY tap and sent to the
   server in the background, so a refresh, a dead battery or a wifi drop never
   loses a half-finished checklist. */
'use strict';
(() => {
  const app = document.getElementById('app');
  const IDLE_MS = 60 * 60e3;          // ask for the PIN again after 1 h without use
  const TZ_OFFSET_H = -6;                       // America/Monterrey, no DST

  // ------------------------------------------------------------ helpers ----
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = n => new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(Number(n) || 0);
  const hhmm = iso => iso ? new Date(iso).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }) : '';
  const dayLabel = d => new Date(d + 'T12:00:00').toLocaleDateString('es-MX', { weekday: 'short', day: 'numeric', month: 'short' });
  const LS = {
    get(k, d = null) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
    keys(prefix) { const out = []; try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith(prefix)) out.push(k); } } catch { /* ignore */ } return out; }
  };
  // Same rule as the server: before 5 am still belongs to yesterday's shift.
  function businessDate() {
    const local = new Date(Date.now() + TZ_OFFSET_H * 3600e3);
    if (local.getUTCHours() < 5) local.setUTCDate(local.getUTCDate() - 1);
    return local.toISOString().slice(0, 10);
  }

  let toastTimer = null;
  function toast(msg, bad) {
    const t = document.getElementById('toast');
    t.textContent = msg; t.className = 'show' + (bad ? ' bad' : '');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.className = ''; }, bad ? 5000 : 2800);
  }

  const S = { boot: null, session: null, view: 'home', p: {}, online: navigator.onLine, lastActive: Date.now(), returnTo: null };

  async function api(method, path, body, token) {
    let res;
    try {
      res = await fetch('/api' + path, {
        method, credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Gerente': token || (S.session ? S.session.token : '') },
        body: body ? JSON.stringify(body) : undefined
      });
    } catch {
      setOnline(false);
      const e = new Error('Sin conexión.'); e.offline = true; throw e;
    }
    setOnline(true);
    let data = {};
    try { data = await res.json(); } catch { /* empty */ }
    if (!res.ok) {
      const e = new Error(data.error || 'Algo salió mal.'); e.status = res.status; e.code = data.code; e.data = data;
      // PIN session gone (expired, gerente deactivated) → back to the PIN pad.
      if (res.status === 401 && data.code === 'pin' && !token && S.session) lock(true);
      if (res.status === 401 && data.code === 'tablet') { LS.del('g.boot'); location.reload(); }
      throw e;
    }
    return data;
  }

  function setOnline(v) {
    if (S.online === v) return;
    S.online = v;
    const d = document.querySelector('.dot'); if (d) d.className = 'dot' + (v ? '' : ' off');
    if (v) syncAll();
  }
  window.addEventListener('online', () => setOnline(true));
  window.addEventListener('offline', () => setOnline(false));

  // ------------------------------------------------------------ session ----
  function saveSession() { if (S.session) LS.set('g.session', { ...S.session, last: S.lastActive }); }
  function lock(keepPlace) {
    stopCamera();
    S.returnTo = keepPlace && S.view !== 'pin' ? { view: S.view, p: S.p } : null;
    S.session = null; LS.del('g.session');
    go('pin');
  }
  let lastSaved = 0;
  function active() {
    S.lastActive = Date.now();
    if (S.session && S.lastActive - lastSaved > 15e3) { lastSaved = S.lastActive; saveSession(); }
  }
  ['pointerdown', 'keydown', 'input'].forEach(ev => document.addEventListener(ev, active, { passive: true }));
  setInterval(() => { if (S.session && Date.now() - S.lastActive > IDLE_MS) lock(true); }, 5000);

  // --------------------------------------------------------------- views ----
  function go(view, p = {}) {
    if (S.view === 'scan' && view !== 'scan') stopCamera();
    S.view = view; S.p = p; render();
    window.scrollTo(0, 0);
  }

  function header() {
    return `<div class="top">
      <span class="dot${S.online ? '' : ' off'}" title="Conexión"></span>
      <div class="who"><b>${esc(S.session.name)}</b><span>${esc(S.boot.location.name)}</span></div>
      <button data-act="switch">Cambiar gerente</button>
    </div>`;
  }
  const backBtn = (label = '← Inicio', act = 'home') => `<button class="btn small back" data-act="${act}">${label}</button>`;

  function render() {
    const v = VIEWS[S.view] || VIEWS.home;
    if (S.view === 'pin' || S.view === 'setup' || S.view === 'dead') { app.innerHTML = v(); }
    else { app.innerHTML = header() + `<main>${v()}</main>`; }
    if (AFTER[S.view]) AFTER[S.view]();
  }

  const VIEWS = {};
  const AFTER = {};
  const ACT = {};

  app.addEventListener('click', ev => {
    const el = ev.target.closest('[data-act]');
    if (!el || el.disabled) return;
    const fn = ACT[el.dataset.act];
    if (fn) fn(el, ev);
  });

  ACT.home = () => go('home');
  ACT.switch = () => lock(false);

  // ---- dead end / setup ---------------------------------------------------
  VIEWS.dead = () => `<div class="center-screen"><div class="big-note">No hay conexión y esta tablet aún no tiene datos guardados.</div>
    <p><button class="btn primary" data-act="reload">Reintentar</button></p></div>`;
  ACT.reload = () => location.reload();

  // One-time: the owner signs in here to tie this tablet to a sucursal. Their
  // session is closed again immediately; only the device registration stays.
  VIEWS.setup = () => `<div class="center-screen"><div class="pin-wrap" style="text-align:left">
      <div class="title">Registrar esta tablet</div>
      <p class="hint">Solo una vez. El administrador inicia sesión para ligar la tablet a una sucursal; después solo se usa con el PIN de cada gerente.</p>
      ${S.p.locations ? `
        <label class="f">Sucursal</label>
        <select class="in" id="suLoc">${S.p.locations.map(l => `<option value="${l.id}">${esc(l.name)}</option>`).join('')}</select>
        <label class="f">Nombre de la tablet</label>
        <input class="in" id="suName" value="Tablet de caja">
        <p><button class="btn primary full" data-act="register">Registrar tablet</button></p>` : `
        <label class="f">Correo del administrador</label>
        <input class="in" id="suEmail" type="email" autocomplete="username">
        <label class="f">Contraseña</label>
        <input class="in" id="suPass" type="password" autocomplete="current-password">
        <p><button class="btn primary full" data-act="ownerLogin">Continuar</button></p>`}
    </div></div>`;
  ACT.ownerLogin = async () => {
    try {
      await api('POST', '/login', { email: document.getElementById('suEmail').value, password: document.getElementById('suPass').value });
      const me = await api('GET', '/me');
      if (me.user.role !== 'owner') { await api('POST', '/logout'); return toast('Solo el administrador puede registrar la tablet.', true); }
      go('setup', { locations: me.locations });
    } catch (e) { toast(e.status === 401 ? 'Correo o contraseña incorrectos.' : e.message, true); }
  };
  ACT.register = async () => {
    try {
      await api('POST', '/gerente-admin/tablets/register',
        { location_id: Number(document.getElementById('suLoc').value), name: document.getElementById('suName').value });
      await api('POST', '/logout');
      location.reload();
    } catch (e) { toast(e.message, true); }
  };

  // ---- PIN ----------------------------------------------------------------
  let pin = '';
  VIEWS.pin = () => `<div class="center-screen"><div class="pin-wrap">
      <div class="hint">${esc(S.boot.location.name)}</div>
      <div class="title" style="margin-top:6px">Ingresa tu PIN</div>
      <div class="pin-dots">${[0, 1, 2, 3].map(i => `<i class="${i < pin.length ? 'on' : ''}"></i>`).join('')}</div>
      <div class="pad">
        ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => `<button data-act="digit" data-d="${n}">${n}</button>`).join('')}
        <span></span><button data-act="digit" data-d="0">0</button><button data-act="del" aria-label="Borrar">⌫</button>
      </div>
      <div class="pin-msg" id="pinMsg">${S.online ? '' : 'Sin conexión. Se necesita internet para entrar.'}</div>
    </div></div>`;
  const drawDots = () => document.querySelectorAll('.pin-dots i').forEach((d, i) => { d.className = i < pin.length ? 'on' : ''; });
  ACT.del = () => { pin = pin.slice(0, -1); drawDots(); };
  ACT.digit = async el => {
    if (pin.length >= 4) return;
    pin += el.dataset.d; drawDots();
    if (pin.length < 4) return;
    const tryPin = pin; pin = '';
    const msg = document.getElementById('pinMsg');
    try {
      const r = await api('POST', '/g/pin', { pin: tryPin });
      S.session = { id: r.gerente.id, name: r.gerente.name, token: r.token };
      S.lastActive = Date.now(); saveSession();
      const back = S.returnTo; S.returnTo = null;
      if (back && back.view === 'checklist') openChecklist(back.p.type);
      else go('home');
      syncAll();
    } catch (e) {
      drawDots();
      if (msg) msg.textContent = e.offline ? 'Sin conexión. Se necesita internet para entrar.' : e.message;
    }
  };

  // ---- home ---------------------------------------------------------------
  VIEWS.home = () => {
    const pend = pendingOps();
    return `${prepHomeAlert()}<div class="home">
      <button class="b1" data-act="goScan"><span class="ico">📷</span>Escanear tarjeta</button>
      <button class="b2" data-act="goExpense"><span class="ico">💵</span>Agregar gasto</button>
      <button class="b3" data-act="goChecklists"><span class="ico">✅</span>Apertura / Cierre</button>
      <button class="b4" data-act="goChecador"><span class="ico">🕘</span>Checador<small>Entradas y salidas del equipo</small></button>
      <button class="b6" data-act="goPrep"><span class="ico">🥣</span>SOTA<small>${esc(prepHomeLine())}</small></button>
      <button class="b5" data-act="goInventario"><span class="ico">📦</span>Inventario<small>${esc(invHomeLine())}</small></button>
    </div>
    ${pend ? `<p class="sync pending" style="margin-top:14px">${pend} marcas del checklist guardadas en la tablet, pendientes de enviar. Se envían solas al volver el wifi.</p>` : ''}`;
  };
  function invHomeLine() {
    const sh = LS.get(INV_SHEET), p = invPending();
    if (p) return `${p} conteo${p === 1 ? '' : 's'} sin enviar`;
    return sh ? `Último conteo: ${haceDias(sh.ultimo)}` : 'Contar y ver qué comprar';
  }
  // Purchases by product live in the /compra app. Hand it this PIN session so
  // the gerente doesn't type the PIN again (same tablet, same token).
  ACT.goCompra = () => {
    if (!S.session) return;
    LS.set('c.session', { id: S.session.id, name: S.session.name, token: S.session.token, last: Date.now() });
    location.href = '/compra/';
  };
  ACT.goScan = () => go('scan');
  ACT.goExpense = () => go('expense');
  ACT.goChecklists = () => go('checklists');
  ACT.goChecador = () => go('checador', { date: null });

  // ======================================================= 4. CHECADOR =====
  // Who clocked in today, corrections (a reason is required; the original
  // mark is never changed — the correction is recorded on its own) and the
  // report for an inspector. The kiosk itself lives at /checador.
  const tLabel = t => t === 'in' ? 'Entrada' : 'Salida';
  const nowLocal = () => new Date(Date.now() - 6 * 3600e3).toISOString().slice(11, 16);
  VIEWS.checador = () => {
    const d = S.p.data;
    if (!d) return backBtn() + '<div class="card"><div class="big-note">Cargando…</div></div>';
    const f = S.p.form;
    const status = { in: ['Trabajando', 'ok'], out: ['Ya salió', ''], none: ['Sin marcas', 'warn'], no_out: ['Entrada sin salida', 'bad'] };
    const formHtml = (emp) => !f || f.employee_id !== emp.id ? '' : `<div class="card" style="background:var(--warn-bg);margin:8px 0">
        <b>${f.action === 'add' ? 'Agregar marca' : f.action === 'void' ? 'Anular esta marca' : 'Corregir marca'}</b>
        ${f.action !== 'void' ? `<div class="row" style="margin:10px 0">
          <button class="chip ${f.type === 'in' ? 'on' : ''}" data-act="ckType" data-t="in">Entrada</button>
          <button class="chip ${f.type === 'out' ? 'on' : ''}" data-act="ckType" data-t="out">Salida</button>
          <input class="in" id="ckTime" type="time" value="${esc(f.time)}" style="max-width:160px"></div>` : '<p class="hint">La marca queda en el registro como anulada, con tu nombre y el motivo.</p>'}
        <input class="in" id="ckReason" placeholder="Motivo (obligatorio)" value="${esc(f.reason || '')}" autocomplete="off">
        <div class="row" style="margin-top:10px"><button class="btn primary" data-act="ckSave">${f.sure ? '¿Seguro? Guardar' : 'Guardar'}</button>
          <button class="btn" data-act="ckCancel">Cancelar</button></div></div>`;
    return `${backBtn()}
      <div class="card">
        <div class="row" style="justify-content:space-between;align-items:center">
          <button class="btn small" style="flex:0 0 64px" data-act="ckDay" data-k="-1">‹</button>
          <div class="title" style="font-size:22px;flex:1;text-align:center">${d.date === d.today ? 'Hoy' : esc(d.date)}</div>
          <button class="btn small" style="flex:0 0 64px" data-act="ckDay" data-k="1" ${d.date >= d.today ? 'disabled' : ''}>›</button></div>
        ${d.employees.length ? d.employees.map(e => `<div class="list-item" style="flex-wrap:wrap">
            <div class="grow"><b>${esc(e.name)}</b> <span class="pill ${status[e.status][1]}">${status[e.status][0]}</span>
              ${e.accepted ? '' : '<span class="hint"> · aún no acepta el registro</span>'}
              <div class="hint">${e.events.map(v => `${tLabel(v.type)} ${v.time}${v.offline ? ' 📴' : ''}${v.corrected ? ' ✎' : ''}${v.kind === 'manual' ? ' (agregada)' : ''}
                <button class="btn small" style="min-height:36px;padding:0 10px" data-act="ckFix" data-id="${v.id}" data-emp="${e.id}" data-t="${v.type}" data-time="${v.time}">Corregir</button>
                <button class="btn small" style="min-height:36px;padding:0 10px" data-act="ckVoid" data-id="${v.id}" data-emp="${e.id}">Anular</button>`).join(' · ') || 'Sin marcas este día'}</div></div>
            <button class="btn small" data-act="ckAdd" data-emp="${e.id}">+ Marca</button>
            <div style="flex-basis:100%">${formHtml(e)}</div></div>`).join('')
          : '<p class="hint">Nadie tiene PIN de checador todavía. El dueño lo asigna en Equipo → empleado.</p>'}
        <p class="hint" style="margin-top:10px">📴 = marcada sin internet (hora de la tablet ajustada) · ✎ = corregida. Las correcciones nunca borran la marca original.</p>
      </div>
      <div class="card"><div class="title" style="font-size:20px">Reporte para la autoridad</div>
        <div class="row" style="margin:10px 0"><input class="in" type="date" id="ckFrom" value="${esc(S.p.from || '')}">
          <input class="in" type="date" id="ckTo" value="${esc(S.p.to || d.today)}"></div>
        <button class="btn" data-act="ckReport">⬇ Descargar CSV</button>
        <p class="hint">Todas las marcas del periodo con origen, correcciones, anuladas y fecha de aceptación de cada empleado.</p></div>
      <p><button class="btn full" data-act="ckKiosk">Abrir la pantalla del checador en esta tablet</button></p>`;
  };
  AFTER.checador = async () => {
    if (!S.p.data) {
      try { const data = await api('GET', '/g/checador' + (S.p.date ? `?date=${S.p.date}` : ''));
        if (S.view === 'checador') { S.p.data = data; if (!S.p.from) S.p.from = new Date(Date.parse(data.today) - 13 * 864e5).toISOString().slice(0, 10); render(); } }
      catch (e) { toast(e.offline ? 'Sin conexión. El checador del gerente necesita internet.' : e.message, true); }
      return;
    }
    const t = document.getElementById('ckTime'), r = document.getElementById('ckReason');
    if (t) t.oninput = () => { S.p.form.time = t.value; };
    if (r) r.oninput = () => { S.p.form.reason = r.value; };
  };
  ACT.ckDay = el => {
    const d = new Date(Date.parse(S.p.data.date) + Number(el.dataset.k) * 864e5).toISOString().slice(0, 10);
    go('checador', { date: d, from: S.p.from, to: S.p.to });
  };
  ACT.ckAdd = el => { S.p.form = { action: 'add', employee_id: Number(el.dataset.emp), type: 'in', time: nowLocal() }; render(); };
  ACT.ckFix = el => { S.p.form = { action: 'fix', employee_id: Number(el.dataset.emp), event_id: Number(el.dataset.id), type: el.dataset.t, time: el.dataset.time }; render(); };
  ACT.ckVoid = el => { S.p.form = { action: 'void', employee_id: Number(el.dataset.emp), event_id: Number(el.dataset.id) }; render(); };
  ACT.ckType = el => { S.p.form.type = el.dataset.t; render(); };
  ACT.ckCancel = () => { S.p.form = null; render(); };
  ACT.ckSave = async el => {
    const f = S.p.form;
    if (!f.reason || f.reason.trim().length < 3) return toast('Escribe el motivo.', true);
    if (!f.sure) { f.sure = true; return render(); }        // two taps, no browser dialog
    el.disabled = true;
    try {
      const r = await api('POST', '/g/checador/correct', { ...f, date: S.p.data.date, view_date: S.p.data.date });
      S.p.data.employees = r.employees; S.p.form = null; toast('Corrección guardada'); render();
    } catch (e) { el.disabled = false; f.sure = false; toast(e.offline ? 'Sin conexión: la corrección no se guardó.' : e.message, true); render(); }
  };
  ACT.ckReport = async () => {
    const from = document.getElementById('ckFrom').value, to = document.getElementById('ckTo').value;
    S.p.from = from; S.p.to = to;
    try {
      const res = await fetch(`/api/g/checador/report.csv?from=${from}&to=${to}`, { credentials: 'same-origin', headers: { 'X-Gerente': S.session.token } });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'No se pudo generar');
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a'); a.href = url; a.download = `checador-${from}-a-${to}.csv`; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) { toast(e.message, true); }
  };
  ACT.ckKiosk = () => { location.href = '/checador/'; };

  // ===================================================== 5. INVENTARIO =====
  // Count what's on the shelves → what to buy. The sheet and the draft live on
  // the tablet (every keystroke), a finished count waits in an outbox until the
  // server has it, so no wifi never loses a count. No prices here, ever.
  const INV_SHEET = 'g.inv.sheet', INV_DRAFT = 'g.inv.draft', INV_OUT = 'g.inv.outbox', INV_LIST = 'g.inv.faltantes';
  const fq = n => String(Math.round(Number(n) * 1000) / 1000);
  const invPending = () => (LS.get(INV_OUT, []) || []).length;
  const haceDias = u => !u ? 'nunca' : u.dias === 0 ? 'hoy' : u.dias === 1 ? 'ayer' : `hace ${u.dias} días`;
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

  async function invLoad() {
    try {
      const d = await api('GET', '/g/inventario');
      LS.set(INV_SHEET, { items: d.items, ultimo: d.ultimo });
      LS.set(INV_LIST, d.faltantes);
      return true;
    } catch (e) { if (!e.offline) toast(e.message, true); return false; }
  }

  let invSyncing = null;
  function invSync() {
    if (invSyncing) return invSyncing;
    invSyncing = (async () => {
      for (const c of [...(LS.get(INV_OUT, []) || [])]) {
        const body = { client_uid: c.client_uid, device_ts: c.device_ts, device_now: new Date().toISOString(), lineas: c.lineas };
        let r;
        try { r = await api('POST', '/g/inventario/conteos', body, c.token); }
        catch (e) {
          if (e.offline) return;
          if (e.status === 401 && S.session && c.token !== S.session.token) {
            try { r = await api('POST', '/g/inventario/conteos', body, S.session.token); } catch { return; }
          } else { toast(`Conteo no enviado: ${e.message}`, true); return; }
        }
        LS.set(INV_OUT, (LS.get(INV_OUT, []) || []).filter(x => x.client_uid !== c.client_uid));
        LS.set(INV_LIST, r.faltantes);
        const sh = LS.get(INV_SHEET); if (sh) { sh.ultimo = r.faltantes.ultimo; LS.set(INV_SHEET, sh); }
        if (S.view === 'faltantes' || S.view === 'inventario') render();
      }
    })().finally(() => { invSyncing = null; });
    return invSyncing;
  }
  setInterval(() => { if (invPending() && S.online) invSync(); }, 20e3);
  window.addEventListener('online', () => invSync());

  VIEWS.inventario = () => {
    const sh = LS.get(INV_SHEET);
    if (!sh) return backBtn() + `<div class="card"><div class="big-note">${S.online ? 'Cargando…' : 'Sin conexión. Abre Inventario una vez con internet para guardar la lista en la tablet.'}</div></div>`;
    if (!sh.items.length) return backBtn() + '<div class="card"><div class="big-note">Aún no hay insumos para contar.</div><p class="hint">El dueño elige qué se cuenta en Inventario → Niveles (en la web).</p></div>';
    const draft = LS.get(INV_DRAFT, {}) || {};
    const done = sh.items.filter(i => draft[i.id] && draft[i.id].q !== '' && draft[i.id].q !== undefined).length;
    const zonas = [...new Set(sh.items.map(i => i.zona || 'Sin zona'))];
    const row = i => {
      const d = draft[i.id] || {};
      const opts = [`<option value="">${esc(i.unidad_base)}</option>`].concat(i.presentaciones.map(p =>
        `<option value="${p.id}" ${String(d.p || '') === String(p.id) ? 'selected' : ''}>${esc(p.nombre)} (${fq(p.factor)} ${esc(i.unidad_base)})</option>`));
      return `<div class="list-item inv-row" style="gap:10px;flex-wrap:wrap">
        <div class="grow" style="min-width:180px"><b style="font-size:20px">${esc(i.nombre)}</b>
          <div class="hint">${i.ultimo !== null ? `Último conteo: ${fq(i.ultimo)} ${esc(i.unidad_base)} · ` : ''}mín ${fq(i.minimo)} · ideal ${fq(i.recomendado)}</div></div>
        <input class="in inv-q" data-id="${i.id}" type="number" inputmode="decimal" min="0" step="any" placeholder="—" value="${esc(d.q ?? '')}"
          style="flex:0 0 120px;font-size:26px;text-align:center;font-weight:700">
        <select class="in inv-p" data-id="${i.id}" style="flex:0 0 190px;font-size:18px" ${i.presentaciones.length ? '' : 'disabled'}>${opts.join('')}</select>
      </div>`;
    };
    const pend = invPending();
    return `${backBtn()}
      <div class="card"><div class="title" style="font-size:24px">Conteo de inventario</div>
        <p class="hint">Escribe lo que hay. Puedes contar en la unidad (kg, litros, piezas) o en cajas/paquetes. Vacío = no lo contaste; si no hay nada escribe 0.
          Último conteo: <b>${haceDias(sh.ultimo)}</b>${sh.ultimo ? ` por ${esc(sh.ultimo.quien)}` : ''}.</p>
        ${pend ? `<p class="sync pending">${pend} conteo${pend === 1 ? '' : 's'} guardado${pend === 1 ? '' : 's'} en la tablet, pendiente${pend === 1 ? '' : 's'} de enviar.</p>` : ''}
        <button class="btn small" data-act="invVer">Ver lista de compras</button></div>
      ${zonas.map(z => `<div class="card"><div class="title" style="font-size:20px;margin-bottom:6px">${esc(z)}</div>
        ${sh.items.filter(i => (i.zona || 'Sin zona') === z).map(row).join('')}</div>`).join('')}
      <div style="position:sticky;bottom:0;padding:12px 0;background:var(--bg, #f6f3ee)">
        <button class="btn primary full" id="invSave" data-act="invSave" style="min-height:64px;font-size:22px">${S.p.sure ? `Faltan ${sh.items.length - done} sin contar · ¿Guardar así?` : `Guardar conteo (${done} de ${sh.items.length})`}</button>
      </div>`;
  };
  AFTER.inventario = () => {
    if (!LS.get(INV_SHEET) && S.online && !S.p.loading) {
      S.p.loading = true; invLoad().then(() => { if (S.view === 'inventario') render(); });
      return;
    }
    const upd = (id, k, v) => {
      const d = LS.get(INV_DRAFT, {}) || {}; d[id] = { ...(d[id] || {}), [k]: v }; LS.set(INV_DRAFT, d);
      const sh = LS.get(INV_SHEET), done = sh.items.filter(i => d[i.id] && d[i.id].q !== '' && d[i.id].q !== undefined).length;
      S.p.sure = false;
      const b = document.getElementById('invSave'); if (b) b.textContent = `Guardar conteo (${done} de ${sh.items.length})`;
    };
    app.querySelectorAll('.inv-q').forEach(el => { el.oninput = () => upd(el.dataset.id, 'q', el.value); });
    app.querySelectorAll('.inv-p').forEach(el => { el.onchange = () => upd(el.dataset.id, 'p', el.value); });
  };
  ACT.goInventario = () => { go('inventario', { loading: true }); if (S.online) invLoad().then(ok => { if (ok && S.view === 'inventario' && !app.querySelector('.inv-q:focus')) render(); }); };
  ACT.invVer = () => go('faltantes');
  ACT.invSave = async el => {
    const sh = LS.get(INV_SHEET), draft = LS.get(INV_DRAFT, {}) || {};
    const lineas = sh.items.filter(i => draft[i.id] && String(draft[i.id].q ?? '').trim() !== '')
      .map(i => ({ insumo_id: i.id, cantidad: Number(draft[i.id].q), presentacion_id: draft[i.id].p ? Number(draft[i.id].p) : null }));
    if (!lineas.length) return toast('Escribe al menos una cantidad.', true);
    if (lineas.some(l => !(l.cantidad >= 0))) return toast('Hay una cantidad inválida.', true);
    if (lineas.length < sh.items.length && !S.p.sure) { S.p.sure = true; return render(); }   // two taps, no dialog
    el.disabled = true;
    const out = LS.get(INV_OUT, []) || [];
    out.push({ client_uid: uid(), device_ts: new Date().toISOString(), lineas, token: S.session.token });
    LS.set(INV_OUT, out); LS.del(INV_DRAFT);
    await invSync();
    if (invPending()) toast('Sin conexión: el conteo quedó guardado en la tablet y se envía solo al volver el wifi.');
    else toast('Conteo guardado');
    go('faltantes');
  };

  VIEWS.faltantes = () => {
    const f = LS.get(INV_LIST);
    const pend = invPending();
    if (!f) return backBtn() + `<div class="card"><div class="big-note">${S.online ? 'Cargando…' : 'Sin conexión.'}</div></div>`;
    const item = i => `<div class="list-item" style="flex-wrap:wrap">
        <div class="grow"><b style="font-size:20px">${esc(i.nombre)}</b> ${i.urgente ? '<span class="pill bad">Urgente</span>' : ''}
          <div class="hint">Hay ${fq(i.disponible)} ${esc(i.unidad)}${i.comprado_desde ? ` (ya se compraron ${fq(i.comprado_desde)})` : ''} · mín ${fq(i.minimo)} · ideal ${fq(i.recomendado)}</div>
          <div class="hint">🏪 ${i.proveedor ? `<b>${esc(i.proveedor.nombre)}</b>${i.proveedor.mas_barato ? ` · también: ${esc(i.proveedor.mas_barato.nombre)} (más barato)` : ''}` : 'Sin proveedor conocido'}</div></div>
        <div style="text-align:right"><div style="font-size:24px;font-weight:800">${fq(i.falta)} ${esc(i.unidad)}</div>
          ${i.sugerido ? `<div class="hint">≈ ${i.sugerido.cantidad} ${esc(i.sugerido.presentacion)}</div>` : ''}</div></div>`;
    return `${backBtn()}
      <div class="card"><div class="title" style="font-size:24px">Lista de compras</div>
        <p class="hint">Según el conteo de <b>${haceDias(f.ultimo)}</b>${f.ultimo ? ` (${esc(f.ultimo.quien)})` : ''}, menos lo que ya se compró después. Urgentes primero.</p>
        ${pend ? `<p class="sync pending">Hay ${pend} conteo${pend === 1 ? '' : 's'} sin enviar; la lista se actualiza al volver el wifi.</p>` : ''}
        <div class="row" style="margin-top:8px">
          ${f.items.length ? '<button class="btn primary" data-act="invCopy">📋 Copiar mensaje</button>' : ''}
          <button class="btn" data-act="goCompra">📦 Registrar compra</button>
          <button class="btn" data-act="goInventario">✏️ Nuevo conteo</button></div></div>
      <div class="card">${f.items.length ? f.items.map(item).join('') : '<div class="big-note">Nada por comprar 👍</div>'}</div>
      ${f.sin_contar.length ? `<div class="card"><b>Nunca contados (${f.sin_contar.length})</b><p class="hint">${f.sin_contar.map(s => esc(s.nombre)).join(', ')}</p></div>` : ''}
      ${f.items.length && f.texto ? `<div class="card"><div class="title" style="font-size:22px">Mensaje: lo que hay que comprar</div>
        <pre class="inv-msg">${esc(f.texto)}</pre>
        <button class="btn primary full" data-act="invCopy" style="min-height:72px;font-size:22px">📋 Copiar mensaje</button>
        <p class="hint" style="text-align:center;margin-top:8px">Pégalo en WhatsApp para pedir.</p></div>` : ''}`;
  };
  AFTER.faltantes = () => {
    if (S.online && !S.p.loaded) { S.p.loaded = true; invLoad().then(ok => { if (ok && S.view === 'faltantes') render(); }); }
  };
  ACT.invCopy = async () => {
    const f = LS.get(INV_LIST);
    try { await navigator.clipboard.writeText(f.texto); toast('Lista copiada. Pégala en WhatsApp.'); }
    catch {
      // Older tablets: select the text so it can be copied by hand
      const ta = document.createElement('textarea'); ta.value = f.texto; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast('Lista copiada.'); } catch { toast('No se pudo copiar.', true); }
      ta.remove();
    }
  };

  // ===================================================== 6. PREPARACIÓN =====
  // One screen, one tap per item. Every tap is saved on the tablet first and
  // sent in the background, so no wifi never loses a mark. An item not ready
  // by its time turns red here (and on the home screen) — never on the
  // owner's home page.
  const PREP_BOARD = 'g.prep.board', PREP_OUT = 'g.prep.out';
  let prepArm = null, prepArmTimer = null;            // the item waiting for the 2nd tap to undo
  const prepQueue = () => LS.get(PREP_OUT, []) || [];
  const cutoffAt = (date, hhmm) => Date.parse(`${date}T${hhmm}:00Z`) - TZ_OFFSET_H * 3600e3;
  const hhmmOf = sql => sql ? new Date(sql.replace(' ', 'T') + 'Z').toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }) : '';

  // The server's board for today + the taps not yet sent. SOTA runs 3 rondas
  // a day; the screen shows one ronda at a time (the current one unless the
  // gerente picks another).
  let prepRonda = null, prepRondaDate = null;
  function prepView() {
    const b = LS.get(PREP_BOARD);
    if (!b || !b.rondas) return null;
    const today = businessDate();
    const fresh = b.date === today;
    const now = Date.now();
    const current = (b.rondas.find(r => now < cutoffAt(today, r.hasta)) || { n: 3 }).n;
    if (prepRondaDate !== today) { prepRonda = null; prepRondaDate = today; }
    const sel = prepRonda || current;
    const local = {};
    for (const op of prepQueue()) if (op.date === today) local[`${op.ronda || 1}|${op.item_id}`] = op;
    const rondas = b.rondas.map(r => {
      const vencida = now >= cutoffAt(today, r.hasta);
      const items = r.items.map(it => {
        const op = local[`${r.n}|${it.id}`];
        const thrownOp = op && op.review && op.review.fraccion;
        const done = op ? (op.done && !thrownOp) : (fresh && it.done);
        const at = op ? (done ? new Date(op.device_ts).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }) : null) : (done ? hhmmOf(it.at) : null);
        const quien = op ? (done ? op.name : null) : (done ? it.quien : null);
        const tirado = thrownOp ? { fraccion: op.review.fraccion } : (op ? null : (fresh ? it.tirado : null));
        return { ...it, limite: r.hasta, done, at, quien, tarde: !done && vencida, tirado, pending: !!op };
      });
      return { n: r.n, hasta: r.hasta, vencida, items, listos: items.filter(i => i.done).length, total: items.length, tarde: items.filter(i => i.tarde) };
    });
    const cur = rondas[sel - 1];
    return { rondas, current, sel, items: cur.items, grupos: b.grupos, listos: cur.listos, total: cur.total, tarde: cur.tarde,
      tardeTodas: rondas.filter(r => r.tarde.length) };
  }


  // ---- quality review before "listo" (drawn images, no text needed) ----
  const ASPECTOS = [['sabor', 'Sabor'], ['olfato', 'Olfato'], ['textura', 'Textura'], ['apariencia', 'Apariencia']];
  const NOTAS = [[4, 'Excelente', '#2e7d32'], [3, 'Bueno', '#7cb342'], [2, 'Regular', '#f9a825'], [1, 'Malo', '#c62828']];
  const MOUTH = { 4: 'M28 58 Q50 82 72 58', 3: 'M32 62 Q50 74 68 62', 2: 'M32 66 L68 66', 1: 'M32 72 Q50 56 68 72' };
  const face = (n, color) => `<svg viewBox="0 0 100 100" width="64" height="64" aria-hidden="true">
      <circle cx="50" cy="50" r="46" fill="${color}"/>
      <circle cx="35" cy="40" r="6" fill="#fff"/><circle cx="65" cy="40" r="6" fill="#fff"/>
      <path d="${MOUTH[n]}" stroke="#fff" stroke-width="7" fill="none" stroke-linecap="round"/></svg>`;
  const trashImg = (size = 56) => `<svg viewBox="0 0 100 100" width="${size}" height="${size}" aria-hidden="true">
      <rect x="22" y="30" width="56" height="62" rx="6" fill="#fff"/>
      <rect x="14" y="18" width="72" height="10" rx="4" fill="#fff"/><rect x="40" y="8" width="20" height="10" rx="3" fill="#fff"/>
      <rect x="34" y="40" width="6" height="42" rx="3" fill="#c62828"/><rect x="47" y="40" width="6" height="42" rx="3" fill="#c62828"/>
      <rect x="60" y="40" width="6" height="42" rx="3" fill="#c62828"/></svg>`;
  // A hotel-pan inserto seen from the side, filled to the share that was thrown.
  const insertoImg = f => {
    const top = 22, bottom = 84, h = (bottom - top) * f;
    return `<svg viewBox="0 0 120 100" width="120" height="100" aria-hidden="true">
      <clipPath id="ins${f * 100}"><path d="M14 ${top} L106 ${top} L96 ${bottom} L24 ${bottom} Z"/></clipPath>
      <rect x="0" y="${bottom - h}" width="120" height="${h}" fill="#c62828" clip-path="url(#ins${f * 100})"/>
      <path d="M14 ${top} L106 ${top} L96 ${bottom} L24 ${bottom} Z" fill="none" stroke="#333" stroke-width="5" stroke-linejoin="round"/>
      <path d="M6 ${top} L114 ${top}" stroke="#333" stroke-width="7" stroke-linecap="round"/></svg>`;
  };
  const FRAC = [[0.25, '¼'], [0.5, '½'], [0.75, '¾'], [1, 'Todo']];

  function reviewHtml(it) {
    const rv = S.p.review;
    const all = ASPECTOS.every(([k]) => rv.scores[k]);
    const malo = ASPECTOS.some(([k]) => rv.scores[k] === 1);
    if (rv.step === 'trash') {
      return `<div class="rv">
        <button class="btn small back" data-act="rvBack">← Volver</button>
        <div class="rv-title rv-bad">${trashImg(64)}<div><b>${esc(it.nombre)}</b><span>Se tira. ¿Cuánto del inserto se tiró?</span></div></div>
        <div class="rv-frac">${FRAC.map(([f, l]) => `<button class="rv-fbtn" data-act="rvThrow" data-f="${f}">${insertoImg(f)}<b>${l}</b></button>`).join('')}</div>
      </div>`;
    }
    return `<div class="rv">
      <button class="btn small back" data-act="rvCancel">← Volver</button>
      <div class="rv-title"><div><b>${esc(it.nombre)}</b><span>Ronda ${rv.ronda} · prueba y califica las 4 cosas</span></div></div>
      ${ASPECTOS.map(([k, label]) => `<div class="rv-row"><div class="rv-label">${label}</div>
        <div class="rv-faces">${NOTAS.map(([n, name, color]) => `<button class="rv-face ${rv.scores[k] === n ? 'on' : rv.scores[k] ? 'off' : ''}"
          data-act="rvRate" data-k="${k}" data-n="${n}" style="--c:${color}">${face(n, color)}<span>${name}</span></button>`).join('')}</div></div>`).join('')}
      ${!all ? `<div class="rv-hint">Faltan ${ASPECTOS.filter(([k]) => !rv.scores[k]).length} por calificar</div>`
        : malo ? `<button class="rv-go bad" data-act="rvTrash">${trashImg(48)}<span>TIRAR</span></button>`
        : `<button class="rv-go ok" data-act="rvOk"><svg viewBox="0 0 100 100" width="48" height="48" aria-hidden="true"><path d="M20 52 L42 74 L82 28" stroke="#fff" stroke-width="12" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg><span>PROBADO, ESTÁ BIEN</span></button>`}
    </div>`;
  }
  function queueReview(it, extra) {
    const q = prepQueue();
    q.push({ client_uid: uid(), item_id: it.id, done: true, date: businessDate(), device_ts: new Date().toISOString(),
      ronda: S.p.review.ronda, token: S.session.token, name: S.session.name, review: { ...S.p.review.scores, ...extra } });
    LS.set(PREP_OUT, q);
    S.p.review = null; render(); window.scrollTo(0, S.p.scrollY || 0);
    prepSync();
  }
  ACT.rvRate = el => { S.p.review.scores[el.dataset.k] = Number(el.dataset.n); const y = window.scrollY; render(); window.scrollTo(0, y); };
  ACT.rvCancel = () => { S.p.review = null; render(); window.scrollTo(0, S.p.scrollY || 0); };
  ACT.rvBack = () => { S.p.review.step = 'rate'; render(); };
  ACT.rvTrash = () => { S.p.review.step = 'trash'; render(); window.scrollTo(0, 0); };
  ACT.rvOk = () => { const it = (prepView() || { items: [] }).items.find(i => i.id === S.p.review.item_id); if (it) queueReview(it, {}); };
  ACT.rvThrow = el => {
    const it = (prepView() || { items: [] }).items.find(i => i.id === S.p.review.item_id);
    if (!it) return;
    queueReview(it, { fraccion: Number(el.dataset.f) });
    toast('Registrado como tirado. Prueba la tanda nueva cuando esté.');
  };

  async function prepLoad() {
    try { const d = await api('GET', '/g/prep'); LS.set(PREP_BOARD, d); return true; }
    catch (e) { if (!e.offline) toast(e.message, true); return false; }
  }

  let prepSyncing = null;
  function prepSync() {
    if (prepSyncing) return prepSyncing;
    prepSyncing = (async () => {
      const q = prepQueue();
      if (!q.length) return;
      const tokens = [...new Set(q.map(o => o.token))];
      for (const token of tokens) {
        const batch = q.filter(o => o.token === token);
        const body = { device_now: new Date().toISOString(),
          marks: batch.map(({ client_uid, item_id, done, date, device_ts, ronda, review }) => ({ client_uid, item_id, done, date, device_ts, ronda, review })) };
        let r;
        try { r = await api('POST', '/g/prep/marks', body, token); }
        catch (e) {
          if (e.offline) return;
          if (e.status === 401 && S.session && token !== S.session.token) {
            try { r = await api('POST', '/g/prep/marks', body, S.session.token); } catch { continue; }
          } else continue;
        }
        const sent = new Set(batch.map(o => o.client_uid));
        LS.set(PREP_OUT, prepQueue().filter(o => !sent.has(o.client_uid)));
        if (r && r.board) LS.set(PREP_BOARD, r.board);
      }
      if (S.view === 'prep' || S.view === 'home') render();
    })().finally(() => { prepSyncing = null; });
    return prepSyncing;
  }
  setInterval(() => { if (prepQueue().length && S.online) prepSync(); }, 15e3);
  window.addEventListener('online', () => prepSync());
  // Lateness changes with the clock: refresh the board and redraw every minute.
  setInterval(() => {
    if (!S.session || (S.view !== 'prep' && S.view !== 'home')) return;
    if (S.view === 'prep' && (prepArm || S.p.review)) return;   // don't redraw under "¿quitar?" or an open review
    (S.online ? prepLoad() : Promise.resolve()).then(() => { if ((S.view === 'prep' && !prepArm) || S.view === 'home') render(); });
  }, 60e3);

  // A tablet left open for days keeps old code in memory: every 5 minutes, on
  // the home screen, ask the server for its version and reload if it changed.
  // Nothing is lost: drafts and queued marks live in localStorage.
  setInterval(async () => {
    if (S.view !== 'home' || !S.online || !S.build) return;
    try { const b = await api('GET', '/g/boot'); if (b.build && b.build !== S.build && S.view === 'home') location.reload(); }
    catch { /* offline: try later */ }
  }, 5 * 60e3);

  function prepHomeAlert() {
    const v = prepView();
    if (!v || !v.tardeTodas.length) return '';
    const r = v.tardeTodas[v.tardeTodas.length - 1];          // the latest ronda that's behind
    const names = r.tarde.slice(0, 4).map(i => esc(i.nombre)).join(', ') + (r.tarde.length > 4 ? ` y ${r.tarde.length - 4} más` : '');
    const others = v.tardeTodas.slice(0, -1).map(x => `Ronda ${x.n}: ${x.tarde.length}`).join(' · ');
    return `<button class="prep-alert" data-act="goPrepLate" data-r="${r.n}">⚠️ Ya pasó la hora de la Ronda ${r.n} (${esc(r.hasta)}) y falta probar: <b>${names}</b>
      ${others ? `<span>También falta: ${others}</span>` : ''}<span>Toca aquí</span></button>`;
  }
  function prepHomeLine() {
    const v = prepView();
    if (!v) return 'Probar y calificar';
    const c = v.rondas[v.current - 1];
    return `Ronda ${c.n}: ${c.listos} de ${c.total} probados`;
  }

  VIEWS.prep = () => {
    const v = prepView();
    if (v && S.p.review) {
      const it = v.items.find(i => i.id === S.p.review.item_id);
      if (it) return reviewHtml(it);
      S.p.review = null;
    }
    if (!v) return backBtn() + `<div class="card"><div class="big-note">${S.online ? 'Cargando…' : 'Sin conexión. Abre SOTA una vez con internet.'}</div></div>`;
    const allDone = v.listos === v.total;
    const tile = i => {
      const armed = prepArm === i.id;
      const cls = armed ? 'armed' : i.done ? 'done' : i.tarde ? 'late' : i.tirado ? 'thrown' : '';
      const sub = armed ? '¿Quitar? Toca otra vez'
        : i.done ? `✓ PROBADO${i.at ? ' · ' + esc(i.at) : ''}${i.quien ? ' · ' + esc(i.quien) : ''}`
        : i.tirado ? `Se tiró ${({ 0.25: '¼', 0.5: '½', 0.75: '¾', 1: 'todo' })[i.tirado.fraccion] || ''} · prueba la nueva tanda${i.tarde ? ' · ⚠️ tarde' : ''}`
        : i.tarde ? '⚠️ Tarde · toca para probar' : 'Toca para probar y calificar';
      return `<button class="prep-tile ${cls}" data-act="prepTap" data-id="${i.id}"><b>${esc(i.nombre)}</b><span>${sub}</span></button>`;
    };
    const tabs = `<div class="prep-rondas">${v.rondas.map(r => {
      const cls = [r.n === v.sel ? 'on' : '', r.listos === r.total ? 'ok' : r.tarde.length ? 'bad' : ''].join(' ');
      return `<button class="prep-ronda ${cls}" data-act="prepRonda" data-r="${r.n}"><b>Ronda ${r.n}</b>
        <span>hasta ${esc(r.hasta)}${r.n === v.current ? ' · ahora' : ''}</span><span>${r.listos === r.total ? '✓ completa' : `${r.listos} de ${r.total}`}</span></button>`;
    }).join('')}</div>`;
    return `${backBtn()}
      ${tabs}
      <div class="prep-head ${allDone ? 'ok' : v.tarde.length ? 'bad' : ''}">
        <div class="prep-count"><small>Ronda ${v.sel}:</small> ${v.listos} <small>de</small> ${v.total} <small>probados</small></div>
        <div>${allDone ? `¡Ronda ${v.sel} completa!` : v.tarde.length ? `⚠️ Ya pasó la hora (${esc(v.rondas[v.sel - 1].hasta)}): ${v.tarde.length} sin probar` : `Toca cada cosa para probarla · hasta ${esc(v.rondas[v.sel - 1].hasta)}`}</div>
      </div>
      ${v.grupos.map(g => `<div class="prep-group"><h3>${esc(g)}</h3>
        <div class="prep-grid">${v.items.filter(i => i.grupo === g).map(tile).join('')}</div></div>`).join('')}
      ${prepQueue().length ? `<p class="sync pending">${prepQueue().length} marca${prepQueue().length === 1 ? '' : 's'} guardada${prepQueue().length === 1 ? '' : 's'} en la tablet; se envían solas.</p>` : ''}`;
  };
  AFTER.prep = () => {
    if (!LS.get(PREP_BOARD) && S.online && !S.p.loading) { S.p.loading = true; prepLoad().then(() => { if (S.view === 'prep') render(); }); }
  };
  // Home shows the late items too: fetch the board when home opens (at most every 30 s).
  let prepLoadedAt = 0;
  AFTER.home = () => {
    if (!S.online || Date.now() - prepLoadedAt < 30e3) return;
    prepLoadedAt = Date.now();
    prepLoad().then(ok => { if (ok && S.view === 'home') render(); });
  };
  ACT.goPrep = () => { go('prep', { loading: true }); if (S.online) prepLoad().then(ok => { if (ok && S.view === 'prep' && !prepArm) render(); }); };
  ACT.prepRonda = el => { prepRonda = Number(el.dataset.r); prepArm = null; render(); };
  ACT.goPrepLate = el => { prepRonda = Number(el.dataset.r); ACT.goPrep(); };
  ACT.prepTap = el => {
    const id = Number(el.dataset.id);
    const v = prepView(); if (!v) return;
    const it = v.items.find(i => i.id === id); if (!it) return;
    if (it.done && prepArm !== id) {                       // 1st tap on a done item: ask (no dialog)
      prepArm = id; clearTimeout(prepArmTimer);
      prepArmTimer = setTimeout(() => { prepArm = null; if (S.view === 'prep') render(); }, 4000);
      return render();
    }
    clearTimeout(prepArmTimer); prepArm = null;
    if (!it.done) {                                        // not ready yet: taste and rate first
      S.p.scrollY = window.scrollY;
      S.p.review = { item_id: id, scores: {}, step: 'rate', ronda: v.sel };
      render(); window.scrollTo(0, 0);
      return;
    }
    const q = prepQueue();                                 // 2nd tap on a green tile: undo
    q.push({ client_uid: uid(), item_id: id, done: false, date: businessDate(), device_ts: new Date().toISOString(),
      ronda: v.sel, token: S.session.token, name: S.session.name });
    LS.set(PREP_OUT, q);
    render();
    prepSync();
  };

  // =========================================================== 1. SCAN =====
  let stream = null, scanning = false, lastHit = { code: '', at: 0 }, detector = null, autoBack = null;
  function stopCamera() {
    scanning = false; clearTimeout(autoBack);
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  }
  async function getDecoder(canvas) {
    if (detector) return detector;
    if ('BarcodeDetector' in window) {
      try {
        if ((await window.BarcodeDetector.getSupportedFormats()).includes('qr_code')) {
          const d = new window.BarcodeDetector({ formats: ['qr_code'] });
          detector = async cv => { const f = await d.detect(cv); return f.length ? f[0].rawValue : null; };
          return detector;
        }
      } catch { /* fall through */ }
    }
    // Local copy — the scanner must not depend on a CDN being reachable.
    if (!window.jsQR) await new Promise((ok, bad) => {
      const s = document.createElement('script'); s.src = '/gerente/jsQR.js';
      s.onload = ok; s.onerror = () => bad(new Error('decoder')); document.head.appendChild(s);
    });
    detector = async (cv, opts) => {
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      const img = ctx.getImageData(0, 0, cv.width, cv.height);
      const hit = window.jsQR(img.data, img.width, img.height, { inversionAttempts: opts && opts.invert ? 'attemptBoth' : 'dontInvert' });
      return hit && hit.data ? hit.data : null;
    };
    return detector;
  }
  function camError(e) {
    const n = e && e.name;
    if (n === 'NotAllowedError' || n === 'SecurityError') return 'La cámara no tiene permiso. Toca el candado 🔒 en la barra de direcciones, permite la cámara y recarga.';
    if (n === 'NotFoundError' || n === 'OverconstrainedError') return 'No se encontró ninguna cámara en esta tablet.';
    if (n === 'NotReadableError') return 'La cámara está ocupada por otra app. Ciérrala y vuelve a intentar.';
    if (e && e.message === 'decoder') return 'No se pudo cargar el lector de QR.';
    return 'No se pudo abrir la cámara.';
  }

  VIEWS.scan = () => {
    const c = S.p.customer;
    if (c) return backBtn() + customerCard(c);
    return `${backBtn()}
      <div class="card">
        <div class="title">Escanear tarjeta</div>
        ${S.p.msg ? `<div class="banner ${S.p.msg.kind}">${esc(S.p.msg.text)}</div>` : ''}
        <div style="position:relative"><video class="cam" id="cam" playsinline muted autoplay></video></div>
        <canvas id="camCanvas" style="display:none"></canvas>
        <p class="hint" id="camStatus">Abriendo cámara…</p>
<div id="focusWrap" style="display:none;margin-top:8px;align-items:center;gap:10px"><button class="btn" type="button" id="refocusBtn">🔍 reenfocar</button><input type="range" id="focusRange" style="flex:1;display:none"></div>
                <label id="brightWrap" style="display:none;align-items:center;gap:10px;font-weight:700"><input type="checkbox" id="brightMode" style="width:24px;height:24px"> ☀️ Pantalla brillante (oscurece la cámara)</label>
        <p class="hint" id="camDiag"></p>
      </div>
      <div class="card">
        <label class="f" style="margin-top:0">¿No funciona la cámara? Busca por teléfono</label>
        <div class="row">
          <input class="in" id="phone" type="tel" inputmode="tel" placeholder="871 123 4567" style="flex:2">
          <button class="btn primary" data-act="findPhone">Buscar</button>
        </div>
        <div id="matches">${(S.p.matches || []).map(m => `
          <div class="list-item"><div class="grow"><b>${esc(m.name)}</b><div class="hint">${esc(m.phone)}</div></div>
            <button class="btn small" data-act="pick" data-code="${esc(m.code)}">Elegir</button></div>`).join('')}</div>
      </div>`;
  };

  function customerCard(c) {
    const s = c.state, r = S.p.result;
    const prize = new Set(s.rewards.map(x => x.milestone));
    const dots = Array.from({ length: s.stampsNeeded }, (_, i) =>
      `<i class="${prize.has(i + 1) ? 'prize ' : ''}${i < s.stamps ? 'on' : ''}"></i>`).join('');
    let banner = '';
    if (r && r.kind === 'visit') banner = r.earned.length
      ? `<div class="banner ok">🎁 ¡Visita registrada! Ganó: ${esc(r.earned.join(' y '))}<small>Entrégale su recompensa y toca “Canjear”.</small></div>`
      : `<div class="banner ok">✓ Visita registrada</div>`;
    else if (r && r.kind === 'dup') banner = `<div class="banner warn">Esta tarjeta ya tiene su visita de hoy<small>Solo se registra una visita por día.</small></div>`;
    else if (r && r.kind === 'redeem') banner = `<div class="banner ok">🎉 Recompensa canjeada: ${esc(r.name)}</div>`;
    else if (r && r.kind === 'err') banner = `<div class="banner bad">${esc(r.text)}</div>`;
    const due = s.pending.length
      ? `<div class="banner warn">🎁 Recompensa pendiente: ${esc(s.pending.map(p => p.name).join(' y '))}</div>`
      : `<p class="hint">${s.nextReward ? `Le faltan ${s.toNext} visita${s.toNext === 1 ? '' : 's'} para su ${esc(s.nextReward.name)}.` : 'Tarjeta completa.'}</p>`;
    const canVisit = !c.stampedToday && !(r && (r.kind === 'visit' || r.kind === 'dup'));
    return `<div class="card">
      ${banner}
      <div class="title">${esc(c.name)}</div>
      <div><b style="font-size:22px">Visitas: ${String(s.stamps).padStart(2, '0')} / ${s.stampsNeeded}</b></div>
      <div class="stamps">${dots}</div>
      ${due}
      ${canVisit ? `<p><button class="btn primary full" data-act="visit" data-code="${esc(c.code)}">Registrar visita</button></p>`
        : (!r || r.kind === 'redeem' || r.kind === 'err') && c.stampedToday ? '<p class="hint">Ya tiene su visita de hoy.</p>' : ''}
      ${s.pending.map(p => `<p><button class="btn orange full" data-act="redeem" data-code="${esc(c.code)}" data-reward="${p.reward_id}">Canjear recompensa: ${esc(p.name)}</button></p>`).join('')}
      <p><button class="btn full" data-act="nextCustomer">Siguiente cliente</button></p>
    </div>`;
  }

  AFTER.scan = async () => {
    if (S.p.customer) return;
    const video = document.getElementById('cam'), canvas = document.getElementById('camCanvas'), status = document.getElementById('camStatus');
    stopCamera();
    try {
      stream = await navigator.mediaDevices.getUserMedia(window.QREnhance.constraints());
      if (S.view !== 'scan' || S.p.customer) return stopCamera();
      video.srcObject = stream; await video.play();
      await window.QREnhance.tune(stream.getVideoTracks()[0]);
      const track = stream.getVideoTracks()[0];
      const exp = window.QREnhance.alternate(track);
      const flipExposure = exp.tick;
      window.QREnhance.overlay(video.parentElement);
      const brightWrap = document.getElementById('brightWrap'), brightBox = document.getElementById('brightMode');
      if (exp.available) {
        brightWrap.style.display = 'flex';
        brightBox.checked = LS.get('g.bright', false);
        if (brightBox.checked) exp.force('darkest');
        brightBox.onchange = () => { LS.set('g.bright', brightBox.checked); exp.force(brightBox.checked ? 'darkest' : null); };
      }

        const fWrap = document.querySelector('#focusWrap'), fBtn = document.querySelector('#refocusBtn'), fRange = document.querySelector('#focusRange');
        const fi = window.QREnhance.focusInfo(track);
        if (fWrap && (fi.modes.length || fi.distance)) {
          fWrap.style.display = 'flex';
          fBtn.onclick = () => window.QREnhance.refocus(track);
          if (fi.distance && fi.modes.includes('manual')) {
            fRange.style.display = ''; fRange.min = fi.distance.min; fRange.max = fi.distance.max; fRange.step = fi.distance.step || 0.01;
            fRange.value = fi.current !== undefined ? fi.current : fi.distance.min;
            fRange.oninput = () => window.QREnhance.setFocus(track, Number(fRange.value));
          }
        }
      const controls = window.QREnhance.lightControls(track);
      const diagEl = document.getElementById('camDiag');
      setTimeout(() => { if (diagEl) diagEl.textContent = `enfoque: ${fi.modes.length ? fi.modes.join('/') : 'sin control'}${fi.distance ? ' + distancia' : ''} · ${video.videoWidth}×${video.videoHeight} · luz: ${controls.length ? controls.join(', ') : 'sin control (la cámara no lo permite)'}`; }, 800);
      const decode = await getDecoder(canvas);
      status.textContent = 'Apunta la cámara al código QR del cliente.';
      scanning = true;
      const tick = async () => {
        if (!scanning) return;
        if (video.readyState === video.HAVE_ENOUGH_DATA && video.videoWidth) {
          let found = null; try { found = await window.QREnhance.decodeFrame(video, decode); } catch { /* keep going */ }
          if (!found) flipExposure();
          if (found) {
            const code = String(found).trim().toUpperCase(), now = Date.now();
            // The same card held in front of the lens is one scan, not twenty.
            if (!(code === lastHit.code && now - lastHit.at < 8000)) { lastHit = { code, at: now }; scanning = false; return lookup({ code }); }
          }
        }
        setTimeout(tick, 180);                  // ~5 fps is plenty and keeps a cheap tablet cool
      };
      tick();
    } catch (e) { if (status) status.innerHTML = `<b style="color:var(--red)">${esc(camError(e))}</b> Usa la búsqueda por teléfono.`; }
  };

  async function lookup(q) {
    try {
      const r = await api('POST', '/g/loyalty/lookup', q);
      if (r.matches) return go('scan', { matches: r.matches });
      stopCamera(); go('scan', { customer: r.customer });
    } catch (e) { go('scan', { msg: { kind: 'bad', text: e.message } }); }
  }
  ACT.findPhone = () => { const v = document.getElementById('phone').value; if (v.trim()) lookup({ phone: v }); };
  ACT.pick = el => lookup({ code: el.dataset.code });
  ACT.nextCustomer = () => go('scan');
  ACT.visit = async el => {
    el.disabled = true;
    try {
      const r = await api('POST', '/g/loyalty/visit', { code: el.dataset.code });
      go('scan', { customer: r.customer, result: r.ok ? { kind: 'visit', earned: r.justEarned } : { kind: 'dup' } });
      // Nothing left to do for this customer → back to the camera on its own.
      if (!r.customer.state.pending.length) autoBack = setTimeout(() => { if (S.view === 'scan' && S.p.customer) go('scan'); }, 5000);
    } catch (e) { go('scan', { customer: S.p.customer, result: { kind: 'err', text: e.message } }); }
  };
  ACT.redeem = async el => {
    el.disabled = true;
    try {
      const r = await api('POST', '/g/loyalty/redeem', { code: el.dataset.code, reward_id: Number(el.dataset.reward) });
      go('scan', { customer: r.customer, result: { kind: 'redeem', name: r.redeemed } });
    } catch (e) { go('scan', { customer: S.p.customer, result: { kind: 'err', text: e.message } }); }
  };

  // ======================================================== 2. EXPENSE =====
  let exp = null;                               // form state survives re-renders
  const blankExp = () => ({ id: null, amount: '', category_id: null, account_id: null, note: '', photo: null, earn: null, redeem: null });
  // Payment chips grouped by type with badges (no balances on the tablet), and
  // a monedero: earn cashback on this purchase, or use its balance to pay.
  const GRUPO = { debit: 'Efectivo y bancos', credit: 'Tarjetas de crédito', payable: 'Por pagar (se paga después)' };
  const badges = a => (a.badges || []).map(b => `<span class="bdg ${b.kind}">${esc(b.text)}</span>`).join('');
  function payHtml(m) {
    let h = '';
    for (const t of ['debit', 'credit', 'payable']) {
      const g = m.accounts.filter(a => (a.type || 'debit') === t);
      if (g.length) h += `<div class="hint" style="margin:6px 0 4px">${GRUPO[t]}</div><div class="chips">${g.map(a =>
        `<button class="chip ${exp.account_id === a.id ? 'on' : ''}" data-act="xAcc" data-id="${a.id}">${esc(a.name)} ${badges(a)}</button>`).join('')}</div>`;
    }
    // A purchase can earn cashback AND use a monedero's balance: two switches.
    const mon = m.accounts.filter(a => a.type === 'cashback');
    if (mon.length) {
      h += `<label class="f">Monedero (cashback)</label><div class="row">
          <button class="btn ${exp.earn ? 'primary' : ''}" data-act="xCbOn" data-k="earn">${exp.earn ? '✓ ' : '+ '}Ganó cashback</button>
          <button class="btn ${exp.redeem ? 'primary' : ''}" data-act="xCbOn" data-k="redeem">${exp.redeem ? '✓ ' : '+ '}Usó saldo</button></div>`;
      const monChips = k => mon.length > 1 ? `<div class="chips" style="margin-top:6px">${mon.map(a =>
        `<button class="chip ${exp[k].account_id === a.id ? 'on' : ''}" data-act="xCbAcc" data-k="${k}" data-id="${a.id}">${esc(a.name)} ${badges(a)}</button>`).join('')}</div>` : '';
      if (exp.earn) {
        const a = mon.find(x => x.id === exp.earn.account_id) || {};
        h += `<div class="hint" style="margin-top:10px">Ganó</div>${monChips('earn')}<div class="row" style="margin-top:6px">
            <input class="in" id="xEarnAmt" inputmode="decimal" placeholder="$ ganado" value="${esc(exp.earn.amount || '')}">
            <input class="in" id="xEarnPct" inputmode="decimal" placeholder="%" value="${esc(exp.earn.percent ?? (exp.earn.amount ? '' : a.rate || ''))}"></div>`;
      }
      if (exp.redeem) h += `<div class="hint" style="margin-top:10px">Usó</div>${monChips('redeem')}
          <input class="in" id="xRedAmt" inputmode="decimal" placeholder="$ saldo que se usó" value="${esc(exp.redeem.amount || '')}" style="margin-top:6px">
          <p class="hint">El resto se paga con la cuenta marcada arriba. Si el monedero pagó todo, no marques otra.</p>`;
    }
    return h;
  }
  VIEWS.expense = () => {
    const m = S.p.meta;
    if (!m) return backBtn() + '<div class="card"><div class="big-note">Cargando…</div></div>';
    if (!exp) exp = blankExp();
    return `${backBtn()}
      ${exp.id ? '' : `<button class="btn primary full" data-act="goCompra" style="min-height:76px;font-size:22px;margin-bottom:14px">📦 Compra de insumos por producto<small style="display:block;font-size:15px;font-weight:600;opacity:.9">Comida, desechables, limpieza: producto, cantidad y costo</small></button>`}
      <div class="card">
        <div class="title">${exp.id ? 'Editar gasto' : 'Agregar gasto'}</div>
        <input class="in amount" id="xAmount" type="text" inputmode="decimal" placeholder="$0.00" value="${esc(exp.amount)}" autocomplete="off">
        <label class="f">Categoría</label>
        <div class="chips">
          ${m.categories.map(c => `<button class="chip ${exp.category_id === c.id ? 'on' : ''}" data-act="xCat" data-id="${c.id}">${esc(c.name)}</button>`).join('')}
          <button class="chip ${exp.category_id === 0 ? 'on' : ''}" data-act="xCat" data-id="0">Otro gasto</button>
        </div>
        <label class="f">¿De dónde salió el dinero?</label>
        ${payHtml(m)}
        <label class="f">Nota (opcional)</label>
        <input class="in" id="xNote" value="${esc(exp.note)}" placeholder="¿Qué se compró?" autocomplete="off">
        <label class="f">Foto del ticket (opcional)</label>
        <div class="row">
          <button class="btn" data-act="xPhoto">${exp.photo ? '📎 Foto lista — cambiar' : '📷 Tomar foto'}</button>
          ${exp.photo ? '<button class="btn" data-act="xNoPhoto">Quitar foto</button>' : ''}
        </div>
        <input type="file" id="xFile" accept="image/*" capture="environment" style="display:none">
        <p style="margin-top:18px"><button class="btn primary full" data-act="xSave">${exp.id ? 'Guardar cambios' : 'Guardar gasto'}</button></p>
        ${exp.id ? '<p><button class="btn full" data-act="xCancel">Cancelar edición</button></p>' : ''}
      </div>
      <div class="card">
        <div class="title" style="font-size:20px">Mis gastos de hoy</div>
        ${m.mine.length ? m.mine.map(x => `<div class="list-item">
            <div class="grow"><b>${money(x.amount)}</b> ${x.has_receipt ? '📎' : ''}
              <div class="hint">${esc(x.category_name || 'Otro gasto')}${x.account_name ? ' · ' + esc(x.account_name) : ''}${x.description && x.description !== x.category_name ? ' · ' + esc(x.description) : ''}</div></div>
            <button class="btn small" data-act="xEdit" data-id="${x.id}">Editar</button></div>`).join('')
          : '<p class="hint">Todavía no registras gastos hoy.</p>'}
      </div>`;
  };
  AFTER.expense = async () => {
    if (!S.p.meta) {
      try { const meta = await api('GET', '/g/expenses'); if (S.view === 'expense') go('expense', { meta }); }
      catch (e) { toast(e.offline ? 'Sin conexión. Para registrar gastos se necesita internet.' : e.message, true); }
      return;
    }
    const a = document.getElementById('xAmount'), n = document.getElementById('xNote'), f = document.getElementById('xFile');
    a.oninput = () => { exp.amount = a.value; };
    n.oninput = () => { exp.note = n.value; };
    const ea = document.getElementById('xEarnAmt'), ep = document.getElementById('xEarnPct'), ra = document.getElementById('xRedAmt');
    if (ea) ea.oninput = () => { exp.earn.amount = ea.value; if (ep && ea.value) { ep.value = ''; exp.earn.percent = ''; } };
    if (ep) { if (ep.value && exp.earn.percent === undefined && !exp.earn.amount) exp.earn.percent = ep.value;
      ep.oninput = () => { exp.earn.percent = ep.value; if (ep.value && ea) { ea.value = ''; exp.earn.amount = ''; } }; }
    if (ra) ra.oninput = () => { exp.redeem.amount = ra.value; };
    if (!exp.id && !exp.amount) a.focus();
    // Shrink the photo on the tablet: a 12 MP ticket is 4 MB, this is ~150 KB.
    f.onchange = () => {
      const file = f.files && f.files[0]; if (!file) return;
      const img = new Image();
      img.onload = () => {
        const k = Math.min(1, 1280 / Math.max(img.width, img.height));
        const cv = document.createElement('canvas'); cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
        cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
        exp.photo = cv.toDataURL('image/jpeg', 0.7).split(',')[1];
        URL.revokeObjectURL(img.src); render();
      };
      img.onerror = () => toast('No se pudo leer la foto.', true);
      img.src = URL.createObjectURL(file);
    };
  };
  ACT.xCat = el => { exp.category_id = Number(el.dataset.id); render(); };
  ACT.xAcc = el => { const id = Number(el.dataset.id); exp.account_id = exp.account_id === id ? null : id; render(); };
  ACT.xCbOn = el => {
    const k = el.dataset.k, mon = S.p.meta.accounts.filter(a => a.type === 'cashback');
    exp[k] = exp[k] ? null : { account_id: mon.length === 1 ? mon[0].id : null, amount: '' };
    render();
  };
  ACT.xCbAcc = el => { exp[el.dataset.k].account_id = Number(el.dataset.id); render(); };
  ACT.xPhoto = () => document.getElementById('xFile').click();
  ACT.xNoPhoto = () => { exp.photo = null; render(); };
  ACT.xCancel = () => { exp = blankExp(); render(); };
  ACT.xEdit = el => {
    const x = S.p.meta.mine.find(m => m.id === Number(el.dataset.id)); if (!x) return;
    const cbs = x.cashback || [], e = cbs.find(c => c.type === 'earn'), r = cbs.find(c => c.type === 'redeem');
    const paidByMon = x.account_id && (S.p.meta.accounts.find(a => a.id === x.account_id) || {}).type === 'cashback';
    exp = { id: x.id, amount: String(x.amount), category_id: x.category_id || 0, account_id: paidByMon ? null : x.account_id || null,
      note: x.description && x.description !== x.category_name && x.description !== 'Otro gasto' ? x.description : '', photo: null,
      earn: e ? { account_id: e.account_id, amount: e.rate ? '' : String(e.amount), percent: e.rate ? String(e.rate) : undefined } : null,
      redeem: r ? { account_id: r.account_id, amount: String(r.amount) } : paidByMon ? { account_id: x.account_id, amount: String(x.amount) } : null };
    render(); window.scrollTo(0, 0);
  };
  ACT.xSave = async el => {
    const amount = Number(String(exp.amount).replace(/[$,\s]/g, ''));
    if (!(amount > 0)) return toast('Escribe el monto.', true);
    if (exp.category_id === null) return toast('Elige una categoría.', true);
    let account_id = exp.account_id;
    const cashback = [], n = v => Number(String(v ?? '').replace(/[$,\s]/g, '')) || 0;
    if (exp.earn) {
      if (!exp.earn.account_id) return toast('Elige en qué monedero se ganó.', true);
      const c = { type: 'earn', account_id: exp.earn.account_id };
      if (exp.earn.percent) c.percent = n(exp.earn.percent); else if (n(exp.earn.amount) > 0) c.amount = n(exp.earn.amount);
      else return toast('Escribe cuánto cashback se ganó ($ o %).', true);
      cashback.push(c);
    }
    if (exp.redeem) {
      if (!exp.redeem.account_id) return toast('Elige de qué monedero se usó.', true);
      const r = n(exp.redeem.amount);
      if (!(r > 0)) return toast('Escribe cuánto saldo se usó.', true);
      if (!account_id && Math.abs(r - amount) < 0.005) account_id = exp.redeem.account_id;      // the monedero paid it all
      else if (!account_id) return toast('Marca con qué cuenta se pagó el resto.', true);
      else cashback.push({ type: 'redeem', account_id: exp.redeem.account_id, amount: r });
    }
    el.disabled = true;
    const body = { amount, category_id: exp.category_id || null, account_id, cashback, note: exp.note, receipt_base64: exp.photo || undefined };
    try {
      const r = exp.id ? await api('PUT', `/g/expenses/${exp.id}`, body) : await api('POST', '/g/expenses', body);
      toast(exp.id ? 'Gasto actualizado' : `Gasto guardado: ${money(amount)}`);
      exp = blankExp(); S.p.meta.mine = r.mine; render();
    } catch (e) {
      el.disabled = false;
      // The form stays exactly as typed — nothing is lost, it just isn't saved yet.
      toast(e.offline ? 'Sin conexión: el gasto AÚN NO se guardó. Vuelve a tocar Guardar cuando regrese el wifi.' : e.message, true);
    }
  };

  // ====================================================== 3. CHECKLIST =====
  // Local copy of a run:  g.cl.<runId> = { run, local:{itemId:{checked,at}}, queue:[op], comments, dirty, open }
  // "queue" is everything not yet confirmed by the server. Each op remembers
  // the PIN session that made it, so a tap is credited to whoever tapped even
  // if it reaches the server after someone else has taken over the tablet.
  const clKey = id => `g.cl.${id}`;
  const loadCl = id => LS.get(clKey(id));
  const saveCl = st => { if (!LS.set(clKey(st.run.id), st)) toast('La tablet no tiene espacio para guardar el avance.', true); };
  const ptr = () => LS.get('g.cl.ptr', {});
  function pendingOps() { return LS.keys('g.cl.').filter(k => k !== 'g.cl.ptr').reduce((n, k) => n + ((LS.get(k) || {}).queue || []).length, 0); }
  function isOn(st, item) { const l = st.local[item.id]; return l ? l.checked : !!item.checked_at; }
  function counts(st) {
    let done = 0, total = 0;
    for (const s of st.run.sections) for (const it of s.items) { total++; if (isOn(st, it)) done++; }
    return { done, total };
  }
  function adoptRun(run) {
    const old = loadCl(run.id);
    const st = old ? { ...old, run } : { run, local: {}, queue: [], comments: run.comments || '', dirty: false, open: null };
    // Server truth wins for anything we are not still waiting to send.
    const waiting = new Set(st.queue.map(o => o.item_id));
    for (const id of Object.keys(st.local)) if (!waiting.has(Number(id))) delete st.local[id];
    if (!st.dirty) st.comments = run.comments || '';
    if (run.status === 'completed') { st.queue = []; st.local = {}; st.dirty = false; }
    if (st.open === null || st.open === undefined) {
      const first = run.sections.find(s => s.items.some(it => !isOn(st, it)));
      st.open = first ? first.pos : -1;
    }
    saveCl(st);
    const p = ptr(); p[run.type] = { date: run.business_date, id: run.id }; LS.set('g.cl.ptr', p);
    return st;
  }
  // Old finished runs don't need to live on the tablet.
  function tidy() {
    const keepFrom = new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 10);
    for (const k of LS.keys('g.cl.')) {
      if (k === 'g.cl.ptr') continue;
      const st = LS.get(k);
      if (!st || !st.run || (st.run.business_date < keepFrom && !(st.queue || []).length)) LS.del(k);
    }
  }

  VIEWS.checklists = () => {
    const t = S.p.today, p = ptr(), bd = businessDate();
    const tile = (type, label, ico) => {
      const local = p[type] && p[type].date === bd ? loadCl(p[type].id) : null;
      const info = t ? t[type] : null;
      let sub = '';
      if (info && !info.configured && info.status === 'none') sub = 'Aún no está configurado';
      else if ((info && info.status === 'completed') || (local && local.run.status === 'completed')) sub = '✓ Terminado hoy — ver';
      else if (local) { const c = counts(local); sub = `En curso: ${c.done} / ${c.total} — continuar`; }
      else if (info && info.status === 'in_progress') sub = `En curso: ${info.done} / ${info.total} — continuar`;
      else sub = 'Iniciar';
      return `<button class="${type === 'apertura' ? 'b2' : 'b3'}" data-act="openCl" data-type="${type}"><span class="ico">${ico}</span>${label}<small>${sub}</small></button>`;
    };
    return `${backBtn()}
      <div class="home" style="grid-template-columns:1fr 1fr">${tile('apertura', 'Apertura', '🌅')}${tile('cierre', 'Cierre', '🌙')}</div>
      <p style="margin-top:14px"><button class="btn full" data-act="goHistory">Historial (últimos 7 días)</button></p>`;
  };
  AFTER.checklists = async () => {
    if (S.p.today) return;
    try { const today = await api('GET', '/g/checklist/today'); if (S.view === 'checklists') { S.p.today = today; render(); } }
    catch { /* offline: the tiles fall back to what the tablet has saved */ }
  };
  ACT.openCl = el => openChecklist(el.dataset.type);
  ACT.goHistory = () => go('history');

  async function openChecklist(type) {
    try {
      const r = await api('POST', '/g/checklist/start', { type });
      const st = adoptRun(r.run);
      go('checklist', { type, id: st.run.id });
      syncAll();
    } catch (e) {
      // Offline: carry on from the copy on the tablet if today's run is there.
      const p = ptr()[type];
      if (e.offline && p && p.date === businessDate() && loadCl(p.id)) return go('checklist', { type, id: p.id });
      toast(e.offline ? 'Sin conexión. Para iniciar el checklist se necesita internet (después ya puedes seguir sin wifi).' : e.message, true);
    }
  }

  function sectionHtml(st, s, readonly) {
    const done = s.items.filter(it => isOn(st, it)).length;
    const open = readonly || st.open === s.pos;
    return `<div class="sec ${done === s.items.length ? 'done' : ''}" data-sec="${s.pos}">
      <button class="sec-head" data-act="toggleSec" data-pos="${s.pos}">
        <span class="t">${esc(s.title)}</span><span class="n">${done} / ${s.items.length}</span>
        ${readonly ? '' : `<span class="arrow">${open ? '▲' : '▼'}</span>`}
      </button>
      ${open ? `${s.note ? `<div class="sec-note">${esc(s.note)}</div>` : ''}
        ${s.items.map(it => {
          const on = isOn(st, it), l = st.local[it.id];
          const when = on ? hhmm(l ? l.at : it.checked_at) : '';
          return `<button class="item ${on ? 'on' : ''} ${it.warning ? 'warn' : ''}" data-act="tick" data-id="${it.id}" ${readonly ? 'disabled' : ''}>
            <span class="box">${on ? '✓' : ''}</span><span class="txt">${esc(it.text)}</span>
            <span class="when">${when}${readonly && it.checked_by_name ? ' · ' + esc(it.checked_by_name) : ''}</span></button>`;
        }).join('')}` : ''}
    </div>`;
  }
  const syncLine = st => st.run.status === 'completed' ? ''
    : st.queue.length || st.dirty
      ? `<span class="sync pending">Guardado en la tablet · ${S.online ? 'enviando…' : 'se enviará al volver el wifi'}</span>`
      : '<span class="sync">✓ Todo guardado</span>';

  VIEWS.checklist = () => {
    const st = loadCl(S.p.id);
    if (!st) return backBtn('← Regresar', 'goChecklists') + '<div class="card">No se encontró el checklist.</div>';
    const run = st.run, c = counts(st), readonly = run.status === 'completed';
    const label = run.type === 'apertura' ? 'Apertura' : 'Cierre';
    return `${backBtn('← Regresar', 'goChecklists')}
      ${readonly ? `<div class="banner ok">✓ ${label} terminado${run.finished_at ? ' a las ' + hhmm(run.finished_at) : ''}
        <small>${esc((run.gerentes || []).map(g => g.name).join(', '))} · inició ${hhmm(run.started_at)} · este registro ya no se puede modificar.</small></div>` : ''}
      <div class="progress">
        <div class="nums"><div>${label} · <span>${dayLabel(run.business_date)}</span></div><div id="clNum">${c.done} / ${c.total}</div></div>
        <div class="bar"><div id="clBar" style="width:${c.total ? Math.round(100 * c.done / c.total) : 0}%"></div></div>
        <div id="clSync" style="margin-top:6px">${syncLine(st)}</div>
      </div>
      ${run.header_note ? `<p class="hint"><b>${esc(run.header_note)}</b></p>` : ''}
      <div id="clSecs">${run.sections.map(s => sectionHtml(st, s, readonly)).join('')}</div>
      <div class="card">
        <label class="f" style="margin-top:0">Comentarios / Incidencias</label>
        ${readonly ? `<p>${esc(run.comments || 'Sin comentarios.')}</p>`
          : `<textarea class="in" id="clComments" placeholder="${esc(run.comments_placeholder || '')}">${esc(st.comments || '')}</textarea>`}
        ${run.footer_note ? `<div class="footer-red">${esc(run.footer_note)}</div>` : ''}
      </div>
      ${readonly ? '' : `<p><button class="btn primary full" id="clFinish" data-act="finishCl" ${c.done === c.total ? '' : 'disabled'}>Finalizar ${label.toLowerCase()}</button></p>
        <p class="hint" id="clLeft">${c.done === c.total ? '' : `Faltan ${c.total - c.done} actividades por marcar.`}</p>`}`;
  };
  AFTER.checklist = () => {
    const ta = document.getElementById('clComments');
    if (ta) ta.oninput = () => {
      const st = loadCl(S.p.id); if (!st) return;
      st.comments = ta.value; st.dirty = true; saveCl(st); scheduleSync();
      const sy = document.getElementById('clSync'); if (sy) sy.innerHTML = syncLine(st);
    };
  };
  function redrawSections(st) {
    const el = document.getElementById('clSecs');
    if (el) el.innerHTML = st.run.sections.map(s => sectionHtml(st, s, false)).join('');
  }
  function redrawProgress(st) {
    const c = counts(st);
    const n = document.getElementById('clNum'), b = document.getElementById('clBar'), f = document.getElementById('clFinish'),
      l = document.getElementById('clLeft'), sy = document.getElementById('clSync');
    if (n) n.textContent = `${c.done} / ${c.total}`;
    if (b) b.style.width = (c.total ? Math.round(100 * c.done / c.total) : 0) + '%';
    if (f) f.disabled = c.done !== c.total;
    if (l) l.textContent = c.done === c.total ? '' : `Faltan ${c.total - c.done} actividades por marcar.`;
    if (sy) sy.innerHTML = syncLine(st);
  }
  ACT.goChecklists = () => go('checklists');
  ACT.toggleSec = el => {
    const st = loadCl(S.p.id); if (!st || st.run.status === 'completed') return;
    const pos = Number(el.dataset.pos);
    st.open = st.open === pos ? -1 : pos; saveCl(st); redrawSections(st);
  };
  ACT.tick = el => {
    const st = loadCl(S.p.id); if (!st || st.run.status === 'completed') return;
    const id = Number(el.dataset.id);
    const sec = st.run.sections.find(s => s.items.some(it => it.id === id));
    const item = sec.items.find(it => it.id === id);
    const checked = !isOn(st, item), at = new Date().toISOString();
    // Saved to the tablet FIRST, then drawn, then (eventually) sent.
    st.local[id] = { checked, at };
    st.queue.push({ item_id: id, checked, at, token: S.session.token });
    // Finishing a section folds it away and opens the next one with work left.
    if (checked && sec.items.every(it => isOn(st, it))) {
      const next = st.run.sections.find(s => s.items.some(it => !isOn(st, it)));
      st.open = next ? next.pos : -1;
      saveCl(st); redrawSections(st);
      const nx = next && document.querySelector(`[data-sec="${next.pos}"]`);
      if (nx) nx.scrollIntoView({ block: 'start' }), window.scrollBy(0, -150);
    } else {
      saveCl(st);
      el.classList.toggle('on', checked);
      el.querySelector('.box').textContent = checked ? '✓' : '';
      el.querySelector('.when').textContent = checked ? hhmm(at) : '';
      const done = sec.items.filter(it => isOn(st, it)).length;
      const secEl = el.closest('.sec');
      secEl.querySelector('.n').textContent = `${done} / ${sec.items.length}`;
      secEl.classList.toggle('done', done === sec.items.length);
    }
    redrawProgress(st);
    scheduleSync();
  };
  ACT.finishCl = async el => {
    let st = loadCl(S.p.id); if (!st) return;
    const c = counts(st);
    if (c.done !== c.total) return;
    el.disabled = true;
    const ta = document.getElementById('clComments');
    try {
      await syncAll();                          // flush taps made under earlier PIN sessions first
      st = loadCl(S.p.id);
      const r = await api('POST', '/g/checklist/finish', { run_id: st.run.id, comments: ta ? ta.value : st.comments,
        ops: st.queue.map(({ item_id, checked, at }) => ({ item_id, checked, at })) });
      adoptRun(r.run); toast('Checklist finalizado ✓'); render(); window.scrollTo(0, 0);
    } catch (e) {
      el.disabled = false;
      if (e.data && e.data.run) { adoptRun(e.data.run); render(); }
      toast(e.offline ? 'Sin conexión. Tu avance está guardado en la tablet; toca Finalizar cuando regrese el wifi.' : e.message, true);
    }
  };

  // ---- background sync ----------------------------------------------------
  let syncTimer = null, syncing = null;
  function scheduleSync() { clearTimeout(syncTimer); syncTimer = setTimeout(syncAll, 1200); }
  function syncAll() {
    if (syncing) return syncing;
    syncing = (async () => {
      for (const k of LS.keys('g.cl.')) {
        if (k === 'g.cl.ptr') continue;
        let st = LS.get(k);
        if (!st || !st.run || st.run.status === 'completed' || !(st.queue.length || st.dirty)) continue;
        // One request per PIN session, so each tap is credited to its gerente.
        const tokens = [...new Set(st.queue.map(o => o.token))];
        if (!tokens.length && S.session) tokens.push(S.session.token);
        for (const token of tokens) {
          const batch = st.queue.filter(o => o.token === token);
          const sendComments = st.dirty && S.session && token === S.session.token;
          const body = { run_id: st.run.id, ops: batch.map(({ item_id, checked, at }) => ({ item_id, checked, at })),
            comments: sendComments ? st.comments : undefined };
          let r;
          try { r = await api('POST', '/g/checklist/sync', body, token); }
          catch (e) {
            if (e.offline) return;              // try again when the wifi is back
            // That gerente's session ran out: send under whoever is here now
            // rather than lose the ticks.
            if (e.status === 401 && S.session && token !== S.session.token) {
              try { r = await api('POST', '/g/checklist/sync', body, S.session.token); } catch { continue; }
            } else continue;
          }
          // Re-read: the gerente may have tapped more while this was in flight.
          st = LS.get(k) || st;
          const sent = new Set(batch.map(o => `${o.item_id}|${o.at}`));
          st.queue = st.queue.filter(o => !sent.has(`${o.item_id}|${o.at}`));
          if (sendComments && st.comments === body.comments) st.dirty = false;
          LS.set(k, st);
          adoptRun(r.run);
          st = LS.get(k);
        }
        if (S.view === 'checklist' && S.p.id === st.run.id) {
          if (st.run.status === 'completed') render();
          else { const sy = document.getElementById('clSync'); if (sy) sy.innerHTML = syncLine(st); }
        }
      }
    })().finally(() => { syncing = null; });
    return syncing;
  }
  setInterval(() => { if (pendingOps()) syncAll(); }, 20e3);

  // ---- history ------------------------------------------------------------
  VIEWS.history = () => {
    const rows = S.p.rows;
    return `${backBtn('← Regresar', 'goChecklists')}<div class="card"><div class="title">Historial · últimos 7 días</div>
      ${!rows ? '<p class="hint">Cargando…</p>' : !rows.length ? '<p class="hint">Aún no hay registros.</p>' : rows.map(r => `
        <div class="list-item">
          <div class="grow"><b>${r.type === 'apertura' ? '🌅 Apertura' : '🌙 Cierre'} · ${dayLabel(r.business_date)}</b>
            <div class="hint">${esc(r.gerentes || '')} · ${hhmm(r.started_at)}${r.finished_at ? ' – ' + hhmm(r.finished_at) + ` (${r.duration_min} min)` : ''}
              ${r.status === 'completed' ? '<span class="pill ok">Terminado</span>' : `<span class="pill warn">En curso ${r.done}/${r.total}</span>`}
              ${r.has_comments ? '<span class="pill">💬 Comentarios</span>' : ''}</div></div>
          <button class="btn small" data-act="seeRun" data-id="${r.id}">Ver</button>
        </div>`).join('')}</div>`;
  };
  AFTER.history = async () => {
    if (S.p.rows) return;
    try { const rows = await api('GET', '/g/checklist/history'); if (S.view === 'history') { S.p.rows = rows; render(); } }
    catch (e) { toast(e.offline ? 'Sin conexión. El historial necesita internet.' : e.message, true); }
  };
  ACT.seeRun = async el => {
    try { const run = await api('GET', `/g/checklist/run/${el.dataset.id}`); go('record', { run }); }
    catch (e) { toast(e.message, true); }
  };
  VIEWS.record = () => {
    const run = S.p.run, st = { run, local: {} };
    const label = run.type === 'apertura' ? 'Apertura' : 'Cierre';
    return `${backBtn('← Historial', 'goHistory')}
      <div class="card"><div class="title">${label} · ${dayLabel(run.business_date)}</div>
        <p>${run.status === 'completed' ? '<span class="pill ok">Terminado</span>' : '<span class="pill warn">En curso</span>'}
          <b>${run.done} / ${run.total}</b></p>
        <p class="hint">Gerente(s): ${esc(run.gerentes.map(g => g.name).join(', '))}<br>
          Inicio ${hhmm(run.started_at)}${run.finished_at ? ' · Fin ' + hhmm(run.finished_at) : ''}</p></div>
      ${run.sections.map(s => sectionHtml(st, s, true)).join('')}
      <div class="card"><label class="f" style="margin-top:0">Comentarios / Incidencias</label><p>${esc(run.comments || 'Sin comentarios.')}</p></div>`;
  };

  // ---------------------------------------------------------------- boot ----
  async function start() {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/gerente/sw.js', { scope: '/gerente/' }).catch(() => {});
    tidy();
    try { S.boot = await api('GET', '/g/boot'); if (S.boot.registered) LS.set('g.boot', S.boot); else LS.del('g.boot'); S.build = S.boot.build; }
    catch { S.boot = LS.get('g.boot'); }       // offline: use what this tablet already knows
    if (!S.boot) return go('dead');
    if (!S.boot.registered) return go('setup');
    const saved = LS.get('g.session');
    if (saved && saved.token && Date.now() - (saved.last || 0) < IDLE_MS) {
      S.session = { id: saved.id, name: saved.name, token: saved.token }; S.lastActive = Date.now();
      go('home'); syncAll();
    } else { LS.del('g.session'); go('pin'); }
  }
  start();
})();
