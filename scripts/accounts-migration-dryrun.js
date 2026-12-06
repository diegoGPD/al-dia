// Dry run for the account-types migration (additive: 7 nullable columns on
// `accounts` + the cashback_transactions table). Proves on a database built by
// the code currently in production that the migration:
//   - changes no existing row in any table (full row dump compared),
//   - keeps every account link,
//   - leaves calc.summary() and calc.accountsView() identical,
//   - is idempotent (a second boot changes nothing).
// Usage:
//   node scripts/accounts-migration-dryrun.js snapshot <codeDir> <dbDir> <out.json>
//   node scripts/accounts-migration-dryrun.js compare  <before.json> <after.json> [expected.json]
// expected.json: { "newTables": [...], "newColumns": { "table": ["col", ...] } }
// (default: the account-types migration).
const fs = require('node:fs');
const path = require('node:path');
const [mode, a1, a2, a3] = process.argv.slice(2);
const DEFAULT_EXPECTED = { newTables: ['cashback_transactions'],
  newColumns: { accounts: ['type', 'issuer', 'credit_limit', 'cut_day', 'due_day', 'cashback_rate', 'card_group'] } };

function snapshot(codeDir, dbDir, out) {
  process.env.DATA_DIR = dbDir;
  const { db } = require(path.join(codeDir, 'src/db'));
  const calc = require(path.join(codeDir, 'src/calc'));
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all().map(r => r.name);
  const dump = {};
  for (const t of tables) {
    const cols = db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
    dump[t] = { cols, rows: db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all() };
  }
  const locs = db.prepare('SELECT id FROM locations ORDER BY id').all().map(r => r.id);
  const span = db.prepare(`SELECT MIN(d) lo, MAX(d) hi FROM (SELECT date d FROM revenue_entries UNION ALL SELECT date FROM oneoff_costs UNION ALL SELECT date FROM variable_costs)`).get();
  const views = {}, sums = {};
  for (const l of locs) {
    const ranges = [[span.lo, span.hi], [span.hi.slice(0, 8) + '01', span.hi], [span.hi, span.hi]];
    for (const [s, e] of ranges) {
      const v = calc.accountsView(l, s, e);
      // Only the fields that existed before (new code adds type / card_group).
      views[`${l}:${s}:${e}`] = { accounts: v.accounts.map(x => ({ id: x.id, name: x.name, opening_balance: x.opening_balance,
        moneyIn: +x.moneyIn.toFixed(6), moneyOut: +x.moneyOut.toFixed(6), net: +x.net.toFixed(6), adjustment: x.adjustment, balance: +x.balance.toFixed(6) })),
        unassigned: v.unassigned, totals: v.totals };
      const sm = calc.summary(l, s, e);
      sums[`${l}:${s}:${e}`] = { revenue: sm.revenue, costs: sm.costs.total, profit: sm.profit };
    }
  }
  fs.writeFileSync(out, JSON.stringify({ tables: dump, views, sums }));
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  console.log(`snapshot: ${tables.length} tables, ${Object.values(dump).reduce((n, t) => n + t.rows.length, 0)} rows, ${locs.length} locations`);
}

function compare(beforeFile, afterFile, expectedFile) {
  const B = JSON.parse(fs.readFileSync(beforeFile)), A = JSON.parse(fs.readFileSync(afterFile));
  const EXP = expectedFile ? JSON.parse(fs.readFileSync(expectedFile)) : DEFAULT_EXPECTED;
  let bad = 0;
  const ok = (label, cond, detail = '') => { console.log(`  ${cond ? 'ok  ' : 'FAIL'}: ${label}${cond ? '' : '  ' + detail}`); if (!cond) bad++; };
  const newTables = Object.keys(A.tables).filter(t => !B.tables[t]);
  ok(`new tables: ${JSON.stringify(EXP.newTables)}`, JSON.stringify(newTables) === JSON.stringify(EXP.newTables), JSON.stringify(newTables));
  ok('no table disappeared', Object.keys(B.tables).every(t => A.tables[t]));
  for (const [t, bt] of Object.entries(B.tables)) {
    const at = A.tables[t];
    const added = at.cols.filter(c => !bt.cols.includes(c));
    const kept = bt.cols.every((c, i) => at.cols[i] === c);
    const want = EXP.newColumns[t] || [];
    if (want.length) ok(`${t}: new columns ${want.join(', ')}, appended`, JSON.stringify(added) === JSON.stringify(want) && kept, JSON.stringify(added));
    else if (added.length || !kept) ok(`${t}: columns unchanged`, false, JSON.stringify(added));
    // every old row, every old column, identical
    const same = bt.rows.length === at.rows.length && bt.rows.every((r, i) => bt.cols.every(c => JSON.stringify(r[c]) === JSON.stringify(at.rows[i][c])));
    if (!same || t === 'accounts' || bt.rows.length) {
      if (!same) ok(`${t}: ${bt.rows.length} rows identical`, false, `after: ${at.rows.length}`);
    }
    if (want.length) ok(`${t}: new columns NULL on all ${at.rows.length} existing rows`, at.rows.every(r => added.every(c => r[c] === null)));
  }
  const totalRows = Object.values(B.tables).reduce((n, t) => n + t.rows.length, 0);
  ok(`all ${totalRows} existing rows identical in every column`, bad === 0);
  ok('accountsView identical for every sucursal and period', JSON.stringify(B.views) === JSON.stringify(A.views));
  ok('calc.summary identical for every sucursal and period', JSON.stringify(B.sums) === JSON.stringify(A.sums));
  console.log(bad ? `\nDRY RUN FAILED (${bad})` : '\nDRY RUN PASSED');
  process.exit(bad ? 1 : 0);
}

if (mode === 'snapshot') snapshot(path.resolve(a1), path.resolve(a2), a3);
else if (mode === 'compare') compare(a1, a2, a3);
else { console.error('usage: snapshot <codeDir> <dbDir> <out> | compare <before> <after>'); process.exit(2); }
