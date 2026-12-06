// Money accounts: the per-account view, transfers, and PIN-protected corrections.
const { db } = require('../db');
const { checkLocation, requireOwner } = require('../auth');
const { num } = require('../lib/parse');
const { badDate, todayStr, periodBounds, effectiveEnd } = require('../lib/dates');
const calc = require('../calc');
const cards = require('../money/cards');

const BALANCE_PIN = process.env.BALANCE_PIN || '2374';

module.exports = (r) => {
  r.get('/accounts-view', checkLocation, (req, res) => {
    const granularity = ['day', 'week', 'month', 'custom'].includes(req.query.granularity) ? req.query.granularity : 'day';
    const anchor = !badDate(req.query.date) ? req.query.date : todayStr();
    let bounds;
    if (granularity === 'custom') {
      let s = !badDate(req.query.start) ? req.query.start : todayStr();
      let e = !badDate(req.query.end) ? req.query.end : todayStr();
      if (e < s) [s, e] = [e, s];
      bounds = { start: s, end: e };
    } else {
      bounds = periodBounds(granularity, anchor);
    }
    const end = effectiveEnd(bounds);
    const view = calc.accountsView(req.locationId, bounds.start, end);
    view.granularity = granularity; view.anchor = anchor;
    view.labor_account_id = (db.prepare('SELECT labor_account_id FROM locations WHERE id = ?').get(req.locationId) || {}).labor_account_id || null;
    view.start = bounds.start; view.end = end; view.periodEnd = bounds.end;
    view.transfers = db.prepare(
      `SELECT t.*, fa.name from_name, ta.name to_name FROM transfers t
       JOIN accounts fa ON fa.id = t.from_account_id
       JOIN accounts ta ON ta.id = t.to_account_id
       WHERE t.location_id = ? AND t.date BETWEEN ? AND ? ORDER BY t.date DESC, t.id DESC`)
      .all(req.locationId, bounds.start, end);
    // Credit cards and cashback: always as of today (a card's cycle and a
    // monedero's balance don't depend on the period being viewed).
    view.cards = db.prepare('SELECT * FROM accounts WHERE location_id = ? AND active = 1 ORDER BY position, id')
      .all(req.locationId).filter(a => cards.typeOf(a) !== 'debit').map(a => ({
        id: a.id, name: a.name, type: cards.typeOf(a), issuer: a.issuer,
        cut_day: a.cut_day, due_day: a.due_day,
        ...(cards.typeOf(a) === 'credit' ? { credit: cards.creditStatus(a) }
          : cards.typeOf(a) === 'payable' ? { payable: cards.payableStatus(a) } : { cashback: cards.cashbackStatus(a) })
      }));
    view.cashbackMoves = db.prepare(
      `SELECT ct.*, a.name account_name,
              CASE ct.entry_type WHEN 'oneoff' THEN (SELECT description FROM oneoff_costs WHERE id = ct.entry_id)
                                 WHEN 'compra' THEN (SELECT 'Compra' || COALESCE(' · ' || p.nombre, '') FROM compras c
                                                     LEFT JOIN proveedores p ON p.id = c.proveedor_id WHERE c.id = ct.entry_id) END entry_label
         FROM cashback_transactions ct JOIN accounts a ON a.id = ct.account_id
        WHERE ct.location_id = ? AND ct.date BETWEEN ? AND ? ORDER BY ct.date DESC, ct.id DESC`)
      .all(req.locationId, bounds.start, end);
    res.json(view);
  });

  // Where the team schedule's payroll accrues: a "por pagar" account of this
  // sucursal, or null (payroll not tracked in any account, as before).
  r.put('/accounts/labor', requireOwner, checkLocation, (req, res) => {
    const id = req.body.account_id ? Number(req.body.account_id) : null;
    if (id) {
      const a = db.prepare('SELECT * FROM accounts WHERE id = ? AND location_id = ? AND active = 1').get(id, req.locationId);
      if (!a || cards.typeOf(a) !== 'payable') return res.status(400).json({ error: 'Elige una cuenta "por pagar" de esta sucursal.' });
    }
    db.prepare('UPDATE locations SET labor_account_id = ? WHERE id = ?').run(id, req.locationId);
    res.json({ ok: true, labor_account_id: id });
  });

  // Every account for a payment selector, grouped by type, with the first-pass
  // recommendation badges for a purchase of `amount` at `store`.
  r.get('/accounts/options', checkLocation, (req, res) => {
    res.json(cards.options(req.locationId, { amount: num(req.query.amount), store: String(req.query.store || '') }));
  });

  // ---- registering cashback after the fact --------------------------------
  // Someone forgot to log it: register it on its real (past) date, attached to
  // the purchase it came with, so a forgotten redemption also corrects what
  // the card or bank actually paid. Or unattached: a store bonus / correction.
  const entryOf = (type, id, loc) => type === 'oneoff'
    ? db.prepare(`SELECT o.id, o.date, o.amount total, o.account_id, o.description label FROM oneoff_costs o
        WHERE o.id = ? AND o.location_id = ? AND NOT EXISTS (SELECT 1 FROM compra_lineas cl WHERE cl.oneoff_cost_id = o.id)`).get(id, loc)
    : type === 'compra'
      ? db.prepare(`SELECT c.id, c.fecha date, c.account_id, (SELECT COALESCE(SUM(total_linea),0) FROM compra_lineas WHERE compra_id = c.id) total,
          'Compra' || COALESCE(' · ' || p.nombre, '') label FROM compras c LEFT JOIN proveedores p ON p.id = c.proveedor_id
          WHERE c.id = ? AND c.location_id = ?`).get(id, loc)
      : null;

  // The purchases of one day, to attach a forgotten cashback to.
  r.get('/cashback/purchases', checkLocation, (req, res) => {
    const date = !badDate(req.query.date) ? req.query.date : todayStr();
    const withCb = (type, rows) => rows.map(x => {
      const ex = cards.existingAll(type, x.id);
      return { ...x, entry_type: type, has_earn: ex.some(c => c.type === 'earn'), has_redeem: ex.some(c => c.type === 'redeem') };
    });
    res.json([
      ...withCb('compra', db.prepare(`SELECT c.id, c.fecha date, a.name account_name, c.account_id,
          (SELECT COALESCE(SUM(total_linea),0) FROM compra_lineas WHERE compra_id = c.id) total,
          'Compra' || COALESCE(' · ' || p.nombre, '') label
        FROM compras c LEFT JOIN proveedores p ON p.id = c.proveedor_id LEFT JOIN accounts a ON a.id = c.account_id
        WHERE c.location_id = ? AND c.fecha = ? ORDER BY c.id`).all(req.locationId, date)),
      ...withCb('oneoff', db.prepare(`SELECT o.id, o.date, a.name account_name, o.account_id, o.amount total, o.description label
        FROM oneoff_costs o LEFT JOIN accounts a ON a.id = o.account_id
        WHERE o.location_id = ? AND o.date = ? AND NOT EXISTS (SELECT 1 FROM compra_lineas cl WHERE cl.oneoff_cost_id = o.id)
        ORDER BY o.id`).all(req.locationId, date))
    ]);
  });

  /* body: { account_id, type: 'earn'|'redeem', amount? | percent?, date?, note?,
             entry_type?: 'oneoff'|'compra', entry_id? }
     Attached: takes the purchase's date, % is of its total, and a redemption
     lowers what the purchase's payer was charged. Refused if that purchase
     already has cashback (edit that one instead) or a monedero would go below
     zero. Unattached: its own date, never in the future. */
  r.post('/cashback', checkLocation, (req, res) => {
    const b = req.body;
    db.exec('BEGIN');
    try {
      let row, date, entry = null;
      if (b.entry_type) {
        entry = entryOf(b.entry_type, Number(b.entry_id), req.locationId);
        if (!entry) throw cards.fail('No encontré esa compra en esta sucursal.', 404);
        // A purchase takes one earned and one used line; add the missing one.
        const ex = cards.existingAll(b.entry_type, entry.id);
        if (ex.some(c => c.type === b.type))
          throw cards.fail(`Esa compra ya tiene cashback ${b.type === 'earn' ? 'ganado' : 'usado'}; bórralo primero si quieres cambiarlo.`, 409);
        date = entry.date;
        const rows = cards.applyToEntry(b.entry_type, entry.id, { locationId: req.locationId, date, total: entry.total, payerId: entry.account_id,
          spec: [...cards.specsFrom(ex), { type: b.type, account_id: b.account_id, amount: b.amount, percent: b.percent, note: String(b.note || '').trim() || null }] });
        row = rows.find(x => x.type === b.type);
      } else {
        date = !badDate(b.date) ? b.date : todayStr();
        if (date > todayStr()) throw cards.fail('La fecha no puede ser futura.');
        if (b.percent !== undefined && b.percent !== null && b.percent !== '') throw cards.fail('Un % necesita la compra a la que pertenece; sin compra escribe el monto.');
        row = cards.checkCashback(req.locationId, b, Number(b.amount) || 0, null);
        db.prepare(`INSERT INTO cashback_transactions (location_id, account_id, type, amount, rate, date, note) VALUES (?,?,?,?,?,?,?)`)
          .run(req.locationId, row.account_id, row.type, row.amount, null, date, String(b.note || '').trim() || null);
      }
      cards.assertNoOverdraw([row.account_id]);
      db.exec('COMMIT');
      res.json({ ok: true, amount: row.amount, date });
    } catch (e) {
      db.exec('ROLLBACK');
      if (e.expose) return res.status(e.status || 400).json({ error: e.message });
      throw e;
    }
  });

  // Any cashback can be removed here (attached ones too), unless the monedero
  // would end below zero — e.g. an earn that was already spent.
  r.delete('/cashback/:id', checkLocation, (req, res) => {
    const c = db.prepare('SELECT * FROM cashback_transactions WHERE id = ? AND location_id = ?').get(Number(req.params.id), req.locationId);
    if (!c) return res.status(404).json({ error: 'No encontrado' });
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM cashback_transactions WHERE id = ?').run(c.id);
      cards.assertNoOverdraw([c.account_id]);
      db.exec('COMMIT');
      res.json({ ok: true });
    } catch (e) {
      db.exec('ROLLBACK');
      if (e.expose) return res.status(e.status || 400).json({ error: `${e.message} Ese cashback ya se usó.` });
      throw e;
    }
  });

  // Manual balance correction: sets the balance to the value given by
  // recording the signed difference, PIN-checked server-side.
  r.post('/accounts/adjust', checkLocation, (req, res) => {
    const { account_id, new_balance, pin, note } = req.body;
    if (String(pin) !== BALANCE_PIN) return res.status(403).json({ error: 'Wrong PIN' });
    const acc = db.prepare('SELECT * FROM accounts WHERE id = ? AND location_id = ? AND active = 1')
      .get(Number(account_id), req.locationId);
    if (!acc) return res.status(404).json({ error: 'Account not found' });
    const target = num(new_balance);
    const today = todayStr();
    const view = calc.accountsView(req.locationId, today, today);
    const current = view.accounts.find(a => a.id === acc.id).balance;
    const delta = target - current;
    if (Math.abs(delta) < 0.005) return res.json({ ok: true, adjusted: 0, balance: current });
    db.prepare(
      'INSERT INTO account_adjustments (location_id, account_id, date, amount, note) VALUES (?,?,?,?,?)')
      .run(req.locationId, acc.id, today, delta, (note || '').trim() || 'Manual balance correction');
    res.json({ ok: true, adjusted: delta, balance: target });
  });

  // ---- transfers between accounts ----
  r.post('/transfers', checkLocation, (req, res) => {
    const { date, from_account_id, to_account_id, amount, note } = req.body;
    if (badDate(date) || num(amount) <= 0) return res.status(400).json({ error: 'Date and amount are required' });
    const from = Number(from_account_id), to = Number(to_account_id);
    if (!from || !to || from === to) return res.status(400).json({ error: 'Pick two different accounts' });
    const valid = new Set(db.prepare('SELECT id FROM accounts WHERE location_id = ?').all(req.locationId).map(a => a.id));
    if (!valid.has(from) || !valid.has(to)) return res.status(404).json({ error: 'Account not found' });
    const { lastInsertRowid } = db.prepare(
      'INSERT INTO transfers (location_id, date, from_account_id, to_account_id, amount, note) VALUES (?,?,?,?,?,?)')
      .run(req.locationId, date, from, to, num(amount), (note || '').trim() || null);
    res.json({ id: Number(lastInsertRowid) });
  });

  r.put('/transfers/:id', checkLocation, (req, res) => {
    const it = db.prepare('SELECT * FROM transfers WHERE id = ? AND location_id = ?')
      .get(Number(req.params.id), req.locationId);
    if (!it) return res.status(404).json({ error: 'Not found' });
    const b = req.body;
    const from = b.from_account_id !== undefined ? Number(b.from_account_id) : it.from_account_id;
    const to = b.to_account_id !== undefined ? Number(b.to_account_id) : it.to_account_id;
    if (from === to) return res.status(400).json({ error: 'Pick two different accounts' });
    db.prepare('UPDATE transfers SET date=?, from_account_id=?, to_account_id=?, amount=?, note=? WHERE id=?')
      .run(!badDate(b.date) ? b.date : it.date, from, to,
        b.amount !== undefined ? num(b.amount) : it.amount,
        b.note !== undefined ? ((b.note || '').trim() || null) : it.note,
        it.id);
    res.json({ ok: true });
  });

  r.delete('/transfers/:id', checkLocation, (req, res) => {
    db.prepare('DELETE FROM transfers WHERE id = ? AND location_id = ?')
      .run(Number(req.params.id), req.locationId);
    res.json({ ok: true });
  });
};
