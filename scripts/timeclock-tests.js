// Checador: employee PINs, entrada/salida toggle, offline marks with a wrong
// tablet clock, corrections that never overwrite, the inspector report.
// Run: node scripts/timeclock-tests.js   (boots the real server on a temp db)
process.env.DATA_DIR = process.env.DATA_DIR || '/tmp/aldia-timeclock-tests';
process.env.PORT = process.env.PORT || '4617';
delete process.env.SETUP_CODE;
require('node:fs').rmSync(process.env.DATA_DIR, { recursive: true, force: true });
const { db } = require('../src/db');
require('../server.js');
const calc = require('../src/calc');
const tc = require('../src/timeclock/core');
const { todayStr } = require('../src/lib/dates');
const B = `http://127.0.0.1:${process.env.PORT}/api`;

let failures = 0;
function chk(label, expected, actual) {
  const ok = JSON.stringify(expected) === JSON.stringify(actual);
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}: ${label}${ok ? '' : `  (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`);
  if (!ok) failures++;
}
function client() {
  const jar = {};
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(B + path, { method,
      headers: { 'Content-Type': 'application/json', Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), ...headers },
      body: body ? JSON.stringify(body) : undefined });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';'); const i = kv.indexOf('=');
      if (kv.slice(i + 1)) jar[kv.slice(0, i)] = kv.slice(i + 1); else delete jar[kv.slice(0, i)];
    }
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* csv */ }
    return { status: res.status, json, text };
  };
  return call;
}
const q1 = (sql, ...a) => db.prepare(sql).get(...a);
const near = (isoA, msB, tolMs = 5000) => Math.abs(Date.parse(isoA) - msB) < tolMs;

(async () => {
  await new Promise(r => setTimeout(r, 400));
  const owner = client();
  await owner('POST', '/setup', { name: 'Diego', email: 'd@t.mx', password: 'password123', locationName: 'Bugo MTY' });
  await owner('POST', '/locations', { name: 'Bugo TRC' });
  const [MTY, TRC] = db.prepare('SELECT id FROM locations ORDER BY id').all().map(r => r.id);
  const L = `?location=${MTY}`;
  const emp = async (name, loc) => (await owner('POST', `/employees?location=${loc}`, { location_id: loc, name, pay_type: 'hourly', rate: 60, start_date: '2025-01-01' })).json.id;
  const ana = await emp('Ana López', MTY), beto = await emp('Beto', MTY), dani = await emp('Dani', MTY), caro = await emp('Caro', TRC);
  const sumBefore = calc.summary(MTY, todayStr(), todayStr()).costs.total;

  console.log('== PINs: 4 digits, unique per sucursal, never sent to the browser ==');
  chk('set Ana 1111', 200, (await owner('PUT', `/employees/${ana}/pin${L}`, { location_id: MTY, pin: '1111' })).status);
  chk('not 4 digits refused', 400, (await owner('PUT', `/employees/${beto}/pin${L}`, { location_id: MTY, pin: '12a4' })).status);
  chk('same PIN in the same sucursal refused', 400, (await owner('PUT', `/employees/${beto}/pin${L}`, { location_id: MTY, pin: '1111' })).status);
  await owner('PUT', `/employees/${beto}/pin${L}`, { location_id: MTY, pin: '2222' });
  await owner('PUT', `/employees/${dani}/pin${L}`, { location_id: MTY, pin: '3333' });
  chk('same PIN in another sucursal is fine', 200, (await owner('PUT', `/employees/${caro}/pin?location=${TRC}`, { location_id: TRC, pin: '1111' })).status);
  chk('stored hashed', false, q1('SELECT pin_hash h FROM employees WHERE id = ?', ana).h.includes('1111'));
  let r = await owner('GET', `/employees${L}`);
  chk('roster: no hash, just has_pin', [false, true], ['pin_hash' in r.json[0], r.json.find(e => e.id === ana).has_pin]);
  r = await owner('GET', `/schedule${L}`);
  chk('schedule: no hash either', true, (r.json.employees || []).every(e => !('pin_hash' in e)));

  console.log('== the kiosk needs a registered tablet ==');
  const kiosk = client();
  chk('unregistered tablet refused', 401, (await kiosk('GET', '/c/boot')).status);
  await kiosk('POST', '/login', { email: 'd@t.mx', password: 'password123' });
  await kiosk('POST', '/gerente-admin/tablets/register', { location_id: MTY, name: 'Pared' });
  await kiosk('POST', '/logout');
  r = await kiosk('GET', '/c/boot');
  chk('boot: sucursal + server clock + acceptance text', [MTY, true, true], [r.json.location.id, Math.abs(r.json.server_now - Date.now()) < 5000, r.json.accept_text.length > 20]);
  chk('the kiosk reaches nothing else', [401, 401], [(await kiosk('GET', `/dashboard${L}`)).status, (await kiosk('GET', '/g/checador')).status]);

  console.log('== identify, accept, entrada / salida ==');
  chk('wrong PIN', 401, (await kiosk('POST', '/c/identify', { pin: '9999' })).status);
  chk('1111 on the MTY tablet is Ana, never TRC\'s Caro', 'Ana López', (await kiosk('POST', '/c/identify', { pin: '1111' })).json.employee.name);
  r = await kiosk('POST', '/c/identify', { pin: '1111' });
  chk('Ana → entrada, must accept first', ['Ana López', 'in', true], [r.json.employee.name, r.json.next, r.json.needs_acceptance]);
  chk('identify writes nothing', 0, q1('SELECT COUNT(*) c FROM time_clock_events').c);
  await kiosk('POST', '/c/accept', { pin: '1111' });
  chk('acceptance recorded', true, !!q1('SELECT clock_accepted_at a FROM employees WHERE id = ?', ana).a);
  const t0 = Date.now();
  r = await kiosk('POST', '/c/marks', { device_now: t0, marks: [{ uid: 'a1', pin: '1111', device_ts: t0 }] });
  chk('online mark: entrada at the server\'s time', [true, 'in', true], [r.json.results[0].ok, r.json.results[0].type, near(r.json.results[0].event_ts, Date.now())]);
  r = await kiosk('POST', '/c/marks', { device_now: Date.now(), marks: [{ uid: 'a1', pin: '1111', device_ts: t0 }] });
  chk('retrying the same mark never duplicates', [true, 1], [r.json.results[0].duplicate, q1(`SELECT COUNT(*) c FROM time_clock_events WHERE employee_id = ?`, ana).c]);
  r = await kiosk('POST', '/c/identify', { pin: '1111' });
  chk('next is salida', 'out', r.json.next);
  r = await kiosk('POST', '/c/marks', { device_now: Date.now(), marks: [{ uid: 'a2', pin: '1111', device_ts: Date.now() }] });
  chk('salida recorded', 'out', r.json.results[0].type);

  console.log('== offline: tablet time corrected by its clock offset, flagged ==');
  const skew = -10 * 60e3;                                 // tablet clock 10 min behind
  const devNow = Date.now() + skew;
  r = await kiosk('POST', '/c/marks', { device_now: devNow, marks: [
    { uid: 'b-out', pin: '2222', device_ts: devNow - 1 * 3600e3 },      // sent out of order on purpose
    { uid: 'b-in', pin: '2222', device_ts: devNow - 5 * 3600e3 },
    { uid: 'bad', pin: '0000', device_ts: devNow - 2 * 3600e3 }] });
  const res = Object.fromEntries(r.json.results.map(x => [x.uid, x]));
  chk('oldest first: entrada then salida', ['in', 'out'], [res['b-in'].type, res['b-out'].type]);
  chk('real time = tablet time + offset (5 h and 1 h ago)', [true, true],
    [near(res['b-in'].event_ts, Date.now() - 5 * 3600e3, 10000), near(res['b-out'].event_ts, Date.now() - 1 * 3600e3, 10000)]);
  chk('flagged offline, tablet time kept too', [1, true], [q1(`SELECT offline o FROM time_clock_events WHERE client_uid = 'b-in'`).o,
    !!q1(`SELECT device_ts d FROM time_clock_events WHERE client_uid = 'b-in'`).d]);
  chk('a wrong PIN in the queue is dropped and reported', [false, true, 0], [res.bad.ok, res.bad.final,
    q1(`SELECT COUNT(*) c FROM time_clock_events WHERE client_uid = 'bad'`).c]);
  r = await kiosk('POST', '/c/marks', { device_now: Date.now() - 3600e3, marks: [{ uid: 'fut', pin: '3333', device_ts: Date.now() + 3600e3 }] });
  chk('a tablet clock in the future never makes a future mark', true, Date.parse(r.json.results[0].event_ts) <= Date.now() + 1000);
  db.prepare('DELETE FROM time_clock_events WHERE client_uid = ?').run('fut');    // test cleanup only

  console.log('== forgotten salida: after 16 h the next mark is a new entrada ==');
  db.prepare(`INSERT INTO time_clock_events (location_id, employee_id, kind, type, event_ts, server_ts, client_uid) VALUES (?,?,?,?,?,?,?)`)
    .run(MTY, dani, 'mark', 'in', new Date(Date.now() - 20 * 3600e3).toISOString(), new Date(Date.now() - 20 * 3600e3).toISOString(), 'd-old');
  r = await kiosk('POST', '/c/identify', { pin: '3333' });
  chk('next is entrada, and the open one is pointed out', ['in', true], [r.json.next, !!r.json.stale_open]);

  console.log('== gerente: today, corrections with a reason, never overwriting ==');
  await owner('POST', '/gerente-admin/gerentes', { name: 'Gina', pin: '9090', location_ids: [MTY] });
  const G = { 'X-Gerente': (await kiosk('POST', '/g/pin', { pin: '9090' })).json.token };
  r = await kiosk('GET', '/g/checador', null, G);
  const anaRow = r.json.employees.find(e => e.id === ana);
  chk('today: Ana entrada + salida, status out', [['in', 'out'], 'out'], [anaRow.events.map(e => e.type), anaRow.status]);
  chk('Dani shows the open entrada', 'no_out', (await kiosk('GET', `/g/checador?date=${tc.localDate(new Date(Date.now() - 20 * 3600e3).toISOString())}`, null, G))
    .json.employees.find(e => e.id === dani).status);
  const anaIn = anaRow.events[0].id;
  const origTs = q1('SELECT event_ts t FROM time_clock_events WHERE id = ?', anaIn).t;
  chk('a correction needs a reason', 400, (await kiosk('POST', '/g/checador/correct', { action: 'fix', event_id: anaIn, date: todayStr(), time: '08:00' }, G)).status);
  r = await kiosk('POST', '/g/checador/correct', { action: 'fix', event_id: anaIn, date: todayStr(), time: '08:00', reason: 'Llegó a las 8, la tablet estaba apagada' }, G);
  chk('fixed', 200, r.status);
  chk('…shows 08:00, marked as corrected', ['08:00', true], [r.json.employees.find(e => e.id === ana).events[0].time, r.json.employees.find(e => e.id === ana).events[0].corrected]);
  chk('…and the original row is untouched', origTs, q1('SELECT event_ts t FROM time_clock_events WHERE id = ?', anaIn).t);
  chk('a correction is its own row with who and why', [1, 'Gina'], [q1(`SELECT COUNT(*) c FROM time_clock_events WHERE kind = 'correction' AND corrects_event_id = ?`, anaIn).c,
    q1(`SELECT g.name n FROM time_clock_events t JOIN gerentes g ON g.id = t.gerente_id WHERE t.corrects_event_id = ?`, anaIn).n]);
  const betoOut = q1(`SELECT id FROM time_clock_events WHERE client_uid = 'b-out'`).id;
  r = await kiosk('POST', '/g/checador/correct', { action: 'void', event_id: betoOut, reason: 'Se marcó dos veces' }, G);
  chk('void: Beto back to "in", nothing deleted', ['in', 1], [r.json.employees.find(e => e.id === beto).status, q1('SELECT COUNT(*) c FROM time_clock_events WHERE id = ?', betoOut).c]);
  r = await kiosk('POST', '/g/checador/correct', { action: 'add', employee_id: beto, type: 'out', date: todayStr(), time: tc.localTime(new Date().toISOString()), reason: 'Olvidó marcar salida' }, G);
  chk('add a forgotten salida', 'out', r.json.employees.find(e => e.id === beto).status);
  chk('no future times', 400, (await kiosk('POST', '/g/checador/correct', { action: 'add', employee_id: beto, type: 'in', date: '2099-01-01', time: '08:00', reason: 'prueba' }, G)).status);

  console.log('== the inspector report ==');
  r = await kiosk('GET', `/g/checador/report.csv?from=${todayStr()}&to=${todayStr()}`, null, G);
  chk('CSV with headers', [200, true], [r.status, r.text.includes('sucursal,empleado,fecha,hora,tipo,origen')]);
  chk('…starting with a BOM so Excel reads the accents', true, tc.toCsv([]).charCodeAt(0) === 0xfeff);
  chk('shows the correction with the original time and the reason', true, r.text.includes('Llegó a las 8') && r.text.includes('Gina'));
  chk('voided marks are listed as ANULADA, never hidden', true, r.text.includes('ANULADA') && r.text.includes('Se marcó dos veces'));
  chk('offline and manual marks are labelled', true, r.text.includes('tablet sin conexión') && r.text.includes('agregada por gerente'));
  r = await owner('GET', `/timeclock/report${L}&from=${todayStr()}&to=${todayStr()}`);
  chk('owner report: JSON rows, voided counted', [true, 1], [r.json.rows.length >= 4, r.json.voided]);
  chk('owner CSV', 200, (await owner('GET', `/timeclock/report.csv${L}`)).status);
  chk('owner can correct too', 200, (await owner('POST', `/timeclock/correct${L}`, { location_id: MTY, action: 'add', employee_id: dani, type: 'out', date: todayStr(), time: '00:01', reason: 'Cerró anoche' })).status);
  chk('report needs a session', 401, (await client()('GET', `/timeclock/report${L}`)).status);

  console.log('== nothing touches costs ==');
  chk('calc.summary unchanged', sumBefore, calc.summary(MTY, todayStr(), todayStr()).costs.total);

  console.log('== lockout: 5 wrong PINs on a tablet → wait ==');
  for (let i = 0; i < 5; i++) await kiosk('POST', '/c/identify', { pin: '8888' });
  chk('6th try locked', 429, (await kiosk('POST', '/c/identify', { pin: '1111' })).status);

  console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL TIMECLOCK TESTS PASSED');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
