/* Al Día — shared UI helpers used by every view module */
'use strict';
App.ui = (() => {
  const { api, state, render, money, esc, fmtDate, fmtRange, today, addDays, addMonths, toast } = App;

  const isOwner = () => state.me?.user.role === 'owner';
  const qLoc = () => `location=${state.locationId}`;

  // ---- simple bottom-sheet modal ----
  function modal(html, onBind) {
    const wrap = document.createElement('div');
    wrap.className = 'modal-wrap';
    wrap.innerHTML = `<div class="modal">${html}</div>`;
    wrap.onclick = e => { if (e.target === wrap) wrap.remove(); };
    document.body.appendChild(wrap);
    onBind(wrap, () => wrap.remove());
  }

  // ---- period switcher (day/week/month/custom + prev/next) ----
  function customRange() {
    if (!state.customStart) state.customStart = addDays(today(), -13);
    if (!state.customEnd) state.customEnd = today();
    return { start: state.customStart, end: state.customEnd };
  }

  function periodBar(d) {
    const isCustom = state.granularity === 'custom';
    const label = isCustom ? fmtRange(d.current.start, d.current.periodEnd || d.current.end)
      : state.granularity === 'day' ? fmtDate(state.anchor, { weekday: 'long', month: 'long', day: 'numeric' })
      : state.granularity === 'week' ? fmtRange(d.current.start, d.current.periodEnd || d.current.end)
      : new Date(state.anchor + 'T12:00:00').toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    const cr = customRange();
    return `
    <div class="period-bar">
      <div class="seg">
        ${['day', 'week', 'month', 'custom'].map(g =>
          `<button class="seg-btn ${state.granularity === g ? 'on' : ''}" data-gran="${g}">${g[0].toUpperCase() + g.slice(1)}</button>`).join('')}
      </div>
      ${isCustom ? `
      <div class="custom-range">
        <input type="date" id="crStart" value="${cr.start}">
        <span class="hint">→</span>
        <input type="date" id="crEnd" value="${cr.end}">
        <button class="btn tiny" id="crApply">Apply</button>
      </div>` : ''}
      <div class="period-nav">
        <button class="icon-btn" id="prevPeriod" aria-label="Previous">‹</button>
        <span class="period-label">${esc(label)}</span>
        <button class="icon-btn" id="nextPeriod" aria-label="Next">›</button>
        ${!isCustom && state.anchor !== today() ? '<button class="btn tiny" id="goToday">Today</button>' : ''}
      </div>
    </div>`;
  }

  function bindPeriodBar(app) {
    // Only the granularity buttons — not other .seg-btn elements like the
    // Costs/Accounts sub-tabs, whose handlers this would otherwise overwrite.
    app.querySelectorAll('.seg-btn[data-gran]').forEach(b => b.onclick = () => {
      state.granularity = b.dataset.gran;
      localStorage.setItem('aldia_gran', b.dataset.gran);
      render();
    });
    const move = dir => {
      if (state.granularity === 'custom') {
        // slide the custom window by its own length
        const cr = customRange();
        const len = Math.round((Date.parse(cr.end) - Date.parse(cr.start)) / 864e5) + 1;
        state.customStart = addDays(cr.start, dir * len);
        state.customEnd = addDays(cr.end, dir * len);
      } else {
        state.anchor = state.granularity === 'month' ? addMonths(state.anchor, dir)
          : addDays(state.anchor, dir * (state.granularity === 'week' ? 7 : 1));
      }
      render();
    };
    app.querySelector('#prevPeriod').onclick = () => move(-1);
    app.querySelector('#nextPeriod').onclick = () => move(1);
    const t = app.querySelector('#goToday');
    if (t) t.onclick = () => { state.anchor = today(); render(); };
    const apply = app.querySelector('#crApply');
    if (apply) apply.onclick = () => {
      const s = app.querySelector('#crStart').value, e = app.querySelector('#crEnd').value;
      if (!s || !e) return;
      state.customStart = s <= e ? s : e;
      state.customEnd = s <= e ? e : s;
      render();
    };
  }

  function periodQuery() {
    if (state.granularity === 'custom') {
      const cr = customRange();
      return `granularity=custom&start=${cr.start}&end=${cr.end}&date=${today()}`;
    }
    return `granularity=${state.granularity}&date=${state.anchor}`;
  }

  const fetchDashboard = () => api(`/dashboard?${qLoc()}&${periodQuery()}`);

  // ---- SVG trend chart, no dependencies ----
  function trendChart(rows) {
    const W = 640, H = 200, PAD = { l: 8, r: 8, t: 10, b: 22 };
    const max = Math.max(...rows.map(r => Math.max(r.revenue, r.costs)), 1);
    const x = i => PAD.l + i * (W - PAD.l - PAD.r) / (rows.length - 1);
    const y = v => PAD.t + (1 - v / max) * (H - PAD.t - PAD.b);
    const line = key => rows.map((r, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(r[key]).toFixed(1)}`).join('');
    const area = `M${x(0)},${y(rows[0].revenue)} ${rows.map((r, i) => `L${x(i)},${y(r.revenue)}`).join(' ')} L${x(rows.length - 1)},${H - PAD.b} L${x(0)},${H - PAD.b} Z`;
    const labels = [0, Math.floor(rows.length / 2), rows.length - 1].map(i =>
      `<text x="${x(i)}" y="${H - 6}" class="ch-label" text-anchor="${i === 0 ? 'start' : i === rows.length - 1 ? 'end' : 'middle'}">${fmtDate(rows[i].date, { month: 'short', day: 'numeric' })}</text>`).join('');
    return `<svg viewBox="0 0 ${W} ${H}" class="chart" preserveAspectRatio="none" role="img" aria-label="Revenue vs costs, last 30 days">
      <line x1="${PAD.l}" y1="${H - PAD.b}" x2="${W - PAD.r}" y2="${H - PAD.b}" class="ch-axis"/>
      <path d="${area}" class="ch-area"/>
      <path d="${line('revenue')}" class="ch-line rev"/>
      <path d="${line('costs')}" class="ch-line cost"/>
      ${labels}
    </svg>`;
  }

  // ---- shared "move this day's log to another date" dialog ----
  function moveDayDialog(what, fromDate, doMove) {
    modal(`
      <h3>Move ${what}</h3>
      <p class="hint">Everything logged on ${fmtDate(fromDate)} moves to the date you pick.</p>
      <form id="moveForm">
        <label>New date<input type="date" name="to" value="${fromDate}" max="${today()}" required></label>
        <div class="modal-actions">
          <button type="button" class="btn" data-close>Cancel</button>
          <button type="submit" class="btn primary">Move</button>
        </div>
      </form>`, (wrap, close) => {
      wrap.querySelector('[data-close]').onclick = close;
      wrap.querySelector('#moveForm').onsubmit = async e => {
        e.preventDefault();
        const to = new FormData(e.target).get('to');
        if (to === fromDate) { close(); return; }
        try { await doMove(to); close(); toast('Moved to ' + fmtDate(to)); render(); }
        catch (err) { toast(err.message, true); }
      };
    });
  }

  // ---- payment accounts ----------------------------------------------------
  // /accounts/options gives every account grouped by type with first-pass
  // recommendation badges. accountOptions() renders a <select>'s options.
  const accountsFor = (amount = 0, store = '') =>
    api(`/accounts/options?${qLoc()}&amount=${Number(amount) || 0}&store=${encodeURIComponent(store || '')}`);
  const badgeText = a => (a.badges || []).map(b => b.text).join(' · ');
  function accountOptions(opts, selected, { types = ['debit', 'credit', 'cashback'], blank = '—' } = {}) {
    const sel = Number(selected) || null;
    return (blank !== null ? `<option value="">${esc(blank)}</option>` : '') + opts.groups.filter(g => types.includes(g.type)).map(g =>
      `<optgroup label="${esc(g.label)}">${g.accounts.map(a =>
        `<option value="${a.id}" ${a.id === sel ? 'selected' : ''}>${esc(a.name)}${badgeText(a) ? ' — ' + esc(badgeText(a)) : ''}</option>`).join('')}</optgroup>`).join('');
  }

  /* Payment + cashback for a single purchase (one-off forms). Renders into
     `el`; `amountInput` is the form's amount field (badges follow it).
     initial: { account_id, cashback: { type, account_id, amount, rate } | null }
     .value() → { account_id, cashback } ready for the API. */
  function payWidget(el, opts, { amountInput = null, initial = {} } = {}) {
    const byId = id => opts.accounts.find(a => a.id === Number(id));
    const st = { main: null, mode: null, rest: null, amount: '', percent: '' };
    const cb = initial.cashback;
    if (cb) {
      st.main = cb.account_id; st.mode = cb.type; st.rest = initial.account_id || null;
      if (cb.rate) st.percent = String(cb.rate); else st.amount = String(cb.amount);
    } else if (initial.account_id && byId(initial.account_id) && byId(initial.account_id).type === 'cashback') {
      st.main = initial.account_id; st.mode = 'redeem';          // paid entirely from the monedero
      st.amount = amountInput ? amountInput.value : '';
    } else st.main = initial.account_id || null;

    function draw() {
      const main = byId(st.main);
      const isCb = main && main.type === 'cashback';
      el.innerHTML = `
        <label>Paid from <span class="hint">(optional)</span>
          <select class="pw-main">${accountOptions(opts, st.main)}</select></label>
        ${isCb ? `<div class="pw-cb card" style="margin:6px 0 10px;padding:10px">
          <div class="quick-actions" style="margin:0 0 8px">
            <button type="button" class="btn tiny ${st.mode === 'earn' ? 'primary' : ''}" data-mode="earn">Earn cashback</button>
            <button type="button" class="btn tiny ${st.mode === 'redeem' ? 'primary' : ''}" data-mode="redeem">Redeem cashback</button>
          </div>
          ${st.mode === 'earn' ? `<div class="row2">
              <label>Amount earned<input class="pw-amt" type="number" inputmode="decimal" step="any" min="0" value="${esc(st.amount)}" placeholder="$"></label>
              <label>…or % of the purchase<input class="pw-pct" type="number" inputmode="decimal" step="any" min="0" max="100" value="${esc(st.percent || (st.amount ? '' : (main.rate || main.cashback && main.cashback.rate || '')))}" placeholder="%"></label></div>
            <label>Paid with<select class="pw-rest">${accountOptions(opts, st.rest, { types: ['debit', 'credit'] })}</select></label>`
          : st.mode === 'redeem' ? `
            <label>Cashback used${main.cashback ? ` <span class="hint">(balance ${money(main.cashback.balance)})</span>` : ''}
              <input class="pw-amt" type="number" inputmode="decimal" step="any" min="0" value="${esc(st.amount)}" placeholder="$"></label>
            <label>The rest paid with <span class="hint">(leave empty if the cashback covers it all)</span>
              <select class="pw-rest">${accountOptions(opts, st.rest, { types: ['debit', 'credit'] })}</select></label>`
          : '<div class="hint">Earning cashback on this purchase, or using its balance to pay?</div>'}
        </div>` : ''}`;
      el.querySelector('.pw-main').onchange = e => { st.main = Number(e.target.value) || null; st.mode = null; draw(); };
      el.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => { st.mode = b.dataset.mode; draw(); });
      const amt = el.querySelector('.pw-amt'), pct = el.querySelector('.pw-pct'), rest = el.querySelector('.pw-rest');
      if (amt) amt.oninput = () => { st.amount = amt.value; if (pct && amt.value) { pct.value = ''; st.percent = ''; } };
      if (pct) { if (pct.value && !st.percent && !st.amount) st.percent = pct.value;
        pct.oninput = () => { st.percent = pct.value; if (pct.value && amt) { amt.value = ''; st.amount = ''; } }; }
      if (rest) rest.onchange = () => { st.rest = Number(rest.value) || null; };
    }
    // Badges depend on the purchase amount: refresh them as it changes.
    let t = null;
    if (amountInput) amountInput.addEventListener('input', () => {
      clearTimeout(t);
      t = setTimeout(async () => { try { opts = await accountsFor(amountInput.value); draw(); } catch { /* keep the old badges */ } }, 450);
    });
    draw();
    return {
      value() {
        const main = byId(st.main);
        if (!main || main.type !== 'cashback') return { account_id: st.main || null, cashback: null };
        if (!st.mode) throw new Error('Choose "Earn cashback" or "Redeem cashback".');
        const total = amountInput ? Number(amountInput.value) || 0 : 0;
        if (st.mode === 'earn') {
          const c = { type: 'earn', account_id: main.id };
          if (st.percent) c.percent = Number(st.percent); else c.amount = Number(st.amount);
          return { account_id: st.rest || null, cashback: c };
        }
        const r = Number(st.amount) || 0;
        // Whole purchase from the monedero: it is the payer; no separate redemption.
        if (!st.rest && (!r || Math.abs(r - total) < 0.005)) return { account_id: main.id, cashback: null };
        if (!st.rest && r < total) throw new Error('Choose which account paid the rest.');
        return { account_id: st.rest || null, cashback: { type: 'redeem', account_id: main.id, amount: r } };
      }
    };
  }

  return { isOwner, qLoc, modal, periodBar, bindPeriodBar, fetchDashboard, periodQuery, trendChart, moveDayDialog,
    accountsFor, accountOptions, payWidget };
})();
