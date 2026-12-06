// Account types beyond debit: credit cards and cashback balances.
//
// Nothing here writes to a cost table. Charges on a card are the costs already
// tagged to it (variable, one-off, recurring spread, compras); payments to a
// card are transfers into it. Cashback lives in its own accounts and only
// moves balances (see calc.accountMovement). All money comes from calc.
const { db } = require('../db');
const calc = require('../calc');
const { addDays, todayStr } = require('../lib/dates');

// payable = "por pagar": money owed (salaries, a supplier paid later). Costs
// tagged to it raise what is owed; paying it is a transfer in from a bank.
const TYPES = ['debit', 'credit', 'cashback', 'payable'];
const typeOf = a => (a && TYPES.includes(a.type) ? a.type : 'debit');
const round2 = n => Math.round(n * 100) / 100;

// ---------------------------------------------------------------- dates ----
const pad = n => String(n).padStart(2, '0');
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();      // m is 1–12
// The day-of-month `day` in year y, month m — clamped (31 → 28/29/30).
const dayIn = (y, m, day) => `${y}-${pad(m)}-${pad(Math.min(day, lastDay(y, m)))}`;
function shiftMonth(y, m, k) { const t = y * 12 + (m - 1) + k; return [Math.floor(t / 12), (t % 12) + 1]; }

// The cut that closes the cycle `date` belongs to: on or before this month's
// cut day → this month's cut; after it → next month's. A purchase ON the cut
// date is in the closing cycle; the day after starts the next one.
function cycleFor(date, cutDay) {
  const [y, m] = date.split('-').map(Number);
  const thisCut = dayIn(y, m, cutDay);
  const cut = date <= thisCut ? thisCut : dayIn(...shiftMonth(y, m, 1), cutDay);
  const [cy, cm] = cut.split('-').map(Number);
  const prevCut = dayIn(...shiftMonth(cy, cm, -1), cutDay);
  return { start: addDays(prevCut, 1), cut };
}
// First date with day-of-month `dueDay` strictly after `after`.
function dueAfter(after, dueDay) {
  const [y, m] = after.split('-').map(Number);
  const same = dayIn(y, m, dueDay);
  return same > after ? same : dayIn(...shiftMonth(y, m, 1), dueDay);
}

// -------------------------------------------------------------- groups -----
// A shared card or monedero is one row per sucursal with the same card_group.
const groupRows = a => a.card_group
  ? db.prepare('SELECT * FROM accounts WHERE card_group = ? AND active = 1').all(a.card_group)
  : [a];

// Balance per row as of `date`, from calc (opening + everything tagged).
function balanceOf(rows, date = todayStr()) {
  let total = 0;
  const byLoc = {};
  for (const r of rows) (byLoc[r.location_id] = byLoc[r.location_id] || []).push(r.id);
  for (const [loc, ids] of Object.entries(byLoc)) {
    const v = calc.accountsView(Number(loc), date, date);
    for (const a of v.accounts) if (ids.includes(a.id)) total += a.balance;
  }
  return total;
}
// Charges (money out) on these rows over [start, end].
function chargesOf(rows, start, end) {
  if (end < start) return 0;
  let total = 0;
  const byLoc = {};
  for (const r of rows) (byLoc[r.location_id] = byLoc[r.location_id] || []).push(r.id);
  for (const [loc, ids] of Object.entries(byLoc)) {
    const m = calc.accountMovement(Number(loc), start, end);
    for (const id of ids) {
      for (const k of ['varOut', 'oneOut', 'recOut', 'trOut', 'cbOut', 'labOut']) total += m[k][id] || 0;
    }
  }
  return total;
}

// -------------------------------------------------------------- credit -----
// Outstanding = what is owed now (a card's balance runs negative as you spend;
// payments are transfers in). Remaining credit = limit − outstanding, which is
// what the bank uses; cycle usage is shown next to it.
function creditStatus(a, today = todayStr()) {
  const rows = groupRows(a);
  const limit = Number(a.credit_limit) || 0;
  const outstanding = round2(Math.max(0, -balanceOf(rows, today)));
  const out = { limit, outstanding, remaining: limit ? round2(limit - outstanding) : null,
    utilization: limit ? outstanding / limit : null, shared: rows.length > 1,
    sucursales: rows.map(r => r.location_id) };
  if (a.cut_day) {
    const cyc = cycleFor(today, a.cut_day);
    out.cycleStart = cyc.start;
    out.nextCut = cyc.cut;
    out.cycleUsage = round2(chargesOf(rows, cyc.start, today));
    if (a.due_day) {
      // The payment that is pending: for the last closed cut, unless its due
      // date already passed — then the one for the coming cut.
      const lastCut = addDays(cyc.start, -1);
      const due = dueAfter(lastCut, a.due_day);
      out.nextDue = due >= today ? due : dueAfter(cyc.cut, a.due_day);
      out.dueForCut = due >= today ? lastCut : cyc.cut;
    }
  }
  return out;
}

// ------------------------------------------------------------- payable -----
function payableStatus(a, today = todayStr()) {
  const rows = groupRows(a);
  return { owed: round2(Math.max(0, -balanceOf(rows, today))), shared: rows.length > 1, sucursales: rows.map(r => r.location_id) };
}

// ------------------------------------------------------------ cashback -----
function cashbackStatus(a, today = todayStr()) {
  const rows = groupRows(a);
  return { balance: round2(balanceOf(rows, today)), rate: a.cashback_rate || null,
    shared: rows.length > 1, sucursales: rows.map(r => r.location_id) };
}

const norm = t => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// ------------------------------------------------------- recommendation -----
// First pass, on purpose simple:
//   credit — most headroom (limit − outstanding − this purchase) gets ⭐;
//            ≥ 80% used → ⚠️ cerca del límite; this purchase over → ⛔.
//   cashback — store matches the purchase → ⭐ gana X% aquí; else "gana X%";
//              balance ≥ $100 → "saldo para usar".
// `revealAmounts` = false for gerentes: badges only, no limits or balances.
function options(locationId, { amount = 0, store = '', revealAmounts = true } = {}) {
  const accs = db.prepare(
    'SELECT * FROM accounts WHERE location_id = ? AND active = 1 ORDER BY position, id').all(locationId);
  const amt = Number(amount) || 0;
  const list = accs.map(a => ({ a, type: typeOf(a) }));
  const out = list.map(({ a, type }) => {
    const o = { id: a.id, name: a.name, type, issuer: a.issuer || null, badges: [] };
    if (type === 'credit') {
      const st = creditStatus(a);
      o.credit = st;
      if (st.limit) {
        o.headroom = st.limit - st.outstanding - amt;
        if (st.outstanding + amt > st.limit) o.badges.push({ kind: 'over', text: '⛔ sobre el límite' });
        else if (st.utilization >= 0.8) o.badges.push({ kind: 'warn', text: '⚠️ cerca del límite' });
      }
    } else if (type === 'payable') {
      o.payable = payableStatus(a);
    } else if (type === 'cashback') {
      const st = cashbackStatus(a);
      o.cashback = st;
      o.rate = st.rate;                       // a store's rate isn't private; its balance is
      const here = store && a.issuer && (norm(store).includes(norm(a.issuer)) || norm(a.issuer).includes(norm(store)));
      if (st.rate) o.badges.push({ kind: here ? 'best' : 'info', text: `${here ? '⭐ ' : ''}gana ${st.rate}%${here ? ' aquí' : ''}` });
      if (st.balance >= 100) o.badges.push({ kind: 'info', text: revealAmounts ? `saldo $${Math.floor(st.balance)}` : 'tiene saldo' });
    }
    return o;
  });
  const credits = out.filter(o => o.type === 'credit' && o.headroom !== undefined && o.headroom >= 0);
  // A star only means something when there is a choice between cards.
  if (credits.length > 1) {
    const best = credits.reduce((b, o) => (o.headroom > b.headroom ? o : b));
    best.badges.unshift({ kind: 'best', text: '⭐ más crédito libre' });
    best.recommended = true;
  }
  if (!revealAmounts) for (const o of out) { delete o.credit; delete o.cashback; delete o.headroom; delete o.payable; }
  const label = { debit: 'Efectivo y bancos', credit: 'Tarjetas de crédito', cashback: 'Monederos (cashback)', payable: 'Por pagar' };
  const order = ['debit', 'credit', 'payable', 'cashback'];
  return { accounts: out, groups: order.map(t => ({ type: t, label: label[t], accounts: out.filter(o => o.type === t) })).filter(g => g.accounts.length) };
}

// --------------------------------------------------- cashback on entries ----
const fail = (msg, status = 400) => Object.assign(new Error(msg), { status, expose: true });

/* spec: { type: 'earn'|'redeem', account_id, amount?, percent? } or null.
   total: the purchase amount. payerId: the account that pays the rest.
   Validates everything and returns the row to store (or null), without writing. */
function checkCashback(locationId, spec, total, payerId) {
  if (!spec) return null;
  const type = spec.type === 'redeem' ? 'redeem' : spec.type === 'earn' ? 'earn' : null;
  if (!type) throw fail('Elige ganar o usar cashback.');
  const acc = db.prepare('SELECT * FROM accounts WHERE id = ? AND location_id = ? AND active = 1').get(Number(spec.account_id), locationId);
  if (!acc || typeOf(acc) !== 'cashback') throw fail('Elige un monedero de cashback válido.');
  let amount = Number(spec.amount) || 0, rate = null;
  if (type === 'earn' && spec.percent !== undefined && spec.percent !== null && spec.percent !== '') {
    rate = Number(spec.percent);
    if (!(rate > 0) || rate > 100) throw fail('El porcentaje de cashback debe estar entre 0 y 100.');
    amount = total * rate / 100;
  }
  amount = round2(amount);
  if (!(amount > 0)) throw fail('Falta el monto de cashback.');
  if (type === 'redeem') {
    if (amount > total + 0.005) throw fail('No puedes usar más cashback que el total de la compra.');
    if (payerId && Number(payerId) === acc.id) throw fail('El resto se paga con otra cuenta, no con el mismo monedero.');
  }
  return { location_id: locationId, account_id: acc.id, type, amount, rate };
}

/* Called inside the write's transaction, AFTER the purchase and its cashback
   are written: if any monedero touched is now below zero, the whole write is
   refused (the caller rolls back). One rule for new purchases and edits —
   an edit's old amount is already gone, its new one already counted. Never
   clamps. Covers both a redemption and paying a purchase straight from a
   monedero. */
function assertNoOverdraw(accountIds) {
  for (const id of new Set(accountIds.filter(Boolean).map(Number))) {
    const acc = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
    if (!acc || typeOf(acc) !== 'cashback') continue;
    const bal = cashbackStatus(acc).balance;
    if (bal < -0.005) throw fail(`El monedero "${acc.name}" no tiene saldo suficiente (faltan $${(-bal).toFixed(2)}).`);
  }
}

// A purchase can carry up to two cashback lines: one earned and one used
// (same monedero or different ones), e.g. pay part with the HEB balance and
// earn new HEB cashback on the same ticket.
const existingAll = (entryType, entryId) =>
  db.prepare('SELECT * FROM cashback_transactions WHERE entry_type = ? AND entry_id = ? ORDER BY id').all(entryType, entryId);
const existingFor = (entryType, entryId) => existingAll(entryType, entryId)[0] || null;
const publicRows = rows => rows.map(r => ({ id: r.id, type: r.type, account_id: r.account_id, amount: r.amount, rate: r.rate, note: r.note || null }));
// The stored lines as specs again (a % stays a % so it follows a new total).
const specsFrom = rows => rows.map(r => ({ type: r.type, account_id: r.account_id,
  ...(r.rate ? { percent: r.rate } : { amount: r.amount }) }));
function normalizeSpecs(spec) {
  if (spec === null || spec === undefined || spec === false) return [];
  const list = (Array.isArray(spec) ? spec : [spec]).filter(Boolean);
  if (list.filter(x => x.type === 'earn').length > 1 || list.filter(x => x.type === 'redeem').length > 1)
    throw fail('Una compra lleva como máximo un cashback ganado y uno usado.');
  return list;
}
function saveFor(entryType, entryId, date, rows) {
  db.prepare('DELETE FROM cashback_transactions WHERE entry_type = ? AND entry_id = ?').run(entryType, entryId);
  for (const row of (Array.isArray(rows) ? rows : rows ? [rows] : [])) {
    db.prepare(`INSERT INTO cashback_transactions (location_id, account_id, type, amount, rate, entry_type, entry_id, date, note)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(row.location_id, row.account_id, row.type, row.amount, row.rate, entryType, entryId, date, row.note || null);
  }
}
const removeFor = (entryType, entryId) =>
  db.prepare('DELETE FROM cashback_transactions WHERE entry_type = ? AND entry_id = ?').run(entryType, entryId);

/* The one entry point for a purchase's cashback, inside the caller's
   transaction, AFTER the purchase itself is written.
   spec: undefined = keep what it had (a % recomputed on the new total);
         null / [] = none; an object or an array of up to one earn + one redeem.
   Refused (caller rolls back) if any monedero touched — new or old — would
   end below zero. */
function applyToEntry(entryType, entryId, { locationId, date, total, payerId, spec }) {
  const olds = existingAll(entryType, entryId);
  const specs = spec === undefined ? specsFrom(olds) : normalizeSpecs(spec);
  const notes = Object.fromEntries(olds.map(o => [o.type, o.note]));
  const rows = specs.map(sp => ({ ...checkCashback(locationId, sp, total, payerId), note: sp.note ?? notes[sp.type] ?? null }));
  saveFor(entryType, entryId, date, rows);
  assertNoOverdraw([payerId, ...rows.map(r => r.account_id), ...olds.map(o => o.account_id)]);
  return rows;
}
function removeFromEntry(entryType, entryId) {
  const olds = existingAll(entryType, entryId);
  removeFor(entryType, entryId);
  assertNoOverdraw(olds.map(o => o.account_id));
}

// ------------------------------------------------------------ accounts -----
// Fields an owner can set on an account, normalised. Undefined = unchanged.
function accountFields(b, cur = {}) {
  const has = k => b[k] !== undefined;
  const type = has('type') ? (TYPES.includes(b.type) ? b.type : 'debit') : typeOf(cur);
  const intDay = v => { const n = Math.round(Number(v)); return n >= 1 && n <= 31 ? n : null; };
  const pos = v => { const n = Number(v); return n > 0 ? n : null; };
  const f = {
    type: type === 'debit' ? null : type,
    issuer: has('issuer') ? (String(b.issuer || '').trim() || null) : cur.issuer ?? null,
    credit_limit: has('credit_limit') ? pos(b.credit_limit) : cur.credit_limit ?? null,
    cut_day: has('cut_day') ? intDay(b.cut_day) : cur.cut_day ?? null,
    due_day: has('due_day') ? intDay(b.due_day) : cur.due_day ?? null,
    cashback_rate: has('cashback_rate') ? pos(b.cashback_rate) : cur.cashback_rate ?? null
  };
  if (type !== 'credit') { f.credit_limit = null; f.cut_day = null; f.due_day = null; }
  if (type !== 'cashback') f.cashback_rate = null;
  if (type === 'credit' && (!f.credit_limit || !f.cut_day || !f.due_day))
    throw fail('Una tarjeta de crédito necesita límite, día de corte y día de pago.');
  return f;
}

module.exports = { TYPES, typeOf, cycleFor, dueAfter, creditStatus, cashbackStatus, payableStatus, options,
  checkCashback, assertNoOverdraw, saveFor, removeFor, existingFor, existingAll, publicRows, specsFrom, applyToEntry, removeFromEntry, accountFields, groupRows, fail };
