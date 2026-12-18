// Preparación: the list from the menu, marks from the tablet (PIN, offline,
// no duplicates, undo kept in history), cutoffs → late, owner status page and
// history, per-sucursal isolation, money untouched.
// Run: node scripts/prep-tests.js   (boots the real server on a temp db)
process.env.DATA_DIR = process.env.DATA_DIR || '/tmp/aldia-prep-tests';
process.env.PORT = process.env.PORT || '4621';
delete process.env.SETUP_CODE;
require('node:fs').rmSync(process.env.DATA_DIR, { recursive: true, force: true });
const { db } = require('../src/db');
require('../server.js');
const calc = require('../src/calc');
const prep = require('../src/prep/core');
const { todayStr, addDays } = require('../src/lib/dates');
const B = `http://127.0.0.1:${process.env.PORT}/api`;

let failures = 0;
function chk(label, expected, actual) {
  const ok = JSON.stringify(expected) === JSON.stringify(actual);
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}: ${label}${ok ? '' : `  (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`);
  if (!ok) failures++;
}
function client() {
  const jar = {};
  return async (method, path, body, headers = {}) => {
    const res = await fetch(B + path, { method,
      headers: { 'Content-Type': 'application/json', Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), ...headers },
      body: body ? JSON.stringify(body) : undefined });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';'); const i = kv.indexOf('=');
      if (kv.slice(i + 1)) jar[kv.slice(0, i)] = kv.slice(i + 1); else delete jar[kv.slice(0, i)];
    }
    let json = null; try { json = await res.json(); } catch { /* empty */ }
    return { status: res.status, json };
  };
}
const q1 = (sql, ...a) => db.prepare(sql).get(...a);

(async () => {
  await new Promise(r => setTimeout(r, 400));
  const owner = client();
  await owner('POST', '/setup', { name: 'Diego', email: 'd@t.mx', password: 'password123', locationName: 'Bugo MTY' });
  await owner('POST', '/locations', { name: 'Bugo TRC' });
  const [MTY, TRC] = db.prepare('SELECT id FROM locations ORDER BY id').all().map(r => r.id);
  await owner('POST', '/gerente-admin/gerentes', { name: 'Ana', pin: '1234', location_ids: [MTY] });
  await owner('POST', '/gerente-admin/gerentes', { name: 'Caro', pin: '5678', location_ids: [TRC] });
  const sumBefore = JSON.stringify(calc.summary(MTY, addDays(todayStr(), -7), todayStr()));
  const costsBefore = q1('SELECT COUNT(*) c FROM oneoff_costs').c;

  console.log('== the list, from the menu ==');
  const all = prep.items();
  const by = g => all.filter(i => i.grupo === g).map(i => i.nombre);
  chk('36 items', 36, all.length);
  chk('groups in order', ['Tortillas', 'Bases', 'Proteínas', 'Toppings', 'Salsas', 'Bebidas'], [...new Set(all.map(i => i.grupo))]);
  chk('tortillas', ['Tortilla Harina', 'Tortilla Integral', 'Tortilla Chipotle'], by('Tortillas'));
  chk('bases', ['Frijol Negro', 'Arroz Límon', 'Fideo Seco', 'Lechuga'], by('Bases'));
  chk('proteínas', ['Pollo güero', 'Champiyaki', 'Carne Asada'], by('Proteínas'));
  chk('18 toppings', 18, by('Toppings').length);
  chk('6 salsas', 6, by('Salsas').length);
  chk('bebidas: no Coca / Agua', ['Lemon go', 'Tea go'], by('Bebidas'));
  chk('seeding again adds nothing', 0, prep.seedIfEmpty());

  console.log('== tablet: needs the PIN ==');
  const tab = client();
  await tab('POST', '/login', { email: 'd@t.mx', password: 'password123' });
  await tab('POST', '/gerente-admin/tablets/register', { location_id: MTY, name: 'Cocina' });
  await tab('POST', '/logout');
  chk('no PIN, no board', 401, (await tab('GET', '/g/prep')).status);
  const G = { 'X-Gerente': (await tab('POST', '/g/pin', { pin: '1234' })).json.token };
  let r = await tab('GET', '/g/prep', null, G);
  chk('board: 0 of 36', [36, 0], [r.json.total, r.json.listos]);
  chk('3 rondas by default: 12:00, 16:00, 19:00', ['12:00', '16:00', '19:00'], r.json.rondas.map(x => x.hasta));
  const pollo = all.find(i => i.nombre === 'Pollo güero').id, frijol = all.find(i => i.nombre === 'Frijol Negro').id,
    crema = all.find(i => i.nombre === 'Crema').id;

  console.log('== marking ==');
  const now = new Date().toISOString();
  const date = prep.businessDate();
  r = await tab('POST', '/g/prep/marks', { device_now: now, marks: [
    { client_uid: 'a1', item_id: pollo, done: true, date, device_ts: now },
    { client_uid: 'a2', item_id: frijol, done: true, date, device_ts: now }] }, G);
  chk('2 saved', [2, 0, 2], [r.json.saved, r.json.duplicates, r.json.board.listos]);
  const p = r.json.board.items.find(i => i.id === pollo);
  chk('who + when on the board', ['Ana', true], [p.quien, !!p.at]);
  r = await tab('POST', '/g/prep/marks', { device_now: now, marks: [{ client_uid: 'a1', item_id: pollo, done: true, date, device_ts: now }] }, G);
  chk('same tap uploaded twice = one row', [0, 1, 2], [r.json.saved, r.json.duplicates, q1('SELECT COUNT(*) c FROM prep_marks').c]);
  r = await tab('POST', '/g/prep/marks', { device_now: new Date().toISOString(), marks: [{ client_uid: 'a3', item_id: frijol, done: false, date, device_ts: new Date().toISOString() }] }, G);
  chk('undo → not done, but kept in history', [1, 3], [r.json.board.listos, q1('SELECT COUNT(*) c FROM prep_marks').c]);
  // offline: tapped 40 min ago on a tablet whose clock runs 10 min fast
  const fast = 10 * 60e3, tapped = Date.now() - 40 * 60e3;
  await tab('POST', '/g/prep/marks', { device_now: new Date(Date.now() + fast).toISOString(),
    marks: [{ client_uid: 'a4', item_id: crema, done: true, date, device_ts: new Date(tapped + fast).toISOString() }] }, G);
  const row = q1(`SELECT marked_at, offline FROM prep_marks WHERE client_uid = 'a4'`);
  chk('offline tap keeps its real time (clock drift corrected)', [1, true],
    [row.offline, Math.abs(Date.parse(row.marked_at.replace(' ', 'T') + 'Z') - tapped) < 5000]);
  chk('a future date is ignored', 0, (await tab('POST', '/g/prep/marks', { marks: [{ client_uid: 'f', item_id: pollo, done: true, date: addDays(date, 2) }] }, G)).json.saved);
  chk('a 3-day-old date is ignored', 0, (await tab('POST', '/g/prep/marks', { marks: [{ client_uid: 'g', item_id: pollo, done: true, date: addDays(date, -3) }] }, G)).json.saved);

  console.log('== 3 rondas a day ==');
  const put = horas => owner('PUT', '/prep/rondas', { location_id: MTY, horas });
  chk('bad time refused', 400, (await put(['25:00', '16:00', '19:00'])).status);
  chk('before 5 am refused', 400, (await put(['04:30', '16:00', '19:00'])).status);
  chk('must go in order', 400, (await put(['12:00', '11:00', '19:00'])).status);
  chk('other owner\'s sucursal refused', 403, (await owner('PUT', '/prep/rondas', { location_id: 999, horas: ['12:00', '16:00', '19:00'] })).status);
  r = await put(['05:00', '05:01', '23:59']);
  chk('saved', [200, ['05:00', '05:01', '23:59']], [r.status, r.json.map(x => x.hasta)]);
  chk('TRC keeps the defaults', ['12:00', '16:00', '19:00'], prep.rondas(TRC).map(x => x.hasta));
  const tt = () => new Date().toISOString();
  await tab('POST', '/g/prep/marks', { device_now: tt(), marks: [
    { client_uid: 'R1a', item_id: pollo, done: true, date, device_ts: tt(), ronda: 1, review: { sabor: 4, olfato: 4, textura: 4, apariencia: 4 } },
    { client_uid: 'R3a', item_id: crema, done: true, date, device_ts: tt(), ronda: 3, review: { sabor: 3, olfato: 3, textura: 3, apariencia: 3 } }] }, G);
  const late = (await tab('GET', '/g/prep', null, G)).json;
  const pastFive = Date.now() >= prep.cutoffMs(date, '05:01');
  const R = n => late.rondas[n - 1];
  chk('current ronda = 3 (the others already closed)', pastFive ? 3 : late.current, late.current);
  chk('ronda 1: pollo probado, everything else late', [true, pastFive ? 35 : 0], [R(1).items.find(i => i.id === pollo).done, R(1).atrasados]);
  chk('each ronda is separate: pollo is NOT done in ronda 3, crema is', [false, true],
    [R(3).items.find(i => i.id === pollo).done, R(3).items.find(i => i.id === crema).done]);
  chk('ronda 3 (until 23:59) is not late yet', 0, R(3).atrasados);
  chk('top-level items = current ronda (older screens)', R(late.current).listos, late.listos);
  chk('ronda stored on the mark and the review', [1, 1],
    [q1(`SELECT ronda r FROM prep_marks WHERE client_uid = 'R1a:m'`).r, q1(`SELECT ronda r FROM prep_reviews WHERE client_uid = 'R1a'`).r]);
  await tab('POST', '/g/prep/marks', { device_now: tt(), marks: [{ client_uid: 'R0', item_id: frijol, done: true, date, device_ts: tt(), review: { sabor: 4, olfato: 4, textura: 4, apariencia: 4 } }] }, G);
  chk('a tap without ronda lands in the ronda of its time', prep.rondaAt(MTY, date, Date.now()), q1(`SELECT ronda r FROM prep_marks WHERE client_uid = 'R0:m'`).r);
  await put(['12:00', '16:00', '19:00']);

  console.log('== owner: status page, history ==');
  r = await owner('GET', '/prep/status?location=all');
  const mty = r.json.sucursales.find(s => s.id === MTY), trc = r.json.sucursales.find(s => s.id === TRC);
  chk('both sucursales', [2, 2, 0], [r.json.sucursales.length, mty.listos, trc.listos]);
  chk('late count matches the tablet', (await tab('GET', '/g/prep', null, G)).json.atrasados, mty.atrasados);
  r = await owner('GET', `/prep/history?location=${MTY}`);
  chk('history: every tap, newest first, with who', [7, 'Ana'], [r.json.rows.length, r.json.rows[0].quien]);
  chk('undo is in it', 1, r.json.rows.filter(x => !x.done).length);
  chk('filter by group', 2, (await owner('GET', `/prep/history?location=${MTY}&grupo=Bases`)).json.rows.filter(x => x.done).length);
  chk('TRC history empty', 0, (await owner('GET', `/prep/history?location=${TRC}`)).json.rows.length);

  console.log('== TRC tablet only sees TRC ==');
  const tab2 = client();
  await tab2('POST', '/login', { email: 'd@t.mx', password: 'password123' });
  await tab2('POST', '/gerente-admin/tablets/register', { location_id: TRC, name: 'TRC' });
  await tab2('POST', '/logout');
  chk('Ana\'s PIN doesn\'t work at TRC', 401, (await tab2('POST', '/g/pin', { pin: '1234' })).status);
  const G2 = { 'X-Gerente': (await tab2('POST', '/g/pin', { pin: '5678' })).json.token };
  chk('TRC board fresh', 0, (await tab2('GET', '/g/prep', null, G2)).json.listos);

  console.log('== list edits ==');
  r = await owner('POST', '/prep/items', { nombre: 'Salsa verde', grupo: 'Salsas' });
  chk('add', [200, 'Salsas'], [r.status, r.json.grupo]);
  chk('bad group refused', 400, (await owner('POST', '/prep/items', { nombre: 'X', grupo: 'Postres' })).status);
  await owner('PUT', `/prep/items/${r.json.id}`, { activo: false });
  chk('hidden items leave the board', 36, (await tab('GET', '/g/prep', null, G)).json.total);

  console.log('== quality review → listo, or thrown out ==');
  const guaca = all.find(i => i.nombre === 'Guacamole').id, pico = all.find(i => i.nombre === 'Pico de gallo').id;
  const good = { sabor: 3, olfato: 4, textura: 2, apariencia: 3 };
  const t = () => new Date().toISOString();
  r = await tab('POST', '/g/prep/marks', { device_now: t(), marks: [{ client_uid: 'r1', item_id: pico, done: true, date, device_ts: t(), review: good }] }, G);
  chk('good review → listo', [1, true], [r.json.saved, r.json.board.items.find(i => i.id === pico).done]);
  chk('review stored with its scores', ['listo', 2], Object.values(q1(`SELECT resultado, textura FROM prep_reviews WHERE client_uid = 'r1'`)));
  chk('incomplete review skipped, nothing stored', [0, 1, 0], await (async () => {
    const x = (await tab('POST', '/g/prep/marks', { marks: [{ client_uid: 'r2', item_id: guaca, done: true, date, device_ts: t(), review: { ...good, olfato: null } }] }, G)).json;
    return [x.saved, x.rejected, q1(`SELECT COUNT(*) c FROM prep_reviews WHERE client_uid = 'r2'`).c]; })());
  chk('bad without how much → skipped', 1, (await tab('POST', '/g/prep/marks', { marks: [{ client_uid: 'r3', item_id: guaca, done: true, date, device_ts: t(), review: { ...good, olfato: 1 } }] }, G)).json.rejected);
  r = await tab('POST', '/g/prep/marks', { device_now: t(), marks: [{ client_uid: 'r4', item_id: guaca, done: true, date, device_ts: t(), review: { ...good, olfato: 1, apariencia: 1, fraccion: 0.75 } }] }, G);
  const gi = r.json.board.items.find(i => i.id === guaca);
  chk('bad → thrown, item NOT listo, board says so', [false, 0.75], [gi.done, gi.tirado && gi.tirado.fraccion]);
  chk('waste row with the fraction', [0.75, 'tirado'], [q1('SELECT fraccion f FROM prep_waste').f, q1(`SELECT resultado r FROM prep_reviews WHERE client_uid = 'r4'`).r]);
  chk('same thrown upload twice = one waste row', [1, 1], await (async () => {
    const x = (await tab('POST', '/g/prep/marks', { marks: [{ client_uid: 'r4', item_id: guaca, done: true, date, device_ts: t(), review: { ...good, olfato: 1, fraccion: 0.75 } }] }, G)).json;
    return [x.duplicates, q1('SELECT COUNT(*) c FROM prep_waste').c]; })());
  r = await tab('POST', '/g/prep/marks', { device_now: t(), marks: [{ client_uid: 'r5', item_id: guaca, done: true, date, device_ts: t(), review: good }] }, G);
  const g2 = r.json.board.items.find(i => i.id === guaca);
  chk('new batch passes → listo, "tirado" note gone', [true, null], [g2.done, g2.tirado]);
  await tab('POST', '/g/prep/marks', { device_now: t(), marks: [{ client_uid: 'r6', item_id: pico, done: true, date, device_ts: t(), review: { ...good, textura: 1, fraccion: 1 } }] }, G);
  r = await owner('GET', `/prep/merma?location=${MTY}`);
  chk('merma: 2 throws, 1.75 insertos', [2, 1.75], [r.json.rows.length, r.json.porItem.reduce((s2, x) => s2 + x.insertos, 0)]);
  chk('merma: what went wrong (4 aspects, no Sazón)', { Sabor: 0, Olfato: 1, Textura: 1, Apariencia: 1 }, r.json.porAspecto);
  chk('merma: biggest first', ['Pico de gallo', 'Guacamole'], r.json.porItem.map(x => x.item));
  chk('TRC merma empty', 0, (await owner('GET', `/prep/merma?location=${TRC}`)).json.rows.length);
  r = await owner('GET', `/prep/history?location=${MTY}`);
  chk('history shows the scores next to the listo', 3, r.json.rows.find(x => x.item === 'Pico de gallo' && x.done).sabor);

  console.log('== Logs sections: every admin user (managers: own sucursales only) ==');
  const mgrRes = await owner('POST', '/users', { email: 'm@t.mx', name: 'Mara', password: 'password123', locationIds: [MTY] });
  chk('manager created', 200, mgrRes.status);
  const mgr = client();
  chk('manager login', 200, (await mgr('POST', '/login', { email: 'm@t.mx', password: 'password123' })).status);
  r = await mgr('GET', '/prep/status?location=all');
  chk('SOTA status: only MTY', [MTY], r.json.sucursales.map(x => x.id));
  chk('SOTA history TRC refused (empty)', 0, (await mgr('GET', `/prep/history?location=${TRC}`)).json.rows.length);
  chk('SOTA rondas TRC refused', 403, (await mgr('PUT', '/prep/rondas', { location_id: TRC, horas: ['12:00', '16:00', '19:00'] })).status);
  chk('SOTA merma MTY ok', 200, (await mgr('GET', `/prep/merma?location=${MTY}`)).status);
  chk('Inventario niveles MTY ok, TRC refused', [200, 403],
    [(await mgr('GET', `/inventario/niveles?location=${MTY}`)).status, (await mgr('GET', `/inventario/niveles?location=${TRC}`)).status]);
  chk('Inventario catalog ok', 200, (await mgr('GET', '/inventario/insumos')).status);
  r = await mgr('GET', '/gerente-admin/gerentes');
  chk('gerentes: only MTY ones', ['Ana'], r.json.map(g => g.name));
  const caroId = q1(`SELECT id FROM gerentes WHERE name = 'Caro'`).id, anaId = q1(`SELECT id FROM gerentes WHERE name = 'Ana'`).id;
  chk('cannot edit a TRC gerente', 404, (await mgr('PUT', `/gerente-admin/gerentes/${caroId}`, { name: 'X' })).status);
  await owner('PUT', `/gerente-admin/gerentes/${anaId}`, { location_ids: [MTY, TRC] });
  await mgr('PUT', `/gerente-admin/gerentes/${anaId}`, { location_ids: [MTY], name: 'Ana López' });
  chk('editing a shared gerente keeps the sucursal the manager can\'t see', [MTY, TRC].sort(),
    db.prepare('SELECT location_id l FROM gerente_locations WHERE gerente_id = ? ORDER BY l').all(anaId).map(x => x.l));
  chk('tablets: only MTY', [MTY], [...new Set((await mgr('GET', '/gerente-admin/tablets')).json.map(t => t.location_id))]);
  chk('apertura/cierre history TRC: empty', 0, (await mgr('GET', `/gerente-admin/history?location=${TRC}`)).json.length || 0);
  chk('cost charts stay owner-only', 403, (await mgr('GET', `/costs/composition?location=${MTY}&days=7`)).status);
  chk('other owner-only areas unchanged (users list)', 403, (await mgr('GET', '/users')).status);

  console.log('== money and home untouched ==');
  chk('no cost rows', costsBefore, q1('SELECT COUNT(*) c FROM oneoff_costs').c);
  chk('calc.summary identical', sumBefore, JSON.stringify(calc.summary(MTY, addDays(todayStr(), -7), todayStr())));
  const dash = await owner('GET', `/dashboard?location=${MTY}`);
  chk('home dashboard carries nothing about prep', false, /prep|tarde|Preparaci/i.test(JSON.stringify(dash.json)));

  console.log(failures ? `\n${failures} PREP TEST(S) FAILED` : '\nALL PREP TESTS PASSED');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
