// Checador: the electronic record of each employee's working day (LFT art.
// 132 fr. XXXIV). Rows in time_clock_events are only ever inserted: a
// correction or a void is a new row pointing at the one it changes, with the
// gerente and the reason, so the original is always there for an inspector.
// Nothing here touches costs or calc.summary().
const bcrypt = require('bcryptjs');
const { db } = require('../db');

const TZ_OFFSET_H = Number(process.env.TZ_OFFSET_HOURS ?? -6);   // America/Monterrey, no DST
const OPEN_LIMIT_H = 16;           // an entrada older than this has no salida: next mark is a new entrada
const OFFLINE_AFTER_MS = 2 * 60e3; // a mark that reaches the server this late was taken offline
const PIN_RE = /^\d{4}$/;
const ACCEPT_TEXT = 'Acepto que mi hora de entrada y de salida se registren electrónicamente en este sistema, ' +
  'con la hora del servidor, como registro de mi jornada laboral.';

const fail = (msg, status = 400) => Object.assign(new Error(msg), { status, expose: true });
const iso = ms => new Date(ms).toISOString();
const localDate = isoTs => new Date(Date.parse(isoTs) + TZ_OFFSET_H * 3600e3).toISOString().slice(0, 10);
const localTime = isoTs => new Date(Date.parse(isoTs) + TZ_OFFSET_H * 3600e3).toISOString().slice(11, 16);
// [start, end) in UTC for a local calendar date range.
const utcRange = (from, to) => [iso(Date.parse(from + 'T00:00:00Z') - TZ_OFFSET_H * 3600e3),
  iso(Date.parse(to + 'T00:00:00Z') + 86400e3 - TZ_OFFSET_H * 3600e3)];

// ---------------------------------------------------------------- people ----
const employeesWithPin = locationId => db.prepare(
  `SELECT * FROM employees WHERE location_id = ? AND active = 1 AND pin_hash IS NOT NULL
     AND (end_date IS NULL OR end_date >= ?)`).all(locationId, localDate(iso(Date.now())));

function employeeByPin(locationId, pin) {
  if (!PIN_RE.test(String(pin || ''))) return null;
  return employeesWithPin(locationId).find(e => bcrypt.compareSync(String(pin), e.pin_hash)) || null;
}

// A PIN identifies the person by itself, so it is unique within a sucursal.
function setPin(employeeId, locationId, pin) {
  if (pin === null || pin === '') {
    db.prepare('UPDATE employees SET pin_hash = NULL WHERE id = ?').run(employeeId);
    return;
  }
  if (!PIN_RE.test(String(pin))) throw fail('El PIN son 4 dígitos.');
  const clash = employeesWithPin(locationId).find(e => e.id !== employeeId && bcrypt.compareSync(String(pin), e.pin_hash));
  if (clash) throw fail('Ese PIN ya lo usa otra persona de esta sucursal.');
  db.prepare('UPDATE employees SET pin_hash = ? WHERE id = ?').run(bcrypt.hashSync(String(pin), 10), employeeId);
}

// ------------------------------------------------------- effective events ----
// The record as it stands: marks and manual entries, with corrections applied
// (the latest correction of a row wins) and voided rows removed. Each row
// keeps a pointer to its history.
function effective(where, params) {
  const rows = db.prepare(`SELECT * FROM time_clock_events WHERE ${where} ORDER BY id`).all(...params);
  const base = rows.filter(r => r.kind === 'mark' || r.kind === 'manual');
  if (!base.length) return [];
  const ids = base.map(r => r.id);
  const changes = db.prepare(
    `SELECT * FROM time_clock_events WHERE corrects_event_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`).all(...ids);
  const byTarget = {};
  for (const c of changes) (byTarget[c.corrects_event_id] = byTarget[c.corrects_event_id] || []).push(c);
  const out = [];
  for (const r of base) {
    const hist = byTarget[r.id] || [];
    const last = hist[hist.length - 1];
    if (last && last.kind === 'void') continue;
    const cur = last && last.kind === 'correction' ? { ...r, type: last.type, event_ts: last.event_ts } : { ...r };
    cur.corrected = hist.length > 0;
    cur.original = { type: r.type, event_ts: r.event_ts };
    cur.history = hist.map(h => ({ kind: h.kind, type: h.type, event_ts: h.event_ts, reason: h.reason, gerente_id: h.gerente_id, user_id: h.user_id, at: h.server_ts }));
    out.push(cur);
  }
  return out.sort((a, b) => a.event_ts.localeCompare(b.event_ts) || a.id - b.id);
}
// Marks are filtered by their ORIGINAL time window, then corrected; a window
// wide enough on both sides keeps corrections near the edges right.
const effectiveForEmployee = (employeeId, fromIso, toIso) =>
  effective('employee_id = ? AND event_ts >= ? AND event_ts < ?', [employeeId, fromIso, toIso]);

// What the next mark is: salida if the last entrada is still open (< 16 h).
function nextType(employeeId, atIso) {
  const last = effectiveForEmployee(employeeId, iso(Date.parse(atIso) - 3 * 86400e3), iso(Date.parse(atIso) + 1))
    .filter(r => r.event_ts <= atIso).pop();
  if (!last || last.type === 'out') return { type: 'in', last };
  const open = Date.parse(atIso) - Date.parse(last.event_ts) < OPEN_LIMIT_H * 3600e3;
  return { type: open ? 'out' : 'in', last, staleOpen: !open ? last : null };
}

// ----------------------------------------------------------------- marks ----
/* One mark from the tablet, online or synced later.
   m: { uid, pin, device_ts (ms), device_now (ms, tablet clock at upload) }
   Online, the time that counts is the server's. Offline (reached the server
   minutes later), it's the tablet's time corrected by the tablet-vs-server
   clock offset measured at this upload, and flagged. Idempotent by uid. */
function recordMark(tablet, m, nowMs = Date.now()) {
  const uid = String(m.uid || '').slice(0, 80);
  if (!uid) throw fail('Falta el identificador de la marca.');
  const dup = db.prepare('SELECT * FROM time_clock_events WHERE client_uid = ?').get(uid);
  if (dup) return { duplicate: true, event: dup, employee: db.prepare('SELECT id, name FROM employees WHERE id = ?').get(dup.employee_id) };
  const emp = employeeByPin(tablet.location_id, m.pin);
  if (!emp) throw fail('PIN incorrecto.', 401);
  const deviceTs = Number(m.device_ts) || nowMs;
  const deviceNow = Number(m.device_now) || nowMs;
  const offsetMs = nowMs - deviceNow;                       // server − tablet clock, measured now
  const adjusted = deviceTs + offsetMs;                     // when it really happened, in server time
  const offline = nowMs - adjusted > OFFLINE_AFTER_MS;
  // Never in the future, never more than 7 days back.
  const eventMs = offline ? Math.min(nowMs, Math.max(adjusted, nowMs - 7 * 86400e3)) : nowMs;
  const eventTs = iso(eventMs);
  const { type } = nextType(emp.id, eventTs);
  const id = Number(db.prepare(
    `INSERT INTO time_clock_events (location_id, employee_id, kind, type, event_ts, server_ts, device_ts, offline, client_uid, tablet_id)
     VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(tablet.location_id, emp.id, 'mark', type, eventTs, iso(nowMs), iso(deviceTs), offline ? 1 : 0, uid, tablet.id).lastInsertRowid);
  return { duplicate: false, event: db.prepare('SELECT * FROM time_clock_events WHERE id = ?').get(id), employee: { id: emp.id, name: emp.name } };
}

// Several offline marks, oldest first so the entrada/salida toggle is right.
function syncMarks(tablet, marks, nowMs = Date.now()) {
  const list = (Array.isArray(marks) ? marks : []).slice(0, 500)
    .sort((a, b) => (Number(a.device_ts) || 0) - (Number(b.device_ts) || 0));
  const results = [];
  for (const m of list) {
    try {
      const r = recordMark(tablet, m, nowMs);
      results.push({ uid: m.uid, ok: true, duplicate: r.duplicate, name: r.employee && r.employee.name, type: r.event.type, event_ts: r.event.event_ts });
    } catch (e) {
      if (!e.expose) throw e;
      // A wrong PIN typed offline can never become right: drop it, report it.
      results.push({ uid: m.uid, ok: false, error: e.message, final: true });
    }
  }
  return results;
}

// --------------------------------------------------- corrections (gerente) ---
/* by: { gerenteId?, userId? }. Never updates a row: inserts the change.
   action: 'add' (forgotten mark), 'fix' (other time / type), 'void'. */
function correct(locationId, by, { action, employee_id, event_id, type, date, time, reason }) {
  reason = String(reason || '').trim().slice(0, 300);
  if (reason.length < 3) throw fail('Escribe el motivo de la corrección.');
  const at = (date && time) ? localToIso(date, time) : null;
  if (at && Date.parse(at) > Date.now() + 60e3) throw fail('La hora no puede ser futura.');
  const ins = (row) => Number(db.prepare(
    `INSERT INTO time_clock_events (location_id, employee_id, kind, type, event_ts, server_ts, corrects_event_id, gerente_id, user_id, reason)
     VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(locationId, row.employee_id, row.kind, row.type || null, row.event_ts || null, iso(Date.now()),
      row.corrects_event_id || null, by.gerenteId || null, by.userId || null, reason).lastInsertRowid);
  if (action === 'add') {
    const emp = db.prepare('SELECT id FROM employees WHERE id = ? AND location_id = ?').get(Number(employee_id), locationId);
    if (!emp) throw fail('Empleado no encontrado.', 404);
    if (!['in', 'out'].includes(type) || !at) throw fail('Elige entrada o salida, y la hora.');
    return ins({ employee_id: emp.id, kind: 'manual', type, event_ts: at });
  }
  const target = db.prepare(`SELECT * FROM time_clock_events WHERE id = ? AND location_id = ? AND kind IN ('mark','manual')`).get(Number(event_id), locationId);
  if (!target) throw fail('Marca no encontrada.', 404);
  if (action === 'void') return ins({ employee_id: target.employee_id, kind: 'void', corrects_event_id: target.id });
  if (action === 'fix') {
    const cur = effective('id = ?', [target.id])[0] || target;
    const newType = ['in', 'out'].includes(type) ? type : cur.type;
    return ins({ employee_id: target.employee_id, kind: 'correction', type: newType, event_ts: at || cur.event_ts, corrects_event_id: target.id });
  }
  throw fail('Acción inválida.');
}
function localToIso(date, time) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || !/^\d{2}:\d{2}$/.test(String(time))) throw fail('Fecha u hora inválida.');
  return iso(Date.parse(`${date}T${time}:00Z`) - TZ_OFFSET_H * 3600e3);
}

// ------------------------------------------------------------------ views ---
// One local day at a sucursal: every employee with a PIN, their marks, and
// flags (entrada sin salida, sin marcas).
function dayView(locationId, date) {
  const [from, to] = utcRange(date, date);
  const emps = db.prepare(`SELECT id, name, pin_hash IS NOT NULL has_pin, clock_accepted_at FROM employees
    WHERE location_id = ? AND active = 1 AND (end_date IS NULL OR end_date >= ?) ORDER BY name`).all(locationId, date);
  const evs = effective('location_id = ? AND event_ts >= ? AND event_ts < ?', [locationId, iso(Date.parse(from) - 86400e3), iso(Date.parse(to) + 86400e3)])
    .filter(e => e.event_ts >= from && e.event_ts < to);
  return emps.filter(e => e.has_pin || evs.some(v => v.employee_id === e.id)).map(e => {
    const mine = evs.filter(v => v.employee_id === e.id);
    const last = mine[mine.length - 1];
    return { id: e.id, name: e.name, accepted: !!e.clock_accepted_at,
      events: mine.map(v => ({ id: v.id, kind: v.kind, type: v.type, time: localTime(v.event_ts), event_ts: v.event_ts, offline: !!v.offline, corrected: v.corrected })),
      status: !mine.length ? 'none' : last.type === 'in' ? (Date.now() - Date.parse(last.event_ts) > OPEN_LIMIT_H * 3600e3 ? 'no_out' : 'in') : 'out' };
  });
}

// The record for an inspector: one line per mark, effective time first, with
// how it was made and every correction. Period in local dates.
function report(locationIds, from, to, employeeId = null) {
  const [a, b] = utcRange(from, to);
  const ph = locationIds.map(() => '?').join(',');
  const evs = effective(`location_id IN (${ph}) AND event_ts >= ? AND event_ts < ?` + (employeeId ? ' AND employee_id = ?' : ''),
    [...locationIds, iso(Date.parse(a) - 86400e3), iso(Date.parse(b) + 86400e3), ...(employeeId ? [employeeId] : [])])
    .filter(e => e.event_ts >= a && e.event_ts < b);
  const names = Object.fromEntries(db.prepare(`SELECT e.id, e.name, e.clock_accepted_at, l.name loc FROM employees e JOIN locations l ON l.id = e.location_id`).all().map(r => [r.id, r]));
  const gerentes = Object.fromEntries(db.prepare('SELECT id, name FROM gerentes').all().map(g => [g.id, g.name]));
  const users = Object.fromEntries(db.prepare('SELECT id, name FROM users').all().map(u => [u.id, u.name]));
  return evs.map(e => ({
    sucursal: names[e.employee_id].loc, empleado: names[e.employee_id].name,
    acepto_registro: names[e.employee_id].clock_accepted_at ? localDate(names[e.employee_id].clock_accepted_at) + ' ' + localTime(names[e.employee_id].clock_accepted_at) : '',
    fecha: localDate(e.event_ts), hora: localTime(e.event_ts), tipo: e.type === 'in' ? 'entrada' : 'salida',
    origen: e.kind === 'manual' ? 'agregada por gerente' : e.offline ? 'tablet sin conexión' : 'tablet',
    hora_original: e.corrected ? `${localDate(e.original.event_ts)} ${localTime(e.original.event_ts)} ${e.original.type === 'in' ? 'entrada' : 'salida'}` : '',
    correcciones: e.history.map(h => `${h.kind === 'void' ? 'anulada' : `→ ${localTime(h.event_ts)} ${h.type === 'in' ? 'entrada' : 'salida'}`} por ${h.gerente_id ? gerentes[h.gerente_id] : users[h.user_id] || '?'}: ${h.reason}`).join(' | '),
    recibido_servidor: localDate(e.server_ts) + ' ' + localTime(e.server_ts)
  }));
}
// Voided marks still appear in the inspector report, flagged, so nothing is hidden.
function voidedInRange(locationIds, from, to) {
  const [a, b] = utcRange(from, to);
  const ph = locationIds.map(() => '?').join(',');
  return db.prepare(`SELECT t.*, v.reason void_reason, v.gerente_id void_gerente, v.user_id void_user, e.name empleado, l.name sucursal
      FROM time_clock_events v JOIN time_clock_events t ON t.id = v.corrects_event_id
      JOIN employees e ON e.id = t.employee_id JOIN locations l ON l.id = t.location_id
     WHERE v.kind = 'void' AND t.location_id IN (${ph}) AND t.event_ts >= ? AND t.event_ts < ?`).all(...locationIds, a, b);
}

function toCsv(rows, voided = []) {
  const cols = ['sucursal', 'empleado', 'fecha', 'hora', 'tipo', 'origen', 'hora_original', 'correcciones', 'acepto_registro', 'recibido_servidor'];
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [cols.join(','), ...rows.map(r => cols.map(c => q(r[c])).join(','))];
  for (const v of voided) lines.push([v.sucursal, v.empleado, localDate(v.event_ts), localTime(v.event_ts), v.type === 'in' ? 'entrada' : 'salida',
    'ANULADA', '', `motivo: ${v.void_reason}`, '', localDate(v.server_ts) + ' ' + localTime(v.server_ts)].map(q).join(','));
  return '\ufeff' + lines.join('\r\n');       // BOM: Excel opens the accents right
}

module.exports = { ACCEPT_TEXT, PIN_RE, employeeByPin, setPin, nextType, recordMark, syncMarks, correct,
  dayView, report, voidedInRange, toCsv, effective, localDate, localTime, fail };
