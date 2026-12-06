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
  function accountOptions(opts, selected, { types = ['debit', 'credit', 'payable', 'cashback'], blank = '—' } = {}) {
    const sel = Number(selected) || null;
    return (blank !== null ? `<option value="">${esc(blank)}</option>` : '') + opts.groups.filter(g => types.includes(g.type)).map(g =>
      `<optgroup label="${esc(g.label)}">${g.accounts.map(a =>
        `<option value="${a.id}" ${a.id === sel ? 'selected' : ''}>${esc(a.name)}${badgeText(a) ? ' — ' + esc(badgeText(a)) : ''}</option>`).join('')}</optgroup>`).join('');
  }

  /* Payment + cashback for a single purchase (one-off forms). Renders into
     `el`; `amountInput` is the form's amount field (badges follow it).
     A purchase can earn cashback AND use a monedero's balance at once, so the
     two are independent switches under "Paid from".
     initial: { account_id, cashback: [{ type, account_id, amount, rate }] }
     .value() → { account_id, cashback: [...] } ready for the API. */
  function payWidget(el, opts, { amountInput = null, initial = {} } = {}) {
    const mons = () => opts.accounts.filter(a => a.type === 'cashback');
    const list = Array.isArray(initial.cashback) ? initial.cashback : initial.cashback ? [initial.cashback] : [];
    const init = t => { const c = list.find(x => x.type === t); return c ? { on: true, account_id: c.account_id,
      amount: c.rate ? '' : String(c.amount), percent: c.rate ? String(c.rate) : '' } : { on: false, account_id: null, amount: '', percent: '' }; };
    const st = { payer: initial.account_id || null, earn: init('earn'), redeem: init('redeem') };
    const monOptions = sel => mons().map(m => `<option value="${m.id}" ${m.id === sel ? 'selected' : ''}>${esc(m.name)}${badgeText(m) ? ' — ' + esc(badgeText(m)) : ''}</option>`).join('');
    function draw() {
      const ms = mons();
      for (const k of ['earn', 'redeem']) if (st[k].on && !st[k].account_id && ms.length) st[k].account_id = ms[0].id;
      const rate = id => { const m = ms.find(x => x.id === Number(id)); return m ? (m.rate || (m.cashback && m.cashback.rate) || '') : ''; };
      el.innerHTML = `
        <label>Paid from <span class="hint">(optional)</span>
          <select class="pw-payer">${accountOptions(opts, st.payer)}</select></label>
        ${ms.length ? `<div class="pw-cb" style="margin:2px 0 10px">
          <label class="inv-toggle"><input type="checkbox" class="pw-on" data-k="earn" ${st.earn.on ? 'checked' : ''}>Earned cashback on this purchase</label>
          ${st.earn.on ? `<div class="card" style="margin:4px 0 8px;padding:10px">
            ${ms.length > 1 ? `<label>Into<select class="pw-acc" data-k="earn">${monOptions(st.earn.account_id)}</select></label>` : ''}
            <div class="row2">
              <label>Amount<input class="pw-amt" data-k="earn" type="number" inputmode="decimal" step="any" min="0" value="${esc(st.earn.amount)}" placeholder="$"></label>
              <label>…or % of the purchase<input class="pw-pct" type="number" inputmode="decimal" step="any" min="0" max="100" value="${esc(st.earn.percent || (st.earn.amount ? '' : rate(st.earn.account_id)))}" placeholder="%"></label></div></div>` : ''}
          <label class="inv-toggle"><input type="checkbox" class="pw-on" data-k="redeem" ${st.redeem.on ? 'checked' : ''}>Used cashback to pay part of it</label>
          ${st.redeem.on ? `<div class="card" style="margin:4px 0 8px;padding:10px">
            ${ms.length > 1 ? `<label>From<select class="pw-acc" data-k="redeem">${monOptions(st.redeem.account_id)}</select></label>` : ''}
            <label>Cashback used${(() => { const m = ms.find(x => x.id === st.redeem.account_id); return m && m.cashback ? ` <span class="hint">(balance ${money(m.cashback.balance)})</span>` : ''; })()}
              <input class="pw-amt" data-k="redeem" type="number" inputmode="decimal" step="any" min="0" value="${esc(st.redeem.amount)}" placeholder="$"></label>
            <div class="hint">"Paid from" is the account that paid the rest. Leave it empty if the cashback paid it all.</div></div>` : ''}
        </div>` : ''}`;
      el.querySelector('.pw-payer').onchange = e => { st.payer = Number(e.target.value) || null; };
      el.querySelectorAll('.pw-on').forEach(c => c.onchange = () => { st[c.dataset.k].on = c.checked; draw(); });
      el.querySelectorAll('.pw-acc').forEach(c => c.onchange = () => { st[c.dataset.k].account_id = Number(c.value); draw(); });
      el.querySelectorAll('.pw-amt').forEach(i => i.oninput = () => {
        st[i.dataset.k].amount = i.value;
        const pct = el.querySelector('.pw-pct');
        if (i.dataset.k === 'earn' && i.value && pct) { pct.value = ''; st.earn.percent = ''; }
      });
      const pct = el.querySelector('.pw-pct');
      if (pct) {
        if (pct.value && !st.earn.percent && !st.earn.amount) st.earn.percent = pct.value;
        pct.oninput = () => { st.earn.percent = pct.value; const a = el.querySelector('.pw-amt[data-k=earn]'); if (pct.value && a) { a.value = ''; st.earn.amount = ''; } };
      }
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
        const total = amountInput ? Number(amountInput.value) || 0 : 0;
        let account_id = st.payer || null;
        const cashback = [];
        if (st.earn.on) {
          const c = { type: 'earn', account_id: st.earn.account_id };
          if (st.earn.percent) c.percent = Number(st.earn.percent);
          else if (Number(st.earn.amount) > 0) c.amount = Number(st.earn.amount);
          else throw new Error('Write how much cashback was earned (amount or %).');
          cashback.push(c);
        }
        if (st.redeem.on) {
          const r = Number(st.redeem.amount) || 0;
          if (!(r > 0)) throw new Error('Write how much cashback was used.');
          if (!account_id && Math.abs(r - total) < 0.005) account_id = st.redeem.account_id;   // the monedero paid it all
          else if (!account_id) throw new Error('Choose in "Paid from" which account paid the rest.');
          else cashback.push({ type: 'redeem', account_id: st.redeem.account_id, amount: r });
        }
        return { account_id, cashback };
      }
    };
  }

  return { isOwner, qLoc, modal, periodBar, bindPeriodBar, fetchDashboard, periodQuery, trendChart, moveDayDialog,
    accountsFor, accountOptions, payWidget };
})();
