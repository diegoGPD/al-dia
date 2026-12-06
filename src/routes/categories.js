// The four configurable groups: revenue channels, day-to-day cost categories,
// recurring cost categories, and money accounts.
const { db } = require('../db');
const { requireOwner, checkLocation } = require('../auth');
const { num, bool01 } = require('../lib/parse');
const crypto = require('node:crypto');
const cards = require('../money/cards');

const CAT_TABLES = {
  revenue: 'revenue_categories',
  variable: 'variable_cost_categories',
  recurring: 'recurring_cost_categories',
  accounts: 'accounts'
};

// A sales channel's default account must be a cash/bank (debit) account of
// the same sucursal. '' / null clears it.
function defaultAccount(body, locationId, current = null) {
  if (body.default_account_id === undefined) return { value: current };
  if (!body.default_account_id) return { value: null };
  const a = db.prepare('SELECT id, type FROM accounts WHERE id = ? AND location_id = ? AND active = 1').get(Number(body.default_account_id), locationId);
  if (!a || cards.typeOf(a) !== 'debit') return { error: 'Las ventas solo pueden caer en una cuenta de efectivo o banco de esta sucursal.' };
  return { value: a.id };
}

module.exports = (r) => {
  r.get('/categories', checkLocation, (req, res) => {
    const out = {};
    for (const [group, table] of Object.entries(CAT_TABLES)) {
      out[group] = db.prepare(
        `SELECT * FROM ${table} WHERE location_id = ? AND active = 1 ORDER BY position, id`)
        .all(req.locationId);
    }
    out.labor_account_id = (db.prepare('SELECT labor_account_id FROM locations WHERE id = ?').get(req.locationId) || {}).labor_account_id || null;
    res.json(out);
  });

  r.post('/categories/:group', requireOwner, checkLocation, (req, res) => {
    const table = CAT_TABLES[req.params.group];
    if (!table) return res.status(400).json({ error: 'Unknown group' });
    const name = (req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Name required' });
    const pos = db.prepare(`SELECT COALESCE(MAX(position),0)+1 p FROM ${table} WHERE location_id = ?`).get(req.locationId).p;
    let result;
    if (req.params.group === 'variable') {
      const mode = req.body.entry_mode === 'percent' ? 'percent' : 'fixed';
      result = db.prepare(
        `INSERT INTO variable_cost_categories (location_id, name, entry_mode, default_percent, default_invoiced, benchmark_tag, position)
         VALUES (?,?,?,?,?,?,?)`)
        .run(req.locationId, name, mode,
          mode === 'percent' ? num(req.body.default_percent) : null,
          bool01(req.body.default_invoiced),
          ['food', 'packaging', 'labor'].includes(req.body.benchmark_tag) ? req.body.benchmark_tag : null, pos);
    } else if (req.params.group === 'recurring') {
      result = db.prepare(
        `INSERT INTO recurring_cost_categories (location_id, name, benchmark_tag, position) VALUES (?,?,?,?)`)
        .run(req.locationId, name,
          ['labor', 'occupancy'].includes(req.body.benchmark_tag) ? req.body.benchmark_tag : null, pos);
    } else if (req.params.group === 'accounts') {
      // Credit and cashback accounts may be shared with other sucursales: one
      // row per sucursal, same card_group, so limit/usage/balance add up.
      let f;
      try { f = cards.accountFields(req.body); } catch (e) { return res.status(400).json({ error: e.message }); }
      const shareWith = f.type && Array.isArray(req.body.share_location_ids)
        ? [...new Set(req.body.share_location_ids.map(Number))].filter(id => id !== req.locationId && req.user.locationIds.includes(id))
        : [];
      const group = shareWith.length ? crypto.randomBytes(8).toString('hex') : null;
      const ins = db.prepare(
        `INSERT INTO accounts (location_id, name, opening_balance, position, type, issuer, credit_limit, cut_day, due_day, cashback_rate, card_group)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
      // A card's "saldo usado" is debt: stored as a negative opening balance.
      const opening = ['credit', 'payable'].includes(f.type) ? -Math.abs(num(req.body.opening_balance)) : num(req.body.opening_balance);
      db.exec('BEGIN');
      try {
        result = ins.run(req.locationId, name, opening, pos, f.type, f.issuer, f.credit_limit, f.cut_day, f.due_day, f.cashback_rate, group);
        for (const loc of shareWith) {
          const p2 = db.prepare('SELECT COALESCE(MAX(position),0)+1 p FROM accounts WHERE location_id = ?').get(loc).p;
          ins.run(loc, name, 0, p2, f.type, f.issuer, f.credit_limit, f.cut_day, f.due_day, f.cashback_rate, group);
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    } else {
      const d = defaultAccount(req.body, req.locationId);
      if (d.error) return res.status(400).json({ error: d.error });
      result = db.prepare(
        `INSERT INTO revenue_categories (location_id, name, commission_percent, commission_invoiced, position, default_account_id) VALUES (?,?,?,?,?,?)`)
        .run(req.locationId, name, num(req.body.commission_percent),
          req.body.commission_invoiced !== undefined ? bool01(req.body.commission_invoiced) : 1, pos, d.value);
    }
    res.json({ id: Number(result.lastInsertRowid) });
  });

  r.put('/categories/:group/:id', requireOwner, checkLocation, (req, res) => {
    const table = CAT_TABLES[req.params.group];
    if (!table) return res.status(400).json({ error: 'Unknown group' });
    const id = Number(req.params.id);
    const cat = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND location_id = ?`).get(id, req.locationId);
    if (!cat) return res.status(404).json({ error: 'Not found' });
    const name = req.body.name !== undefined ? (req.body.name || '').trim() : cat.name;
    if (req.params.group === 'variable') {
      const mode = req.body.entry_mode !== undefined
        ? (req.body.entry_mode === 'percent' ? 'percent' : 'fixed') : cat.entry_mode;
      db.prepare(
        `UPDATE variable_cost_categories SET name=?, entry_mode=?, default_percent=?, default_invoiced=?, benchmark_tag=? WHERE id=?`)
        .run(name, mode,
          mode === 'percent'
            ? (req.body.default_percent !== undefined ? num(req.body.default_percent) : cat.default_percent)
            : null,
          req.body.default_invoiced !== undefined ? bool01(req.body.default_invoiced) : cat.default_invoiced,
          req.body.benchmark_tag !== undefined
            ? (['food', 'packaging', 'labor'].includes(req.body.benchmark_tag) ? req.body.benchmark_tag : null)
            : cat.benchmark_tag,
          id);
    } else if (req.params.group === 'recurring') {
      db.prepare(`UPDATE recurring_cost_categories SET name=?, benchmark_tag=? WHERE id=?`)
        .run(name,
          req.body.benchmark_tag !== undefined
            ? (['labor', 'occupancy'].includes(req.body.benchmark_tag) ? req.body.benchmark_tag : null)
            : cat.benchmark_tag,
          id);
    } else if (req.params.group === 'accounts') {
      let f;
      try { f = cards.accountFields(req.body, cat); } catch (e) { return res.status(400).json({ error: e.message }); }
      if ((cat.type || null) !== f.type && cards.typeOf(cat) === 'cashback' &&
          db.prepare('SELECT COUNT(*) c FROM cashback_transactions WHERE account_id = ?').get(id).c)
        return res.status(409).json({ error: 'Este monedero ya tiene movimientos de cashback; no se puede cambiar de tipo.' });
      const opening = req.body.opening_balance !== undefined
        ? (['credit', 'payable'].includes(f.type) ? -Math.abs(num(req.body.opening_balance)) : num(req.body.opening_balance))
        : cat.opening_balance;
      db.exec('BEGIN');
      try {
        db.prepare(`UPDATE accounts SET name=?, opening_balance=? WHERE id=?`).run(name, opening, id);
        // Name and card terms are the same on every sucursal's row of a shared card.
        const rows = cat.card_group ? db.prepare('SELECT id FROM accounts WHERE card_group = ?').all(cat.card_group).map(r => r.id) : [id];
        const upd = db.prepare(`UPDATE accounts SET name=?, type=?, issuer=?, credit_limit=?, cut_day=?, due_day=?, cashback_rate=? WHERE id=?`);
        for (const rid of rows) upd.run(name, f.type, f.issuer, f.credit_limit, f.cut_day, f.due_day, f.cashback_rate, rid);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    } else {
      const d = defaultAccount(req.body, req.locationId, cat.default_account_id);
      if (d.error) return res.status(400).json({ error: d.error });
      db.prepare(`UPDATE revenue_categories SET name=?, commission_percent=?, commission_invoiced=?, default_account_id=? WHERE id=?`)
        .run(name,
          req.body.commission_percent !== undefined ? num(req.body.commission_percent) : cat.commission_percent,
          req.body.commission_invoiced !== undefined ? bool01(req.body.commission_invoiced) : cat.commission_invoiced,
          d.value, id);
    }
    res.json({ ok: true });
  });

  r.delete('/categories/:group/:id', requireOwner, checkLocation, (req, res) => {
    const table = CAT_TABLES[req.params.group];
    if (!table) return res.status(400).json({ error: 'Unknown group' });
    const id = Number(req.params.id);
    const refs = {
      revenue: 'SELECT COUNT(*) c FROM revenue_items WHERE category_id = ?',
      variable: 'SELECT COUNT(*) c FROM variable_costs WHERE category_id = ?',
      recurring: 'SELECT COUNT(*) c FROM recurring_costs WHERE category_id = ?',
      accounts: `SELECT (SELECT COUNT(*) FROM revenue_account_items WHERE account_id = ?1) +
        (SELECT COUNT(*) FROM variable_costs WHERE account_id = ?1) +
        (SELECT COUNT(*) FROM oneoff_costs WHERE account_id = ?1) +
        (SELECT COUNT(*) FROM recurring_costs WHERE account_id = ?1) +
        (SELECT COUNT(*) FROM transfers WHERE from_account_id = ?1 OR to_account_id = ?1) +
        (SELECT COUNT(*) FROM compras WHERE account_id = ?1) +
        (SELECT COUNT(*) FROM account_adjustments WHERE account_id = ?1) +
        (SELECT COUNT(*) FROM cashback_transactions WHERE account_id = ?1) c`
    };
    const used = db.prepare(refs[req.params.group]).get(id).c > 0;
    // An account that schedule payroll accrues into stops being that target.
    if (req.params.group === 'accounts') db.prepare('UPDATE locations SET labor_account_id = NULL WHERE labor_account_id = ?').run(id);
    if (used) db.prepare(`UPDATE ${table} SET active = 0 WHERE id = ? AND location_id = ?`).run(id, req.locationId);
    else db.prepare(`DELETE FROM ${table} WHERE id = ? AND location_id = ?`).run(id, req.locationId);
    res.json({ ok: true, archived: used });
  });
};
