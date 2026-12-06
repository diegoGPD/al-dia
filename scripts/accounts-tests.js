// Account types: debit (existing), credit cards, cashback monederos.
// One ledger: costs stay in their own tables at full price; cards and
// cashback only move account balances. Run: node scripts/accounts-tests.js
process.env.DATA_DIR = process.env.DATA_DIR || '/tmp/aldia-accounts-tests';
process.env.PORT = process.env.PORT || '4611';
delete process.env.SETUP_CODE;
require('node:fs').rmSync(process.env.DATA_DIR, { recursive: true, force: true });
const { db } = require('../src/db');
require('../server.js');
const calc = require('../src/calc');
const cards = require('../src/money/cards');
const inv = require('../src/inventario/core');
const { todayStr, addDays } = require('../src/lib/dates');
const B = `http://127.0.0.1:${process.env.PORT}/api`;

let failures = 0;
function chk(label, expected, actual) {
  const ok = JSON.stringify(expected) === JSON.stringify(actual);
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}: ${label}${ok ? '' : `  (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`);
  if (!ok) failures++;
}
const near = (a, b) => Math.abs(a - b) < 0.005;
function client() {
  const jar = {};
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch((path.startsWith('/go/') ? B.replace('/api', '') : B) + path, { method,
      headers: { 'Content-Type': 'application/json', Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), ...headers },
      body: body ? JSON.stringify(body) : undefined });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';'); const i = kv.indexOf('=');
      if (kv.slice(i + 1)) jar[kv.slice(0, i)] = kv.slice(i + 1); else delete jar[kv.slice(0, i)];
    }
    let json = null; try { json = await res.json(); } catch { /* empty */ }
    return { status: res.status, json };
  };
  call.jar = jar;
  return call;
}
const q1 = (sql, ...a) => db.prepare(sql).get(...a);
const bal = (loc, id) => calc.accountsView(loc, todayStr(), todayStr()).accounts.find(a => a.id === id).balance;

(async () => {
  await new Promise(r => setTimeout(r, 400));
  const owner = client();
  await owner('POST', '/setup', { name: 'Diego', email: 'd@t.mx', password: 'password123', locationName: 'Bugo MTY' });
  await owner('POST', '/locations', { name: 'Bugo TRC' });
  const [MTY, TRC] = db.prepare('SELECT id FROM locations ORDER BY id').all().map(r => r.id);
  const today = todayStr();
  const L = `?location=${MTY}`;
  const cash = q1(`SELECT id FROM accounts WHERE location_id = ? AND name = 'Cash'`, MTY).id;
  const bank = q1(`SELECT id FROM accounts WHERE location_id = ? AND name = 'Bank 1'`, MTY).id;

  console.log('== existing accounts are debit, untouched ==');
  chk('four defaults, type NULL = debit', [4, 0], [q1('SELECT COUNT(*) c FROM accounts WHERE location_id = ?', MTY).c,
    q1('SELECT COUNT(*) c FROM accounts WHERE type IS NOT NULL').c]);
  chk('typeOf(NULL) is debit', 'debit', cards.typeOf({ type: null }));

  console.log('== creating credit and cashback accounts ==');
  let r = await owner('POST', `/categories/accounts${L}`, { location_id: MTY, name: 'Banorte Oro', type: 'credit', issuer: 'Banorte' });
  chk('credit needs limit + cut + due', 400, r.status);
  r = await owner('POST', `/categories/accounts${L}`, { location_id: MTY, name: 'Banorte Oro', type: 'credit', issuer: 'Banorte',
    credit_limit: 10000, cut_day: 15, due_day: 5, opening_balance: 1000 });
  const banorte = r.json.id;
  chk('"saldo usado" stored as debt (negative opening)', -1000, q1('SELECT opening_balance b FROM accounts WHERE id = ?', banorte).b);
  r = await owner('POST', `/categories/accounts${L}`, { location_id: MTY, name: 'BBVA Azul', type: 'credit', issuer: 'BBVA',
    credit_limit: 5000, cut_day: 31, due_day: 20, share_location_ids: [TRC] });
  const bbva = r.json.id;
  const bbvaTRC = q1(`SELECT id FROM accounts WHERE location_id = ? AND name = 'BBVA Azul'`, TRC).id;
  chk('shared card: one row per sucursal, same group', true,
    !!q1('SELECT card_group g FROM accounts WHERE id = ?', bbva).g && q1('SELECT card_group g FROM accounts WHERE id = ?', bbva).g === q1('SELECT card_group g FROM accounts WHERE id = ?', bbvaTRC).g);
  r = await owner('POST', `/categories/accounts${L}`, { location_id: MTY, name: 'HEB Monedero', type: 'cashback', issuer: 'HEB', cashback_rate: 2, opening_balance: 50 });
  const heb = r.json.id;
  chk('cashback rate kept, credit fields dropped', [2, null], Object.values(q1('SELECT cashback_rate a, credit_limit b FROM accounts WHERE id = ?', heb)));

  console.log('== credit: cycle by cut date, outstanding, remaining ==');
  chk('on the cut date → closing cycle', { start: '2026-10-16', cut: '2026-11-15' }, cards.cycleFor('2026-11-15', 15));
  chk('day after the cut → next cycle', { start: '2026-11-16', cut: '2026-12-15' }, cards.cycleFor('2026-11-16', 15));
  chk('cut day 31 in February clamps', { start: '2026-02-01', cut: '2026-02-28' }, cards.cycleFor('2026-02-28', 31));
  await owner('POST', '/oneoff', { location_id: MTY, date: today, description: 'Gas', amount: 2500, invoiced: true, account_id: banorte });
  let st = cards.creditStatus(q1('SELECT * FROM accounts WHERE id = ?', banorte));
  chk('outstanding = opening debt + charges', 3500, st.outstanding);
  chk('remaining = limit − outstanding', 6500, st.remaining);
  chk('this cycle usage counts the charge (opening is not a charge)', 2500, st.cycleUsage);
  chk('next cut is in the future or today', true, st.nextCut >= today);
  chk('next due is in the future or today', true, st.nextDue >= today);
  await owner('POST', '/transfers', { location_id: MTY, date: today, from_account_id: bank, to_account_id: banorte, amount: 1500 });
  st = cards.creditStatus(q1('SELECT * FROM accounts WHERE id = ?', banorte));
  chk('a payment is a transfer into the card', [2000, 8000], [st.outstanding, st.remaining]);
  // shared card: TRC's spend counts against the same limit
  await owner('POST', '/oneoff', { location_id: TRC, date: today, description: 'Luz', amount: 1200, invoiced: true, account_id: bbvaTRC });
  await owner('POST', '/oneoff', { location_id: MTY, date: today, description: 'Agua', amount: 800, invoiced: true, account_id: bbva });
  st = cards.creditStatus(q1('SELECT * FROM accounts WHERE id = ?', bbva));
  chk('shared card adds both sucursales', [2000, 3000, true], [st.outstanding, st.remaining, st.shared]);
  await owner('PUT', `/categories/accounts/${bbva}${L}`, { location_id: MTY, credit_limit: 6000 });
  chk('editing terms updates every sucursal row', 6000, q1('SELECT credit_limit l FROM accounts WHERE id = ?', bbvaTRC).l);

  console.log('== profit never sees cards or cashback ==');
  const sumBefore = calc.summary(MTY, today, today);

  console.log('== cashback: earn, redeem, never more than the balance ==');
  r = await owner('POST', '/oneoff', { location_id: MTY, date: today, description: 'Súper', amount: 1000, invoiced: false, account_id: banorte,
    cashback: { type: 'earn', account_id: heb, percent: 2 } });
  chk('earn by %', 200, r.status);
  const superId = r.json.id;
  chk('2% of 1000 = 20, rate kept', [20, 2], Object.values(q1(`SELECT amount a, rate r FROM cashback_transactions WHERE entry_id = ?`, superId)));
  chk('monedero balance: 50 + 20', 70, bal(MTY, heb));
  r = await owner('POST', '/oneoff', { location_id: MTY, date: today, description: 'Súper 2', amount: 300, invoiced: false, account_id: cash,
    cashback: { type: 'earn', account_id: heb, amount: 15 } });
  chk('earn by flat amount', [200, 85], [r.status, bal(MTY, heb)]);
  const cashBefore = bal(MTY, cash);
  r = await owner('POST', '/oneoff', { location_id: MTY, date: today, description: 'Súper 3', amount: 400, invoiced: false, account_id: cash,
    cashback: { type: 'redeem', account_id: heb, amount: 86 } });
  chk('redeem more than balance is refused, not clamped', [400, true], [r.status, /saldo suficiente/.test(r.json.error)]);
  chk('…and nothing was saved', 0, q1(`SELECT COUNT(*) c FROM oneoff_costs WHERE description = 'Súper 3'`).c);
  r = await owner('POST', '/oneoff', { location_id: MTY, date: today, description: 'Súper 3', amount: 400, invoiced: false, account_id: cash,
    cashback: { type: 'redeem', account_id: heb, amount: 85 } });
  chk('redeem the exact balance', [200, 0], [r.status, bal(MTY, heb)]);
  chk('the payer is only charged the rest (400 − 85)', true, near(cashBefore - 315, bal(MTY, cash)));
  r = await owner('POST', '/oneoff', { location_id: MTY, date: today, description: 'X', amount: 50, invoiced: false, account_id: cash,
    cashback: { type: 'redeem', account_id: heb, amount: 60 } });
  chk('cannot redeem more than the purchase', 400, r.status);
  r = await owner('POST', '/oneoff', { location_id: MTY, date: today, description: 'Y', amount: 10, invoiced: false, account_id: heb });
  chk('paying straight from an empty monedero is refused', 400, r.status);

  console.log('== editing and deleting keep balances right ==');
  r = await owner('PUT', `/oneoff/${superId}`, { location_id: MTY, amount: 2000 });
  chk('a % earn follows the new total (2% of 2000)', 40, q1(`SELECT amount a FROM cashback_transactions WHERE entry_id = ?`, superId).a);
  // HEB now: 50 opening + 40 (Súper) + 15 (Súper 2) − 85 (Súper 3) = 20
  chk('monedero balance before removing', 20, bal(MTY, heb));
  r = await owner('PUT', `/oneoff/${superId}`, { location_id: MTY, cashback: null });
  chk('removing an earn that was already spent is refused (would leave −20)', [400, 40], [r.status,
    q1(`SELECT amount a FROM cashback_transactions WHERE entry_type='oneoff' AND entry_id = ?`, superId).a]);
  r = await owner('DELETE', `/oneoff/${superId}${L}`);
  chk('deleting that purchase is refused for the same reason', [400, 1], [r.status, q1('SELECT COUNT(*) c FROM oneoff_costs WHERE id = ?', superId).c]);
  const s3 = q1(`SELECT id FROM oneoff_costs WHERE description = 'Súper 3'`).id;
  await owner('DELETE', `/oneoff/${s3}${L}`);
  chk('deleting the purchase that redeemed gives the 85 back', [0, 105], [
    q1(`SELECT COUNT(*) c FROM cashback_transactions WHERE entry_type='oneoff' AND entry_id = ?`, s3).c, bal(MTY, heb)]);
  r = await owner('PUT', `/oneoff/${superId}`, { location_id: MTY, cashback: null });
  chk('now removing the earn is fine', [200, 65], [r.status, bal(MTY, heb)]);
  await owner('PUT', `/oneoff/${superId}`, { location_id: MTY, cashback: { type: 'earn', account_id: heb, percent: 2 } });

  console.log('== earned cashback never changes profit ==');
  const sumAfter = calc.summary(MTY, today, today);
  const costsAdded = 2000 + 300;                              // Súper (edited to 2000) + Súper 2; Súper 3 deleted
  chk('costs are counted at full price', true, near(sumBefore.costs.total + costsAdded, sumAfter.costs.total));
  chk('earning cashback adds no profit (costs alone move it)', true, near(sumAfter.profit, sumBefore.profit - costsAdded));
  const v0 = calc.accountsView(MTY, today, today);
  const taggedCosts = v0.accounts.reduce((s, a) => s + a.moneyOut, 0) - 1500;   // minus the card-payment transfer
  chk('tagged out + unassigned = costs (cashback moves money, never adds cost)', true, near(taggedCosts + v0.unassigned.moneyOut, v0.totals.costs));

  console.log('== recommendation badges ==');
  let o = (await owner('GET', `/accounts/options${L}&amount=500&store=HEB%20Cumbres`)).json;
  chk('grouped: debit, credit, cashback', ['debit', 'credit', 'cashback'], o.groups.map(g => g.type));
  const best = o.accounts.find(a => a.recommended);
  chk('most headroom gets ⭐', 'Banorte Oro', best && best.name);
  chk('store match on the monedero', true, o.accounts.find(a => a.id === heb).badges.some(b => b.text === '⭐ gana 2% aquí'));
  o = (await owner('GET', `/accounts/options${L}&amount=9000`)).json;
  chk('purchase over the limit → ⛔', true, o.accounts.find(a => a.id === bbva).badges.some(b => b.kind === 'over'));

  console.log('== gerente tablet: badges, no balances; cashback on expenses ==');
  await owner('POST', '/gerente-admin/gerentes', { name: 'Ana', pin: '1234', location_ids: [MTY] });
  const tablet = client();
  await tablet('POST', '/login', { email: 'd@t.mx', password: 'password123' });
  await tablet('POST', '/gerente-admin/tablets/register', { location_id: MTY, name: 'Caja' });
  await tablet('POST', '/logout');
  const A = { 'X-Gerente': (await tablet('POST', '/g/pin', { pin: '1234' })).json.token };
  const g = (await tablet('GET', '/g/expenses', null, A)).json;
  const gCard = g.accounts.find(a => a.id === banorte);
  chk('tablet sees types and badges', ['credit', true], [gCard.type, Array.isArray(gCard.badges)]);
  chk('tablet never sees limits or balances', [undefined, undefined, undefined],
    [gCard.credit, g.accounts.find(a => a.id === heb).cashback, gCard.headroom]);
  r = await tablet('POST', '/g/expenses', { amount: 200, account_id: cash, cashback: { type: 'earn', account_id: heb, amount: 4 } }, A);
  chk('gerente expense earns cashback', [200, 4], [r.status, q1(`SELECT amount a FROM cashback_transactions WHERE entry_id = ?`, r.json.id).a]);
  r = await tablet('POST', '/g/expenses', { amount: 200, account_id: cash, cashback: { type: 'redeem', account_id: heb, amount: 9999 } }, A);
  chk('gerente over-redeem refused', 400, r.status);

  console.log('== compras carry cashback on their total ==');
  const out = inv.saveCompra({ locationId: MTY, gerenteId: null, userId: 1, name: 'Diego' }, { client_uid: 'cb-1', account_id: banorte,
    lineas: [{ nuevo_insumo: { nombre: 'Pollo', categoria: 'Proteína', unidad_base: 'kg' }, cantidad: 5, total: 600 }],
    cashback: { type: 'earn', account_id: heb, percent: 2 } });
  chk('2% of a 600 compra', 12, out.compra.cashback[0].amount);
  inv.updateCompra(out.compra.id, { gerenteId: null, userId: 1, name: 'Diego' }, { account_id: banorte,
    lineas: [{ insumo_id: q1(`SELECT id FROM insumos WHERE nombre='Pollo'`).id, cantidad: 5, total: 900 }] });
  chk('edit keeps the % and follows the new total', 18, q1(`SELECT amount a FROM cashback_transactions WHERE entry_type='compra' AND entry_id = ?`, out.compra.id).a);
  let threw = null;
  const hebNow = bal(MTY, heb);
  try { inv.saveCompra({ locationId: MTY, userId: 1, name: 'Diego' }, { client_uid: 'cb-2', account_id: cash,
    lineas: [{ insumo_id: q1(`SELECT id FROM insumos WHERE nombre='Pollo'`).id, cantidad: 1, total: 5000 }],
    cashback: { type: 'redeem', account_id: heb, amount: hebNow + 1 } }); } catch (e) { threw = e.message; }
  chk('compra over-redeem refused and rolled back', [true, 0], [/saldo suficiente/.test(threw || ''), q1(`SELECT COUNT(*) c FROM compras WHERE client_uid = 'cb-2'`).c]);
  chk('ledger agrees', [], inv.ledgerDrift());
  inv.deleteCompra(out.compra.id);
  chk('voiding a compra removes its cashback', 0, q1(`SELECT COUNT(*) c FROM cashback_transactions WHERE entry_type='compra' AND entry_id = ?`, out.compra.id).c);

  console.log('== /go quick link: account + cashback ==');
  const goUrl = (await owner('POST', '/quick-links/1')).json.url;
  const path = new URL(goUrl).pathname;
  const page = await (await fetch(goUrl)).text();
  chk('page lists the accounts', true, page.includes('Banorte Oro') && page.includes('Pagado con'));
  r = await client()('POST', `${path}/submit`, { amount: 100, category: 'Otro gasto', note: 'hielo', location_id: MTY, account_id: cash,
    cashback: { type: 'earn', account_id: heb, amount: 2 } });
  chk('quick expense with payer + cashback', [200, cash], [r.status, q1(`SELECT account_id a FROM oneoff_costs WHERE description = 'hielo'`).a]);
  r = await client()('POST', `${path}/submit`, { amount: 100, category: 'Otro gasto', note: 'hielo2', location_id: MTY, account_id: bbvaTRC });
  chk('another sucursal\'s account is refused', 400, r.status);

  console.log('== registering forgotten cashback on a past purchase ==');
  const past = addDays(today, -10);
  r = await owner('POST', '/oneoff', { location_id: MTY, date: past, description: 'Súper viejo', amount: 500, invoiced: false, account_id: banorte });
  const oldBuy = r.json.id;
  r = await owner('POST', '/oneoff', { location_id: MTY, date: past, description: 'Súper viejo 2', amount: 300, invoiced: false, account_id: cash });
  const oldBuy2 = r.json.id;
  let list = (await owner('GET', `/cashback/purchases${L}&date=${past}`)).json;
  chk('that day\'s purchases are listed', ['Súper viejo', 'Súper viejo 2'], list.filter(p => p.entry_type === 'oneoff').map(p => p.label));
  const hebBefore = bal(MTY, heb);
  r = await owner('POST', '/cashback', { location_id: MTY, account_id: heb, type: 'earn', percent: 2, entry_type: 'oneoff', entry_id: oldBuy });
  chk('earn attached to a past purchase: on its date, % of its total', [200, past, 10], [r.status, r.json.date, r.json.amount]);
  chk('monedero grew by 10', true, near(bal(MTY, heb), hebBefore + 10));
  r = await owner('POST', '/cashback', { location_id: MTY, account_id: heb, type: 'earn', amount: 5, entry_type: 'oneoff', entry_id: oldBuy });
  chk('a second earn on the same purchase is refused', 409, r.status);
  list = (await owner('GET', `/cashback/purchases${L}&date=${past}`)).json;
  chk('…and shows it already has an earn (not a use)', [true, false], ['has_earn', 'has_redeem'].map(k => list.find(p => p.id === oldBuy && p.entry_type === 'oneoff')[k]));
  const cashPast = bal(MTY, cash);
  r = await owner('POST', '/cashback', { location_id: MTY, account_id: heb, type: 'redeem', amount: 20, entry_type: 'oneoff', entry_id: oldBuy2, note: 'se olvidó en caja' });
  chk('forgotten redemption on a past purchase', 200, r.status);
  chk('…gives the payer back what the monedero covered', true, near(bal(MTY, cash), cashPast + 20));
  chk('…and the cost stays at full price', 300, q1('SELECT amount a FROM oneoff_costs WHERE id = ?', oldBuy2).a);
  chk('note kept', 'se olvidó en caja', q1(`SELECT note n FROM cashback_transactions WHERE entry_type='oneoff' AND entry_id = ?`, oldBuy2).n);
  r = await owner('POST', '/cashback', { location_id: MTY, account_id: heb, type: 'redeem', amount: bal(MTY, heb) + 1, date: past });
  chk('a past redemption still cannot exceed the balance', 400, r.status);
  r = await owner('POST', '/cashback', { location_id: MTY, account_id: heb, type: 'earn', amount: 7, date: addDays(today, 1) });
  chk('future date refused', 400, r.status);
  r = await owner('POST', '/cashback', { location_id: MTY, account_id: heb, type: 'earn', percent: 5, date: past });
  chk('a % without a purchase is refused', 400, r.status);
  const b0 = bal(MTY, heb);
  r = await owner('POST', '/cashback', { location_id: MTY, account_id: heb, type: 'earn', amount: 7, date: past, note: 'bono' });
  chk('unattached bonus on a past date', [200, past], [r.status, q1(`SELECT date d FROM cashback_transactions WHERE note = 'bono'`).d]);
  chk('…adds to the balance', true, near(bal(MTY, heb), b0 + 7));
  const bonusId = q1(`SELECT id FROM cashback_transactions WHERE note = 'bono'`).id;
  chk('deleting it works', 200, (await owner('DELETE', `/cashback/${bonusId}${L}`)).status);
  // spend the whole balance, then try to delete an earn that funded it
  await owner('POST', '/oneoff', { location_id: MTY, date: today, description: 'Todo', amount: bal(MTY, heb), invoiced: false, account_id: heb });
  const spentEarn = q1(`SELECT id FROM cashback_transactions WHERE entry_type='oneoff' AND entry_id = ?`, oldBuy).id;
  r = await owner('DELETE', `/cashback/${spentEarn}${L}`);
  chk('deleting an earn that was already spent is refused', [400, 1], [r.status, q1('SELECT COUNT(*) c FROM cashback_transactions WHERE id = ?', spentEarn).c]);
  const sp = calc.summary(MTY, past, past);
  chk('that day: purchases 800 at full price, 20 used = discount → costs 780', [800, 20, 780], [sp.costs.gross, sp.costs.cashbackUsed, sp.costs.total]);

  console.log('== one purchase can earn AND use cashback ==');
  // fresh monedero so the numbers are easy to follow
  r = await owner('POST', `/categories/accounts${L}`, { location_id: MTY, name: 'Costco Recompensas', type: 'cashback', issuer: 'Costco', cashback_rate: 2, opening_balance: 100 });
  const costco = r.json.id;
  const cashB = bal(MTY, cash);
  r = await owner('POST', '/oneoff', { location_id: MTY, date: today, description: 'Costco grande', amount: 1000, invoiced: false, account_id: cash,
    cashback: [{ type: 'redeem', account_id: costco, amount: 60 }, { type: 'earn', account_id: costco, percent: 2 }] });
  chk('earn + use on one ticket', 200, r.status);
  const big = r.json.id;
  chk('monedero: 100 − 60 used + 20 earned (2% of 1000)', 60, bal(MTY, costco));
  chk('cash paid only 940', true, near(bal(MTY, cash), cashB - 940));
  chk('cost still 1000', 1000, q1('SELECT amount a FROM oneoff_costs WHERE id = ?', big).a);
  let row = (await owner('GET', `/oneoff${L}&start=${today}&end=${today}`)).json.find(o => o.id === big);
  chk('list returns both lines', ['earn', 'redeem'], row.cashback.map(c => c.type).sort());
  r = await owner('POST', '/oneoff', { location_id: MTY, date: today, description: 'x', amount: 100, invoiced: false, account_id: cash,
    cashback: [{ type: 'earn', account_id: costco, amount: 1 }, { type: 'earn', account_id: costco, amount: 2 }] });
  chk('two earns on one purchase refused', 400, r.status);
  r = await owner('PUT', `/oneoff/${big}`, { location_id: MTY, amount: 2000 });
  chk('edit keeps both; the % follows the total', [60, 40], ['redeem', 'earn'].map(t =>
    q1(`SELECT amount a FROM cashback_transactions WHERE entry_type='oneoff' AND entry_id = ? AND type = ?`, big, t).a));
  r = await owner('PUT', `/oneoff/${big}`, { location_id: MTY, cashback: [{ type: 'earn', account_id: costco, percent: 2 }] });
  chk('dropping the use gives the 60 back (80 → 140)', [200, 140], [r.status, bal(MTY, costco)]);
  // after the fact: purchase already has an earn → add the forgotten use
  r = await owner('POST', '/cashback', { location_id: MTY, account_id: costco, type: 'redeem', amount: 30, entry_type: 'oneoff', entry_id: big });
  chk('forgotten use added to a purchase that already earned', [200, 2], [r.status,
    q1(`SELECT COUNT(*) c FROM cashback_transactions WHERE entry_type='oneoff' AND entry_id = ?`, big).c]);
  // compra with both
  const both = inv.saveCompra({ locationId: MTY, userId: 1, name: 'Diego' }, { client_uid: 'cb-both', account_id: cash,
    lineas: [{ insumo_id: q1(`SELECT id FROM insumos WHERE nombre='Pollo'`).id, cantidad: 2, total: 500 }],
    cashback: [{ type: 'earn', account_id: costco, percent: 2 }, { type: 'redeem', account_id: costco, amount: 50 }] });
  chk('compra with earn + use', [10, 50], ['earn', 'redeem'].map(t => both.compra.cashback.find(c => c.type === t).amount));
  // gerente tablet with both
  r = await tablet('POST', '/g/expenses', { amount: 300, account_id: cash,
    cashback: [{ type: 'earn', account_id: costco, amount: 6 }, { type: 'redeem', account_id: costco, amount: 20 }] }, A);
  chk('gerente expense with earn + use', [200, 2], [r.status, r.json.mine.find(x => x.id === r.json.id).cashback.length]);
  // /go with both
  r = await client()('POST', `${path}/submit`, { amount: 200, category: 'Otro gasto', note: 'go-both', location_id: MTY, account_id: cash,
    cashback: [{ type: 'earn', account_id: costco, amount: 4 }, { type: 'redeem', account_id: costco, amount: 10 }] });
  chk('/go with earn + use', [200, 2], [r.status, q1(`SELECT COUNT(*) c FROM cashback_transactions WHERE entry_id = (SELECT id FROM oneoff_costs WHERE description = 'go-both')`).c]);
  chk('ledger agrees', [], inv.ledgerDrift());

  console.log('== used cashback lowers that day\'s costs (its own line); earned does not ==');
  const D = addDays(today, -40);
  const cashT = q1(`SELECT id FROM accounts WHERE location_id = ? AND name = 'Cash'`, TRC).id;
  const bankT = q1(`SELECT id FROM accounts WHERE location_id = ? AND name = 'Bank 1'`, TRC).id;
  const LT = `?location=${TRC}`;
  const sor = (await owner('POST', `/categories/accounts${LT}`, { location_id: TRC, name: 'Soriana', type: 'cashback', opening_balance: 1000 })).json.id;
  const sor2 = (await owner('POST', `/categories/accounts${LT}`, { location_id: TRC, name: 'Soriana 2', type: 'cashback', opening_balance: 1000 })).json.id;
  await owner('POST', '/oneoff', { location_id: TRC, date: D, description: 'A earn', amount: 1000, invoiced: false, account_id: cashT,
    cashback: { type: 'earn', account_id: sor, amount: 50 } });                                         // used 0
  await owner('POST', '/oneoff', { location_id: TRC, date: D, description: 'B redeem', amount: 400, invoiced: true, account_id: bankT,
    cashback: { type: 'redeem', account_id: sor, amount: 100 } });                                      // used 100
  await owner('POST', '/oneoff', { location_id: TRC, date: D, description: 'C all monedero', amount: 150, invoiced: false, account_id: sor }); // used 150
  await owner('POST', '/cashback', { location_id: TRC, account_id: sor, type: 'redeem', amount: 30, date: D, note: 'corrección' });      // used 0 (no purchase)
  const catT = q1('SELECT id FROM variable_cost_categories WHERE location_id = ? ORDER BY position LIMIT 1', TRC).id;
  r = await owner('PUT', '/costs/day', { location_id: TRC, date: D, rows: [{ category_id: catT, amount: 80, invoiced: false, account_id: sor }] }); // used 80
  chk('daily cost paid from a monedero', 200, r.status);
  inv.saveCompra({ locationId: TRC, userId: 1, name: 'Diego' }, { client_uid: 'cb-trc', account_id: sor, fecha: D,
    lineas: [{ insumo_id: q1(`SELECT id FROM insumos WHERE nombre='Pollo'`).id, cantidad: 1, total: 300 }],
    cashback: { type: 'redeem', account_id: sor2, amount: 50 } });                                     // used 250 + 50 = 300, not 350
  const sd = calc.summary(TRC, D, D);
  chk('gross = every purchase at full price', 1930, Math.round(sd.costs.gross * 100) / 100);
  chk('cashback used = 100 + 150 + 80 + 300 (earn and the correction excluded)', 630, Math.round(sd.costs.cashbackUsed * 100) / 100);
  chk('costs = gross − cashback used', 1300, Math.round(sd.costs.total * 100) / 100);
  chk('profit goes up by exactly the cashback used', true, near(sd.profit, -1300));
  chk('categories stay at full price (food etc. not discounted)', true, near(sd.costs.variable + sd.costs.oneoff, 1930));
  chk('invoiced split is of the purchases at full price', true, near(sd.invoiced.total + sd.invoiced.notInvoiced, 1930));
  const tr = calc.trend(TRC, D, 1);
  chk('daily trend shows the same discounted day', true, near(tr[tr.length - 1].costs, 1300));
  chk('period total = sum of its days', true, calc.verifyPeriodConsistency(TRC, addDays(D, -2), addDays(D, 2)).ok);
  const be = calc.breakEven(TRC, D, D, sd);
  chk('break-even works from the discounted costs', true, near(be.spentExCommissions, 1300));
  const vT = calc.accountsView(TRC, D, D);
  chk('accounts still tie out (they move the full price)', true,
    near(vT.accounts.reduce((s2, a) => s2 + a.moneyOut, 0) + vT.unassigned.moneyOut, vT.totals.costs));
  r = (await owner('GET', `/dashboard${LT}&granularity=day&date=${D}`)).json;
  chk('dashboard reports the same profit', true, near(r.current.profit, -1300));

  console.log('== sales land in each channel\'s default account ==');
  const cats0 = (await owner('GET', `/categories${L}`)).json;
  const efe = cats0.revenue.find(c => c.name === 'Efectivo en tienda').id;
  const tar = cats0.revenue.find(c => c.name === 'Tarjeta en tienda').id;
  const uber = cats0.revenue.find(c => /Uber Eats/.test(c.name)).id;
  chk('a card can\'t be a sales default', 400, (await owner('PUT', `/categories/revenue/${tar}${L}`, { location_id: MTY, default_account_id: banorte })).status);
  await owner('PUT', `/categories/revenue/${efe}${L}`, { location_id: MTY, default_account_id: cash });
  await owner('PUT', `/categories/revenue/${tar}${L}`, { location_id: MTY, default_account_id: bank });
  chk('defaults saved', [cash, bank], [efe, tar].map(id => q1('SELECT default_account_id a FROM revenue_categories WHERE id = ?', id).a));
  const SD = addDays(today, -3);
  await owner('PUT', '/revenue', { location_id: MTY, date: SD, items: [{ category_id: efe, amount: 1000 }, { category_id: tar, amount: 2000 }, { category_id: uber, amount: 500 }], accounts: [] });
  const split = acc => (q1(`SELECT amount a FROM revenue_account_items rai JOIN revenue_entries re ON re.id = rai.entry_id
    WHERE re.location_id = ? AND re.date = ? AND rai.account_id = ?`, MTY, SD, acc) || {}).a || 0;
  chk('no split typed → cash 1000, bank 2000; Uber (no default) unassigned', [1000, 2000, 500],
    [split(cash), split(bank), calc.accountsView(MTY, SD, SD).unassigned.moneyIn]);
  await owner('PUT', '/revenue', { location_id: MTY, date: SD, items: [{ category_id: efe, amount: 1000 }, { category_id: tar, amount: 2000 }],
    accounts: [{ account_id: bank, amount: 3000 }] });
  chk('a split typed by hand always wins', [0, 3000], [split(cash), split(bank)]);
  // PideDirecto: a store card order follows the channel default (it used to land nowhere)
  const pd = require('../src/integrations/pidedirecto');
  const PD = addDays(today, -4);
  db.prepare(`INSERT INTO pd_orders (order_id, location_id, date, channel, payment_method, amount, status, source) VALUES
    ('t-1', ?, ?, 'PIDEDIRECTOPOS', 'CARD', 300, 'COMPLETE', 'test'), ('t-2', ?, ?, 'PIDEDIRECTOPOS', 'CASH', 200, 'COMPLETE', 'test'),
    ('t-3', ?, ?, 'UBER_EATS', 'CARD', 400, 'COMPLETE', 'test')`).run(MTY, PD, MTY, PD, MTY, PD);
  pd.rebuildDay(MTY, PD);
  const splitPD = acc => (q1(`SELECT amount a FROM revenue_account_items rai JOIN revenue_entries re ON re.id = rai.entry_id
    WHERE re.location_id = ? AND re.date = ? AND rai.account_id = ?`, MTY, PD, acc) || {}).a || 0;
  const delivery = q1(`SELECT id FROM accounts WHERE location_id = ? AND name = 'Delivery apps'`, MTY).id;
  chk('PideDirecto: card → Bank 1 (default), cash → Cash (default), Uber → Delivery apps (as before)', [300, 200, 400],
    [splitPD(bank), splitPD(cash), splitPD(delivery)]);

  console.log('== POS payment methods → my sales channels, incoming orders only ==');
  const OLD = addDays(today, -20), NEW = addDays(today, -1);
  // an order already in the ledger before any mapping: the rules don't know PAYMENT_TERMINAL
  pd.upsertOrder(MTY, { orderId: 'old-term', date: OLD, channel: 'PIDEDIRECTOPOS', paymentMethod: 'PAYMENT_TERMINAL', amount: 250, status: 'COMPLETE' }, 'test');
  pd.rebuildDay(MTY, OLD);
  const dayTotalOn = (d, cat) => (q1(`SELECT ri.amount a FROM revenue_items ri JOIN revenue_entries re ON re.id = ri.entry_id
    WHERE re.location_id = ? AND re.date = ? AND ri.category_id = ?`, MTY, d, cat) || {}).a || 0;
  let pm = (await owner('GET', `/webhooks/pd-payments${L}`)).json;
  const term = pm.methods.find(m => m.channel === 'PIDEDIRECTOPOS' && m.payment_method === 'PAYMENT_TERMINAL');
  chk('the search finds the method and says the rules leave it unclassified', [1, 250, null], [term.orders, term.total, term.builtin]);
  chk('…and reports which dates the data covers', true, !!pm.dataFrom && pm.dataTo >= pm.dataFrom);
  chk('a channel from another sucursal is refused', 400, (await owner('PUT', `/webhooks/pd-payments${L}`, { location_id: MTY,
    rows: [{ channel: 'PIDEDIRECTOPOS', payment_method: 'PAYMENT_TERMINAL', category_id: q1('SELECT id FROM revenue_categories WHERE location_id = ? LIMIT 1', TRC).id }] })).status);
  r = await owner('PUT', `/webhooks/pd-payments${L}`, { location_id: MTY, rows: [{ channel: 'PIDEDIRECTOPOS', payment_method: 'PAYMENT_TERMINAL', category_id: tar }] });
  chk('mapping saved', [200, tar], [r.status, r.json.methods.find(m => m.payment_method === 'PAYMENT_TERMINAL').mapped]);
  pd.rebuildDay(MTY, OLD);
  chk('the old order is NOT moved by the new mapping (day rebuilt)', 0, dayTotalOn(OLD, tar));
  pd.upsertOrder(MTY, { orderId: 'old-term', date: OLD, channel: 'PIDEDIRECTOPOS', paymentMethod: 'PAYMENT_TERMINAL', amount: 250, status: 'COMPLETE' }, 'backfill');
  pd.rebuildDay(MTY, OLD);
  chk('…not even when it is fetched again by reconciliation', 0, dayTotalOn(OLD, tar));
  pd.upsertOrder(MTY, { orderId: 'new-term', date: NEW, channel: 'PIDEDIRECTOPOS', paymentMethod: 'PAYMENT_TERMINAL', amount: 400, status: 'COMPLETE' }, 'webhook');
  pd.rebuildDay(MTY, NEW);
  chk('a new order follows the mapping → Tarjeta en tienda', 400, dayTotalOn(NEW, tar));
  chk('…and lands in that channel\'s default account (Bank 1)', 400, (q1(`SELECT rai.amount a FROM revenue_account_items rai JOIN revenue_entries re ON re.id = rai.entry_id
    WHERE re.location_id = ? AND re.date = ? AND rai.account_id = ?`, MTY, NEW, bank) || {}).a || 0);
  // details pending: payment method unknown at first, known later → still an incoming order
  pd.upsertOrder(MTY, { orderId: 'late-pay', date: NEW, channel: 'PIDEDIRECTOPOS', paymentMethod: null, amount: 0, status: 'COMPLETE' }, 'webhook');
  pd.upsertOrder(MTY, { orderId: 'late-pay', date: NEW, channel: 'PIDEDIRECTOPOS', paymentMethod: 'PAYMENT_TERMINAL', amount: 100, status: 'COMPLETE' }, 'webhook');
  pd.rebuildDay(MTY, NEW);
  chk('an order whose payment method arrives later is mapped too', 500, dayTotalOn(NEW, tar));
  // changing the mapping later doesn't move orders already in
  await owner('PUT', `/webhooks/pd-payments${L}`, { location_id: MTY, rows: [{ channel: 'PIDEDIRECTOPOS', payment_method: 'PAYMENT_TERMINAL', category_id: efe }] });
  pd.rebuildDay(MTY, NEW);
  chk('re-mapping later keeps orders already in where they were', [500, 0], [dayTotalOn(NEW, tar), dayTotalOn(NEW, efe)]);
  await owner('PUT', `/webhooks/pd-payments${L}`, { location_id: MTY, rows: [{ channel: 'PIDEDIRECTOPOS', payment_method: 'PAYMENT_TERMINAL', category_id: null }] });
  chk('clearing a mapping removes it', 0, q1('SELECT COUNT(*) c FROM pd_payment_map WHERE location_id = ?', MTY).c);

  console.log('== por pagar: costs add up, "Pagar" pays them, profit unchanged by paying ==');
  r = await owner('POST', `/categories/accounts${L}`, { location_id: MTY, name: 'Nómina por pagar', type: 'payable', issuer: 'Equipo', opening_balance: 500 });
  const nom = r.json.id;
  chk('owed right now stored as debt', -500, q1('SELECT opening_balance b FROM accounts WHERE id = ?', nom).b);
  const recCat = cats0.recurring.find(c => /Salaries/.test(c.name)).id;
  const PS = addDays(today, -9);
  r = await owner('POST', '/recurring', { location_id: MTY, category_id: recCat, description: 'Sueldos base', amount: 7000, frequency: 'weekly', start_date: PS, account_id: nom });
  chk('recurring salaries tagged to por pagar', 200, r.status);
  const owed = () => cards.payableStatus(q1('SELECT * FROM accounts WHERE id = ?', nom)).owed;
  chk('owed = 500 + 10 days × 1000', 10500, Math.round(owed()));
  const profitBefore = calc.summary(MTY, today, today).profit;
  const bankBefore = bal(MTY, bank);
  r = await owner('POST', '/transfers', { location_id: MTY, date: today, from_account_id: bank, to_account_id: nom, amount: 10500, note: 'Pago' });
  chk('"Pagar" (transfer from the bank) clears it', [200, 0], [r.status, Math.round(owed())]);
  chk('…the bank went down by the payment', true, near(bal(MTY, bank), bankBefore - 10500));
  chk('…and profit did not move', true, near(calc.summary(MTY, today, today).profit, profitBefore));
  const opt = (await owner('GET', `/accounts/options${L}`)).json;
  chk('selectors group it as "Por pagar"', true, opt.groups.some(g => g.type === 'payable' && g.accounts.some(a => a.id === nom)));

  console.log('== team schedule payroll accrues into a por pagar account ==');
  chk('only a por pagar account can take it', 400, (await owner('PUT', `/accounts/labor${L}`, { location_id: MTY, account_id: cash })).status);
  chk('set', 200, (await owner('PUT', `/accounts/labor${L}`, { location_id: MTY, account_id: nom })).status);
  const emp = (await owner('POST', `/employees${L}`, { location_id: MTY, name: 'Ana', pay_type: 'hourly', rate: 65, start_date: '2025-01-01' })).json.id;
  const turn = (await owner('POST', `/schedule/turns${L}`, { location_id: MTY, date: today, label: 'Mañana', start_min: 540, end_min: 1020 })).json.id;
  await owner('POST', `/schedule/turns/${turn}/assign${L}`, { location_id: MTY, employee_id: emp });
  chk('an 8 h shift (520) is now owed', 520, Math.round(owed()));
  const vL = calc.accountsView(MTY, today, today);
  const trOut = 1500 + 10500;   // card payment + salaries payment, both today, both out of Bank 1
  chk('accounts still tie out with costs (payroll counted once)', true,
    near(vL.accounts.reduce((s2, a) => s2 + a.moneyOut, 0) - trOut + vL.unassigned.moneyOut, vL.totals.costs));
  chk('settings report where payroll accrues', nom, (await owner('GET', `/categories${L}`)).json.labor_account_id);
  await owner('DELETE', `/categories/accounts/${nom}${L}`);
  chk('archiving that account stops the accrual', null, q1('SELECT labor_account_id l FROM locations WHERE id = ?', MTY).l);

  console.log('== accounts page carries card status ==');
  const v = (await owner('GET', `/accounts-view${L}&granularity=day`)).json;
  chk('cards listed with their status', ['Banorte Oro', 'BBVA Azul', 'HEB Monedero', 'Costco Recompensas'], v.cards.filter(c => c.type !== 'payable').map(c => c.name));
  chk('cashback moves listed', true, v.cashbackMoves.length > 0);
  chk('an account with history is archived, not deleted', true, (await owner('DELETE', `/categories/accounts/${heb}${L}`)).json.archived);

  console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL ACCOUNTS TESTS PASSED');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
