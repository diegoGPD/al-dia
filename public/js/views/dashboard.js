/* Al Día — dashboard */
'use strict';
(() => {
  const { api, state, registerRoute, nav, render, loadMe,
          money, money2, pct, esc, fmtDate, fmtRange, today, addDays, addMonths, toast } = App;
  const { isOwner, qLoc, modal, periodBar, bindPeriodBar, fetchDashboard, moveDayDialog, trendChart } = App.ui;

  // ======================================================================
  // Dashboard
  // ======================================================================
  // The chart follows the period chosen on the page: a day is three bars
  // (in, out, kept); a week, month or custom period is one point per day.
  const chartTitle = d => state.granularity === 'day' ? 'This day'
    : state.granularity === 'week' ? 'This week, day by day'
    : state.granularity === 'month' ? 'This month, day by day'
    : 'This period, day by day';

  // Bars and the day-by-day line both carry their numbers in data-tip, read
  // by bindChartTips() for the hover / tap tooltip.
  const tipFor = (title, lines) => esc(JSON.stringify({ title, lines }));

  function barChart(bars, title) {
    const W = 640, H = 200, PAD = { l: 8, r: 8, t: 24, b: 26 };
    const vals = bars.map(b => b.value);
    const max = Math.max(...vals, 0), min = Math.min(...vals, 0);
    const span = (max - min) || 1;
    const y = v => PAD.t + (max - v) / span * (H - PAD.t - PAD.b);
    const slot = (W - PAD.l - PAD.r) / bars.length, bw = Math.min(120, slot * 0.55);
    const tip = tipFor(title, bars.map(b => [b.label, b.value, b.cls]));
    return `<div class="pc-wrap" data-tip="${tip}">
      <svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="${esc(bars.map(b => b.label + ' ' + money(b.value)).join(', '))}">
      <line x1="${PAD.l}" y1="${y(0)}" x2="${W - PAD.r}" y2="${y(0)}" class="ch-axis"/>
      ${bars.map((b, i) => {
        const cx = PAD.l + slot * i + slot / 2, top = Math.min(y(b.value), y(0)), h = Math.max(2, Math.abs(y(b.value) - y(0)));
        return `<rect x="${cx - bw / 2}" y="${top}" width="${bw}" height="${h}" rx="8" class="pc-bar ${b.cls}"/>
          <text x="${cx}" y="${b.value >= 0 ? top - 7 : top + h + 15}" text-anchor="middle" class="ch-label ch-val">${money(b.value)}</text>
          <text x="${cx}" y="${H - 6}" text-anchor="middle" class="ch-label">${esc(b.label)}</text>
          <rect x="${PAD.l + slot * i}" y="0" width="${slot}" height="${H}" class="pc-hit" data-i="${i}"/>`;
      }).join('')}
      </svg><div class="pc-tip" hidden></div></div>`;
  }

  function lineChart(rows) {
    const W = 640, H = 200, PAD = { l: 8, r: 8, t: 12, b: 22 };
    const max = Math.max(...rows.map(r => Math.max(r.revenue, r.costs)), 1);
    const x = i => PAD.l + i * (W - PAD.l - PAD.r) / (rows.length - 1);
    const y = v => PAD.t + (1 - v / max) * (H - PAD.t - PAD.b);
    const line = key => rows.map((r, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(r[key]).toFixed(1)}`).join('');
    const area = `M${x(0)},${y(rows[0].revenue)} ${rows.map((r, i) => `L${x(i)},${y(r.revenue)}`).join(' ')} L${x(rows.length - 1)},${H - PAD.b} L${x(0)},${H - PAD.b} Z`;
    const idx = rows.length <= 3 ? rows.map((_, i) => i) : [0, Math.floor((rows.length - 1) / 2), rows.length - 1];
    const labels = idx.map(i =>
      `<text x="${x(i)}" y="${H - 6}" class="ch-label" text-anchor="${i === 0 ? 'start' : i === rows.length - 1 ? 'end' : 'middle'}">${fmtDate(rows[i].date, { month: 'short', day: 'numeric' })}</text>`).join('');
    const step = (W - PAD.l - PAD.r) / (rows.length - 1);
    const tip = tipFor(null, rows.map(r => [fmtDate(r.date, { weekday: 'short', month: 'short', day: 'numeric' }), r.revenue, r.costs]));
    return `<div class="pc-wrap" data-tip="${tip}" data-x="${esc(JSON.stringify(rows.map((_, i) => x(i) / W)))}">
      <svg viewBox="0 0 ${W} ${H}" class="chart" preserveAspectRatio="none" role="img" aria-label="Money in and out, day by day">
      <line x1="${PAD.l}" y1="${H - PAD.b}" x2="${W - PAD.r}" y2="${H - PAD.b}" class="ch-axis"/>
      <path d="${area}" class="ch-area"/>
      <path d="${line('revenue')}" class="ch-line rev"/>
      <path d="${line('costs')}" class="ch-line cost"/>
      <line class="pc-guide" x1="0" x2="0" y1="${PAD.t}" y2="${H - PAD.b}" style="display:none"/>
      ${labels}
      ${rows.map((r, i) => `<rect x="${Math.max(0, x(i) - step / 2)}" y="0" width="${step}" height="${H}" class="pc-hit" data-i="${i}"/>`).join('')}
      </svg><div class="pc-tip" hidden></div></div>`;
  }

  function periodChart(d) {
    if (state.granularity === 'day') {
      const c = d.current;
      return barChart([
        { label: 'Money in', value: c.revenue, cls: 'rev' },
        { label: 'Money out', value: c.costs.total, cls: 'cost' },
        { label: 'Kept', value: c.profit, cls: c.profit >= 0 ? 'net' : 'cost' }],
        fmtDate(state.anchor, { weekday: 'long', month: 'short', day: 'numeric' }));
    }
    const rows = d.periodTrend || [];
    if (!rows.length) return '<div class="hint" style="padding:24px 0;text-align:center">Nothing yet — this period hasn\'t started.</div>';
    if (rows.length === 1) return barChart([
      { label: 'Money in', value: rows[0].revenue, cls: 'rev' },
      { label: 'Money out', value: rows[0].costs, cls: 'cost' },
      { label: 'Kept', value: rows[0].revenue - rows[0].costs, cls: rows[0].revenue >= rows[0].costs ? 'net' : 'cost' }],
      fmtDate(rows[0].date, { weekday: 'long', month: 'short', day: 'numeric' }));
    return lineChart(rows);
  }

  // Hover (or tap, on a phone) a day or a bar → its numbers in a tooltip.
  function bindChartTips(app) {
    app.querySelectorAll('.pc-wrap').forEach(wrap => {
      const data = JSON.parse(wrap.dataset.tip), tipEl = wrap.querySelector('.pc-tip');
      const xs = wrap.dataset.x ? JSON.parse(wrap.dataset.x) : null;
      const guide = wrap.querySelector('.pc-guide');
      const show = (i, ev) => {
        let html;
        if (xs) {                                    // day-by-day line: one day
          const [label, inn, out] = data.lines[i], kept = inn - out;
          html = `<b>${esc(label)}</b>
            <div><i class="dot rev"></i>Money in <span>${money(inn)}</span></div>
            <div><i class="dot cost"></i>Money out <span>${money(out)}</span></div>
            <div><i class="dot net"></i>Kept <span class="${kept < 0 ? 'neg' : ''}">${money(kept)}</span></div>`;
          const svg = wrap.querySelector('svg'), vx = xs[i] * 640;
          guide.setAttribute('x1', vx); guide.setAttribute('x2', vx); guide.style.display = '';
        } else {                                     // a day's bars: all three
          html = `<b>${esc(data.title || '')}</b>` + data.lines.map(([label, v, cls]) =>
            `<div><i class="dot ${cls}"></i>${esc(label)} <span class="${v < 0 ? 'neg' : ''}">${money(v)}</span></div>`).join('');
        }
        tipEl.innerHTML = html; tipEl.hidden = false;
        const box = wrap.getBoundingClientRect();
        const px = xs ? xs[i] * box.width : (ev.clientX - box.left);
        // Beside the point, never on top of it: right of it, or left near the edge.
        const w = tipEl.offsetWidth, gap = 14;
        tipEl.style.left = (px + gap + w <= box.width ? px + gap : Math.max(0, px - gap - w)) + 'px';
        tipEl.style.top = '4px';
      };
      const hide = () => { tipEl.hidden = true; if (guide) guide.style.display = 'none'; };
      wrap.querySelectorAll('.pc-hit').forEach(h => {
        h.addEventListener('mouseenter', ev => show(Number(h.dataset.i), ev));
        h.addEventListener('click', ev => show(Number(h.dataset.i), ev));
      });
      wrap.addEventListener('mouseleave', hide);
    });
  }

  registerRoute('dashboard', async () => {
    const d = await fetchDashboard();
    const c = d.current, p = d.previous, be = d.breakEven;
    const hasData = c.revenue > 0 || c.costs.total > 0;

    // status banner
    let banner;
    if (!hasData) {
      banner = `<div class="status-banner neutral"><div class="status-title">No data yet for this period</div>
        <div class="status-sub">Log your sales and costs to see how you're doing.</div></div>`;
    } else if (be.status === 'ratio_implausible') {
      banner = `<div class="status-banner warn"><div class="status-title">Break-even can't be calculated yet</div>
        <div class="status-sub">${esc(be.reason || '')} — ${c.profit >= 0
          ? `you're currently keeping ${money(c.profit)} this period.`
          : `you're currently down ${money(-c.profit)} this period.`}
          Log this period's food and supply costs (or categorize your one-off costs) and it'll compute properly.</div></div>`;
    } else if (be.status === 'above') {
      banner = `<div class="status-banner good"><div class="status-title">✓ Profitable</div>
        <div class="status-sub">You're ${money(be.gap)} above your break-even point.</div></div>`;
    } else if (be.status === 'at') {
      banner = `<div class="status-banner warn"><div class="status-title">≈ At break-even</div>
        <div class="status-sub">You're covering your costs, but not keeping much yet.</div></div>`;
    } else {
      banner = `<div class="status-banner bad"><div class="status-title">Below break-even</div>
        <div class="status-sub">You need ${money(Math.abs(be.gap || 0))} more in sales to cover your costs.</div></div>`;
    }

    // goodWhenDown: for costs, a drop is good news
    const delta = (cur, prev, goodWhenDown) => {
      if (!prev) return '';
      const diff = cur - prev;
      const good = goodWhenDown ? diff <= 0 : diff >= 0;
      return `<span class="delta ${good ? 'up' : 'down'}">${diff >= 0 ? '+' : ''}${money(diff)} vs previous</span>`;
    };

    const beCard = be.salesNeeded !== null && be.salesNeeded > 0 ? `
      <div class="card">
        <div class="card-title">Break-even point</div>
        <div class="be-row"><span>Sales needed to cover all costs</span><strong>${money(be.salesNeeded)}</strong></div>
        <div class="hint" style="margin:-2px 0 6px">Covers ${money(be.spentExCommissions)} spent:
          recurring ${money(c.costs.recurring)} + team ${money(c.costs.labor)} + day-to-day ${money(c.costs.variable)}${
          c.costs.oneoff > 0 ? ` + one-offs ${money(c.costs.oneoff)}` : ''}</div>
        <div class="be-row"><span>Your sales so far</span><strong>${money(c.revenue)}</strong></div>
        <div class="be-row hint-row"><span class="hint">Same thing net of commissions</span>
          <span class="hint">${money(c.revenue - c.costs.commissions)} of ${money(be.salesNeeded * (1 - be.commRatio))} needed — same ${be.salesNeeded > 0 ? Math.round(c.revenue / be.salesNeeded * 100) : 0}% either way</span></div>
        <div class="progress"><div class="progress-fill ${c.revenue >= be.salesNeeded ? 'good' : ''}"
          style="width:${Math.min(100, be.salesNeeded > 0 ? c.revenue / be.salesNeeded * 100 : 0)}%"></div></div>
        ${c.revenueByCategory.length ? `
        <details><summary class="hint">What each $100 sold really reaches you, by channel</summary>
          ${c.revenueByCategory.filter(r => r.amount > 0).map(r => {
            const commRate = r.amount > 0 ? r.commission / r.amount : 0;
            const kept = 100 * (1 - commRate);
            return `<div class="bd-row"><div class="bd-name">${esc(r.name)}</div>
              <div class="bd-amt ${kept <= 0 ? 'neg' : ''}">${money(kept)}</div>
              <div class="bd-inv hint">− ${pct(commRate)} comm.</div></div>`;
          }).join('')}
          <div class="hint">What lands in your hands per $100 sold, after that channel's commission. Food, team and
            rent then come out of the pooled total — not charged per order here.</div>
        </details>` : ''}
        <div class="hint">Both figures are <strong>gross sales</strong> (what your POS reports). The target covers the
          <strong>${money(be.spentExCommissions)}</strong> you actually spent this period — rent, team, food and
          everything else exactly as logged, nothing estimated — grossed up for the ${pct(be.commRatio)} of each sale
          the channels keep${be.commSource === 'actual' ? '' : ' (estimated, since there are no sales here to measure)'}.
          Food is never projected as a rate: if you bought in bulk, that money counts once, here.</div>
      </div>` : '';

    const bmCard = d.benchmarks.length ? `
      <div class="card">
        <div class="card-title">How you compare to typical restaurants</div>
        ${d.benchmarks.map(b => {
          const flagText = { high: 'Above typical', low: 'Below typical', great: 'Above typical', low_note: 'Below typical', ok: 'In range' }[b.flag];
          const flagCls = { high: 'bad', low: 'bad', great: 'good', low_note: 'warn', ok: 'good' }[b.flag];
          return `<div class="bm-row">
            <div class="bm-name">${b.label}<span class="hint"> · typical ${(b.low * 100).toFixed(0)}–${(b.high * 100).toFixed(0)}%</span>
              ${b.parts ? `<div class="bm-parts">${b.parts.map(p =>
                `<span>${p.label} <strong>${pct(p.value)}</strong> <span class="hint">(${money(p.amount)})</span></span>`).join('')}</div>` : ''}</div>
            <div class="bm-val"><strong>${pct(b.value)}</strong> <span class="pill ${flagCls}">${flagText}</span></div>
          </div>`;
        }).join('')}
        <div class="hint">General industry benchmarks, not your targets. Set category tags in Settings so these stay accurate.</div>
      </div>` : '';

    return `
      <div style="display:flex;justify-content:flex-end;margin-bottom:6px">
        <button class="btn tiny" id="refreshToday">↻ Actualizar a hoy</button></div>
      ${periodBar(d)}
      ${c.laborDoubleCount ? `
        <div class="status-banner bad">
          <div class="status-title">⚠ Payroll looks counted twice</div>
          <div class="status-sub">This period charges <strong>${money(c.laborRecurring)}</strong> of payroll as a
            recurring cost <em>and</em> <strong>${money(c.costs.labor)}</strong> from the team schedule — about
            ${money(Math.min(c.laborRecurring, c.costs.labor))} too much, which drags profit and break-even with it.
            Keep one: delete the payroll item in Log → Recurring costs (the schedule then drives labor), or clear the
            schedule if you prefer the fixed figure.</div>
        </div>` : ''}
      ${d.elapsed && d.elapsed.partial ? `
        <div class="hint" style="margin:-6px 0 12px">📅 ${d.elapsed.days} of ${d.elapsed.totalDays} days elapsed —
          costs bought for the whole ${state.granularity === 'month' ? 'month' : 'period'} (a bulk food order, say)
          already count, while the sales they'll produce haven't happened yet.</div>` : ''}
      ${d.consistency && d.consistency.ok === false ? `
        <div class="status-banner bad">
          <div class="status-title">⚠ Numbers don't add up</div>
          <div class="status-sub">This period's total doesn't match the sum of its days
            (off by ${money(Math.abs(d.consistency.diffs.profit))} in profit). The numbers below may be wrong —
            this has been logged. Please report it.</div>
        </div>` : ''}
      ${banner}
      <div class="stat-grid">
        <div class="stat-card"><div class="stat-label">Money in</div>
          <div class="stat-value">${money(c.revenue)}</div>${delta(c.revenue, p.revenue)}</div>
        <div class="stat-card tappable" id="moneyOutCard"><div class="stat-label">Money out ▾</div>
          <div class="stat-value">${money(c.costs.total)}</div>${delta(c.costs.total, p.costs.total, true)}</div>
        <div class="stat-card wide" id="moneyOutDetail" style="display:none">
          <div class="stat-label">Where the money went</div>
          ${(() => {
            const parts = [
              ['Recurring (rent, subscriptions…)', c.costs.recurring, 'rec'],
              ['Team (scheduled labor)', c.costs.labor, 'labor'],
              ['Day-to-day (food, supplies…)', c.costs.variable, 'var'],
              ['Channel commissions', c.costs.commissions, 'comm'],
              ['One-offs', c.costs.oneoff, 'one']
            ].filter(x => x[1] > 0.005);
            return parts.map(([label, amount, cls]) => `
              <div class="type-row"><span>${label}</span><strong>${money(amount)}
                <span class="hint">${c.costs.total > 0 ? Math.round(amount / c.costs.total * 100) : 0}%</span></strong></div>
              <div class="progress slim"><div class="progress-fill ${cls}"
                style="width:${c.costs.total > 0 ? amount / c.costs.total * 100 : 0}%"></div></div>`).join('')
              || '<div class="hint">No costs in this period.</div>';
          })()}
          <a class="hint" href="#/breakdown">Full breakdown by category →</a>
        </div>
        <div class="stat-card"><div class="stat-label">Commissions</div>
          <div class="stat-value">${money(c.costs.commissions)}</div>
          <div class="stat-sub">${c.revenue > 0 ? pct(c.costs.commissions / c.revenue) + ' of sales' : ''}</div>
          ${delta(c.costs.commissions, p.costs.commissions, true)}</div>
        <div class="stat-card"><div class="stat-label">Kept after commissions</div>
          <div class="stat-value">${money(c.revenue - c.costs.commissions)}</div>
          ${delta(c.revenue - c.costs.commissions, p.revenue - p.costs.commissions)}</div>
        <div class="stat-card wide ${c.profit >= 0 ? 'profit' : 'loss'}">
          <div class="stat-label">What you kept</div>
          <div class="stat-value">${money(c.profit)}</div>
          <div class="stat-sub">${c.revenue > 0 ? `Net margin ${pct(c.netMargin)} · Gross margin ${pct(c.grossMargin)}` : ''} ${delta(c.profit, p.profit)}</div>
        </div>
      </div>
      ${beCard}
      <div class="card">
        <div class="card-title">${chartTitle(d)}</div>
        ${periodChart(d)}
        <div class="legend">
          <span><i class="dot rev"></i>Money in</span>
          <span><i class="dot cost"></i>Money out</span>
          ${state.granularity === 'day' ? '<span><i class="dot net"></i>Kept</span>' : ''}
        </div>
      </div>
      ${bmCard}
      <div class="quick-actions">
        <a class="btn primary" href="#/log-revenue">+ Log sales</a>
        <a class="btn" href="#/log-costs">+ Log costs</a>
      </div>
      ${state.me.demo ? `<button class="btn full" id="simOrder" style="margin-bottom:14px">🎬 Simulate an incoming PideDirecto order</button>` : ''}
      <a class="log-tile" href="#/insights"><span class="log-icon">🔮</span>
        <div><strong>Forecast & insights</strong>
        <div class="hint">Where you're headed, what's changing, and why</div></div></a>`;
  });
  registerRoute('dashboard_bind', (app) => {
    bindPeriodBar(app);
    bindChartTips(app);
    // Back to today (custom ranges go back to the day view) with fresh numbers.
    // For the owner it first pulls today's PideDirecto orders, in case a
    // webhook was missed; if that isn't set up it just reloads.
    const refresh = app.querySelector('#refreshToday');
    if (refresh) refresh.onclick = async () => {
      refresh.disabled = true; refresh.textContent = 'Actualizando…';
      if (state.granularity === 'custom') { state.granularity = 'day'; localStorage.setItem('aldia_gran', 'day'); }
      state.anchor = today();
      if (isOwner()) {
        try {
          const r = await api('/webhooks/pd-reconcile', { method: 'POST', body: { location_id: state.locationId, days: 1 } });
          toast(r && !r.skipped ? `Actualizado · ${r.orders || 0} órdenes del POS revisadas` : 'Actualizado');
        } catch { toast('Actualizado (no se pudo consultar el POS ahora)'); }
      } else toast('Actualizado');
      render();
    };
    // Days with no apertura / cierre logged (defined in views/gerentes.js).
    if (App.ui.checklistAlert) App.ui.checklistAlert(app);
    const card = app.querySelector('#moneyOutCard');
    const detail = app.querySelector('#moneyOutDetail');
    if (card && detail) card.onclick = () => {
      detail.style.display = detail.style.display === 'none' ? '' : 'none';
    };
    const sim = app.querySelector('#simOrder');
    if (sim) sim.onclick = async () => {
      sim.disabled = true;
      try {
        const r = await api('/demo/simulate-order', { method: 'POST', body: { location_id: state.locationId } });
        toast(`🛵 ${r.channel}${r.payment ? ' · ' + r.payment : ''} — ${money(r.amount)} logged, commission applied`);
        setTimeout(render, 900);
      } catch (err) { toast(err.message, true); sim.disabled = false; }
    };
  });

})();
