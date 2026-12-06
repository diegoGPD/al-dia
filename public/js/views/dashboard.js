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

  function barChart(bars) {
    const W = 640, H = 200, PAD = { l: 8, r: 8, t: 22, b: 26 };
    const vals = bars.map(b => b.value);
    const max = Math.max(...vals, 0), min = Math.min(...vals, 0);
    const span = (max - min) || 1;
    const y = v => PAD.t + (max - v) / span * (H - PAD.t - PAD.b);
    const slot = (W - PAD.l - PAD.r) / bars.length, bw = Math.min(110, slot * 0.55);
    return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="${esc(bars.map(b => b.label + ' ' + money(b.value)).join(', '))}">
      <line x1="${PAD.l}" y1="${y(0)}" x2="${W - PAD.r}" y2="${y(0)}" class="ch-axis"/>
      ${bars.map((b, i) => {
        const cx = PAD.l + slot * i + slot / 2, top = Math.min(y(b.value), y(0)), h = Math.max(1, Math.abs(y(b.value) - y(0)));
        return `<rect x="${cx - bw / 2}" y="${top}" width="${bw}" height="${h}" rx="6" class="ch-bar ${b.cls}"/>
          <text x="${cx}" y="${b.value >= 0 ? top - 6 : top + h + 14}" text-anchor="middle" class="ch-label ch-val">${money(b.value)}</text>
          <text x="${cx}" y="${H - 6}" text-anchor="middle" class="ch-label">${esc(b.label)}</text>`;
      }).join('')}
    </svg>`;
  }

  function periodChart(d) {
    if (state.granularity === 'day') {
      const c = d.current;
      return barChart([
        { label: 'Money in', value: c.revenue, cls: 'rev' },
        { label: 'Money out', value: c.costs.total, cls: 'cost' },
        { label: 'Kept', value: c.profit, cls: c.profit >= 0 ? 'net' : 'cost' }]);
    }
    const rows = d.periodTrend || [];
    if (!rows.length) return '<div class="hint" style="padding:24px 0;text-align:center">Nothing yet — this period hasn\'t started.</div>';
    if (rows.length === 1) return barChart([
      { label: 'Money in', value: rows[0].revenue, cls: 'rev' },
      { label: 'Money out', value: rows[0].costs, cls: 'cost' }]);
    return trendChart(rows);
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
