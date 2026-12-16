// Preparación routes.
//   /g/prep...   the gerente on the sucursal tablet (their PIN session):
//                today's board, marking listo / quitado (offline-safe).
//   /prep/...    the owner in the web app: live status per sucursal (its own
//                page, never the home dashboard), history, cutoffs, the list.
'use strict';
const { db } = require('../db');
const { requireOwner } = require('../auth');
const { badDate, addDays } = require('../lib/dates');
const prep = require('../prep/core');

prep.seedIfEmpty();

const sendErr = (res, e) => { if (e.expose) return res.status(e.status || 400).json({ error: e.message }); throw e; };

function publicRoutes(r) {
  const { tabletFrom, requireGerente } = require('./gerente');
  const needTablet = (req, res, next) => {
    req.tablet = tabletFrom(req);
    if (!req.tablet) return res.status(401).json({ error: 'Esta tablet no está registrada.', code: 'tablet' });
    next();
  };
  const g = [needTablet, requireGerente];

  r.get('/g/prep', g, (req, res) => res.json({ ...prep.board(req.tablet.location_id), now: Date.now() }));
  r.post('/g/prep/marks', g, (req, res) => {
    try {
      const out = prep.saveMarks(req.tablet.location_id, { gerenteId: req.gerente.id, tabletId: req.tablet.id },
        req.body.marks, req.body.device_now);
      res.json({ ok: true, ...out, board: prep.board(req.tablet.location_id), now: Date.now() });
    } catch (e) { sendErr(res, e); }
  });
}

function staffRoutes(r) {
  const own = (req, id) => req.user.locationIds.includes(Number(id));
  const locs = req => {
    const q = req.query.location;
    if (!q || q === 'all') return req.user.locationIds;
    return own(req, q) ? [Number(q)] : [];
  };
  const oneLoc = req => {
    const id = Number(req.query.location || (req.body && req.body.location_id));
    if (!own(req, id)) throw Object.assign(new Error('Sucursal inválida'), { status: 403, expose: true });
    return id;
  };

  // Live board for every sucursal the owner has (or one).
  r.get('/prep/status', requireOwner, (req, res) => {
    const date = !badDate(req.query.date) ? req.query.date : prep.businessDate();
    const names = Object.fromEntries(db.prepare('SELECT id, name FROM locations').all().map(l => [l.id, l.name]));
    res.json({ date, today: prep.businessDate(), sucursales: locs(req).map(id => ({ id, name: names[id], ...prep.board(id, date) })) });
  });
  r.get('/prep/history', requireOwner, (req, res) => {
    const to = !badDate(req.query.to) ? req.query.to : prep.businessDate();
    const from = !badDate(req.query.from) ? req.query.from : addDays(to, -6);
    res.json({ from, to, rows: prep.history({ locationIds: locs(req), from: from <= to ? from : to, to: from <= to ? to : from,
      grupo: prep.GRUPOS.includes(req.query.grupo) ? req.query.grupo : null, itemId: Number(req.query.item) || null }) });
  });
  r.get('/prep/merma', requireOwner, (req, res) => {
    const to = !badDate(req.query.to) ? req.query.to : prep.businessDate();
    const from = !badDate(req.query.from) ? req.query.from : addDays(to, -6);
    res.json({ from, to, ...prep.merma({ locationIds: locs(req), from: from <= to ? from : to, to: from <= to ? to : from }) });
  });
  r.get('/prep/settings', requireOwner, (req, res) => {
    try { res.json({ grupos: prep.GRUPOS, items: prep.items({ all: true }), cutoffs: prep.cutoffs(oneLoc(req)), default_cutoff: prep.DEFAULT_CUTOFF }); }
    catch (e) { sendErr(res, e); }
  });
  r.put('/prep/cutoffs', requireOwner, (req, res) => {
    try { res.json(prep.saveCutoffs(oneLoc(req), req.body)); } catch (e) { sendErr(res, e); }
  });
  r.post('/prep/items', requireOwner, (req, res) => {
    try { res.json(prep.saveItem(null, req.body)); } catch (e) { sendErr(res, e); }
  });
  r.put('/prep/items/:id', requireOwner, (req, res) => {
    try { res.json(prep.saveItem(req.params.id, req.body)); } catch (e) { sendErr(res, e); }
  });
}

module.exports = { publicRoutes, staffRoutes };
