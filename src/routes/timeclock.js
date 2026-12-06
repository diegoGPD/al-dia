// Checador routes.
//   /c/...          the kiosk screen (/checador) on a registered sucursal tablet:
//                   device cookie only; each employee identifies with their PIN.
//                   It can only record marks — it shows names, never hours or pay.
//   /g/checador...  the gerente on that tablet (their PIN session): today's list,
//                   corrections with a reason, the report.
//   /timeclock/...  the owner in the web app: PINs, the day, corrections, report.
const { db } = require('../db');
const { requireOwner, checkLocation } = require('../auth');
const { todayStr, addDays, badDate } = require('../lib/dates');
const tc = require('../timeclock/core');

// 5 wrong PINs on a tablet → wait a minute (stops walking through 0000–9999).
const fails = new Map();
const locked = id => { const f = fails.get(id); return f && f.count >= 5 && Date.now() < f.until ? Math.ceil((f.until - Date.now()) / 1000) : 0; };
const failed = id => { const f = fails.get(id) || { count: 0, until: 0 }; f.count = Date.now() > f.until && f.count >= 5 ? 1 : f.count + 1; f.until = Date.now() + 60e3; fails.set(id, f); };
const sendErr = (res, e) => { if (e.expose) return res.status(e.status || 400).json({ error: e.message }); throw e; };

function publicRoutes(r) {
  const { tabletFrom } = require('./gerente');
  const needTablet = (req, res, next) => {
    req.tablet = tabletFrom(req);
    if (!req.tablet) return res.status(401).json({ error: 'Esta tablet no está registrada. Ábrela una vez como administrador en /gerente.', code: 'tablet' });
    next();
  };

  r.get('/c/boot', needTablet, (req, res) => res.json({
    location: { id: req.tablet.location_id, name: req.tablet.location_name },
    server_now: Date.now(), accept_text: tc.ACCEPT_TEXT
  }));

  // Who is this, and is the next mark an entrada or a salida? Writes nothing.
  r.post('/c/identify', needTablet, (req, res) => {
    const wait = locked(req.tablet.id);
    if (wait) return res.status(429).json({ error: `Demasiados intentos. Espera ${wait} segundos.` });
    const emp = tc.employeeByPin(req.tablet.location_id, req.body.pin);
    if (!emp) { failed(req.tablet.id); return res.status(401).json({ error: 'PIN incorrecto.' }); }
    fails.delete(req.tablet.id);
    const nx = tc.nextType(emp.id, new Date().toISOString());
    res.json({ employee: { id: emp.id, name: emp.name }, next: nx.type, needs_acceptance: !emp.clock_accepted_at,
      stale_open: nx.staleOpen ? tc.localTime(nx.staleOpen.event_ts) : null });
  });

  // The employee accepts the mechanism once (full evidentiary value).
  r.post('/c/accept', needTablet, (req, res) => {
    const emp = tc.employeeByPin(req.tablet.location_id, req.body.pin);
    if (!emp) { failed(req.tablet.id); return res.status(401).json({ error: 'PIN incorrecto.' }); }
    if (!emp.clock_accepted_at) db.prepare(`UPDATE employees SET clock_accepted_at = ? WHERE id = ?`).run(new Date().toISOString(), emp.id);
    res.json({ ok: true });
  });

  // Marks: one (online) or the tablet's offline queue. device_now = tablet
  // clock right now, to measure the offset. Idempotent per mark uid.
  r.post('/c/marks', needTablet, (req, res) => {
    const wait = locked(req.tablet.id);
    const marks = (req.body.marks || []).map(m => ({ ...m, device_now: req.body.device_now }));
    if (wait && marks.length === 1) return res.status(429).json({ error: `Demasiados intentos. Espera ${wait} segundos.` });
    const results = tc.syncMarks(req.tablet, marks);
    if (marks.length === 1 && !results[0].ok) failed(req.tablet.id);
    res.json({ results });
  });

  // ---- gerente on the tablet ----
  const { requireGerente } = require('./gerente');
  const g = [needTablet, requireGerente];
  const clampDay = d => (!badDate(d) && d <= todayStr() && d >= addDays(todayStr(), -62)) ? d : todayStr();

  r.get('/g/checador', g, (req, res) => {
    const date = clampDay(req.query.date);
    res.json({ date, today: todayStr(), employees: tc.dayView(req.tablet.location_id, date) });
  });
  r.post('/g/checador/correct', g, (req, res) => {
    try {
      tc.correct(req.tablet.location_id, { gerenteId: req.gerente.id }, req.body);
      const date = clampDay(req.body.view_date || req.body.date);
      res.json({ ok: true, date, employees: tc.dayView(req.tablet.location_id, date) });
    } catch (e) { sendErr(res, e); }
  });
  r.get('/g/checador/report.csv', g, (req, res) => {
    const to = !badDate(req.query.to) ? req.query.to : todayStr();
    const from = !badDate(req.query.from) ? req.query.from : addDays(to, -13);
    if (from > to) return res.status(400).json({ error: 'Fechas invertidas.' });
    const L = [req.tablet.location_id];
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="checador-${req.tablet.location_name}-${from}-a-${to}.csv"`);
    res.send(tc.toCsv(tc.report(L, from, to), tc.voidedInRange(L, from, to)));
  });
}

function staffRoutes(r) {
  // Owner sets / clears an employee's checador PIN.
  r.put('/employees/:id/pin', requireOwner, checkLocation, (req, res) => {
    const emp = db.prepare('SELECT id FROM employees WHERE id = ? AND location_id = ?').get(Number(req.params.id), req.locationId);
    if (!emp) return res.status(404).json({ error: 'Not found' });
    try { tc.setPin(emp.id, req.locationId, req.body.pin ?? null); res.json({ ok: true }); }
    catch (e) { sendErr(res, e); }
  });

  r.get('/timeclock/day', checkLocation, (req, res) => {
    const date = !badDate(req.query.date) && req.query.date <= todayStr() ? req.query.date : todayStr();
    res.json({ date, employees: tc.dayView(req.locationId, date) });
  });
  r.post('/timeclock/correct', requireOwner, checkLocation, (req, res) => {
    try { tc.correct(req.locationId, { userId: req.user.id }, req.body); res.json({ ok: true }); }
    catch (e) { sendErr(res, e); }
  });
  const period = req => {
    const to = !badDate(req.query.to) ? req.query.to : todayStr();
    const from = !badDate(req.query.from) ? req.query.from : addDays(to, -13);
    return from <= to ? { from, to } : { from: to, to: from };
  };
  r.get('/timeclock/report', checkLocation, (req, res) => {
    const { from, to } = period(req);
    res.json({ from, to, rows: tc.report([req.locationId], from, to, Number(req.query.employee) || null),
      voided: tc.voidedInRange([req.locationId], from, to).length });
  });
  r.get('/timeclock/report.csv', checkLocation, (req, res) => {
    const { from, to } = period(req);
    const L = [req.locationId];
    const loc = db.prepare('SELECT name FROM locations WHERE id = ?').get(req.locationId);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="checador-${(loc || {}).name || ''}-${from}-a-${to}.csv"`);
    res.send(tc.toCsv(tc.report(L, from, to, Number(req.query.employee) || null), tc.voidedInRange(L, from, to)));
  });
}

module.exports = { publicRoutes, staffRoutes };
