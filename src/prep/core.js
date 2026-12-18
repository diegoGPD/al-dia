// Preparación: what has to be ready before service, marked on the tablet.
//
//   prep_items    the list (from the PideDirecto menu's option groups,
//                 seeded once from data-seed/prep-items.json; editable)
//   prep_cutoffs  per sucursal: a time per group, optionally per item
//   prep_marks    one row per tap (listo / quitado), never edited
//
// Operational only: nothing here reads or writes money.
'use strict';
const { db } = require('../db');
const { addDays, badDate } = require('../lib/dates');
const { businessDate } = require('../gerente/checklists');

const GRUPOS = ['Tortillas', 'Bases', 'Proteínas', 'Toppings', 'Salsas', 'Bebidas'];
const DEFAULT_CUTOFF = '12:00';
const TZ_OFFSET_H = Number(process.env.TZ_OFFSET_HOURS ?? -6);
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const fail = (msg, status = 400) => Object.assign(new Error(msg), { status, expose: true });
const toSql = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const sqlMs = s => Date.parse(String(s).replace(' ', 'T') + 'Z');

function tx(fn) {
  db.exec('BEGIN');
  try { const out = fn(); db.exec('COMMIT'); return out; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

// First boot only: the list from the menu.
function seedIfEmpty() {
  if (db.prepare('SELECT COUNT(*) c FROM prep_items').get().c) return 0;
  const seed = require('../../data-seed/prep-items.json');
  let n = 0;
  tx(() => {
    for (const g of GRUPOS) for (const [i, nombre] of (seed.grupos[g] || []).entries()) {
      db.prepare('INSERT INTO prep_items (nombre, grupo, orden, fuente) VALUES (?, ?, ?, ?)').run(nombre, g, i, 'pidedirecto');
      n++;
    }
  });
  return n;
}

const items = ({ all = false } = {}) => db.prepare(
  `SELECT id, nombre, grupo, orden, activo FROM prep_items ${all ? '' : 'WHERE activo = 1'}`).all()
  .sort((a, b) => GRUPOS.indexOf(a.grupo) - GRUPOS.indexOf(b.grupo) || a.orden - b.orden || a.id - b.id);

// ---------------------------------------------------------------- cutoffs --
function cutoffs(locationId) {
  const rows = db.prepare('SELECT grupo, item_id, cutoff FROM prep_cutoffs WHERE location_id = ?').all(locationId);
  const grupos = Object.fromEntries(GRUPOS.map(g => [g, DEFAULT_CUTOFF]));
  const porItem = {};
  for (const r of rows) {
    if (r.item_id) porItem[r.item_id] = r.cutoff;
    else grupos[r.grupo] = r.cutoff;
  }
  return { grupos, items: porItem };
}
// body: { grupos: {Bases: '11:30' | null}, items: {id: '10:00' | '' (= use group)} }
function saveCutoffs(locationId, body) {
  const clean = v => {
    if (v === null || v === undefined || v === '' || v === 'sin') return null;
    if (!HHMM.test(String(v))) throw fail(`Hora inválida: ${v}`);
    if (String(v) < '05:00') throw fail('La hora límite debe ser después de las 5:00 am (el día de trabajo empieza a las 5).');
    return String(v);
  };
  tx(() => {
    for (const [g, v] of Object.entries(body.grupos || {})) {
      if (!GRUPOS.includes(g)) throw fail(`Grupo inválido: ${g}`);
      db.prepare(`INSERT INTO prep_cutoffs (location_id, grupo, item_id, cutoff) VALUES (?, ?, 0, ?)
        ON CONFLICT (location_id, grupo, item_id) DO UPDATE SET cutoff = excluded.cutoff`).run(locationId, g, clean(v));
    }
    for (const [id, v] of Object.entries(body.items || {})) {
      const it = db.prepare('SELECT id, grupo FROM prep_items WHERE id = ?').get(Number(id));
      if (!it) throw fail('Producto no encontrado', 404);
      if (v === '' || v === undefined) db.prepare('DELETE FROM prep_cutoffs WHERE location_id = ? AND item_id = ?').run(locationId, it.id);
      else db.prepare(`INSERT INTO prep_cutoffs (location_id, grupo, item_id, cutoff) VALUES (?, ?, ?, ?)
        ON CONFLICT (location_id, grupo, item_id) DO UPDATE SET cutoff = excluded.cutoff`).run(locationId, it.grupo, it.id, clean(v));
    }
  });
  return cutoffs(locationId);
}
// ----------------------------------------------------------------- rondas --
// SOTA is done 3 times a day. Ronda n runs from the previous ronda's hora
// límite (or 5 am) to its own; after the last one, ronda 3 stays current.
const RONDAS_DEFAULT = ['12:00', '16:00', '19:00'];
function rondas(locationId) {
  const set = Object.fromEntries(db.prepare('SELECT n, hasta FROM prep_rondas WHERE location_id = ?').all(locationId).map(r => [r.n, r.hasta]));
  return [1, 2, 3].map(n => ({ n, hasta: set[n] || RONDAS_DEFAULT[n - 1] }));
}
function saveRondas(locationId, horas) {
  if (!Array.isArray(horas) || horas.length !== 3) throw fail('Faltan las 3 horas.');
  horas.forEach((h, i) => {
    if (!HHMM.test(String(h))) throw fail(`Hora inválida en la ronda ${i + 1}.`);
    if (String(h) < '05:00') throw fail('Las horas deben ser después de las 5:00 am (el día de trabajo empieza a las 5).');
    if (i && String(h) <= String(horas[i - 1])) throw fail('Cada ronda debe terminar después de la anterior.');
  });
  tx(() => horas.forEach((h, i) => db.prepare(
    `INSERT INTO prep_rondas (location_id, n, hasta) VALUES (?, ?, ?)
     ON CONFLICT (location_id, n) DO UPDATE SET hasta = excluded.hasta`).run(locationId, i + 1, String(h))));
  return rondas(locationId);
}
function rondaAt(locationId, date, ms) {
  const r = rondas(locationId).find(x => ms < cutoffMs(date, x.hasta));
  return r ? r.n : 3;
}

// 'HH:MM' on a business date (local) → epoch ms
const cutoffMs = (date, hhmm) => Date.parse(`${date}T${hhmm}:00Z`) - TZ_OFFSET_H * 3600e3;

// ------------------------------------------------------------------ state --
// The day's board: each item with its latest mark, and whether it's late.
function board(locationId, date = businessDate(), nowMs = Date.now()) {
  const last = {}, thrown = {};
  for (const m of db.prepare(
    `SELECT m.item_id, COALESCE(m.ronda, 1) ronda, m.done, m.marked_at, m.offline, g.name gerente FROM prep_marks m
       LEFT JOIN gerentes g ON g.id = m.gerente_id
      WHERE m.location_id = ? AND m.business_date = ? ORDER BY m.marked_at, m.id`).all(locationId, date)) last[`${m.ronda}|${m.item_id}`] = m;
  for (const w of db.prepare(
    `SELECT item_id, COALESCE(ronda, 1) ronda, fraccion, thrown_at FROM prep_waste WHERE location_id = ? AND business_date = ? ORDER BY thrown_at`)
    .all(locationId, date)) thrown[`${w.ronda}|${w.item_id}`] = w;
  const today = date === businessDate(nowMs);
  const past = date < businessDate(nowMs);
  const its = items();
  const current = today ? rondaAt(locationId, date, nowMs) : 3;
  const rs = rondas(locationId).map(r => {
    const vencida = past || (today && nowMs >= cutoffMs(date, r.hasta));
    const list = its.map(it => {
      const m = last[`${r.n}|${it.id}`], w = thrown[`${r.n}|${it.id}`];
      const done = !!(m && m.done);
      return { id: it.id, nombre: it.nombre, grupo: it.grupo, limite: r.hasta, done, tarde: !done && vencida,
        at: done ? m.marked_at : null, quien: done ? (m.gerente || '—') : null,
        tirado: !done && w && (!m || w.thrown_at >= m.marked_at) ? { fraccion: w.fraccion, at: w.thrown_at } : null };
    });
    return { n: r.n, hasta: r.hasta, vencida, items: list, total: list.length,
      listos: list.filter(i => i.done).length, atrasados: list.filter(i => i.tarde).length };
  });
  const cur = rs[current - 1];
  // `items`, `listos`, `total` = the current ronda (what an older tablet screen reads).
  return { date, today, current, rondas: rs, grupos: GRUPOS.filter(g => its.some(i => i.grupo === g)),
    items: cur.items, total: cur.total, listos: cur.listos, atrasados: rs.reduce((a, r) => a + r.atrasados, 0) };
}

// ---------------------------------------------------------------- reviews --
// Sabor, Olfato, Textura, Apariencia. prep_reviews also has a legacy `sazon`
// column (NOT NULL, from the first version): it's never read and is filled
// with the sabor score so the table needs no rebuild.
const ASPECTOS = ['sabor', 'olfato', 'textura', 'apariencia'];
const FRACCIONES = [0.25, 0.5, 0.75, 1];
// Any aspect rated 1 (malo) means the batch is thrown out: then how much of
// the inserto is required. Otherwise it's listo.
function checkReview(r) {
  const out = {};
  for (const a of ASPECTOS) {
    const v = Number(r[a]);
    if (![1, 2, 3, 4].includes(v)) throw fail('Califica los 4 aspectos.');
    out[a] = v;
  }
  const malo = ASPECTOS.some(a => out[a] === 1);
  out.resultado = malo ? 'tirado' : 'listo';
  if (malo) {
    out.fraccion = Number(r.fraccion);
    if (!FRACCIONES.includes(out.fraccion)) throw fail('Indica cuánto del inserto se tiró.');
  }
  return out;
}

// ------------------------------------------------------------------ marks --
// marks: [{ client_uid, item_id, done, date, device_ts }]; device_now lets an
// offline tap keep its real time (the tablet clock is corrected by its drift).
function saveMarks(locationId, who, marks, deviceNow) {
  if (!Array.isArray(marks) || !marks.length) return { saved: 0, duplicates: 0 };
  if (marks.length > 500) throw fail('Demasiadas marcas en un envío');
  const now = Date.now(), today = businessDate(now);
  const drift = Number.isFinite(Date.parse(deviceNow || '')) ? Date.parse(deviceNow) - now : 0;
  let saved = 0, duplicates = 0, rejected = 0;
  tx(() => {
    for (const m of marks) {
      const uid = String(m.client_uid || '').slice(0, 80) || null;
      if (uid && (db.prepare('SELECT 1 x FROM prep_marks WHERE client_uid = ?').get(uid)
        || db.prepare('SELECT 1 x FROM prep_reviews WHERE client_uid = ?').get(uid))) { duplicates++; continue; }
      const it = db.prepare('SELECT id FROM prep_items WHERE id = ?').get(Number(m.item_id));
      if (!it) continue;                                          // item removed meanwhile: nothing to mark
      // A malformed review is skipped, not thrown: one bad entry must not
      // block the rest of the tablet's queue forever.
      let rv = null;
      if (m.review) { try { rv = checkReview(m.review); } catch { rejected++; continue; } }
      const date = badDate(m.date) ? today : m.date;
      if (date > today || date < addDays(today, -1)) continue;     // only today, or yesterday's late upload
      let at = now; let offline = 0;
      const dts = Date.parse(m.device_ts || '');
      if (Number.isFinite(dts)) {
        at = Math.min(now, dts - drift);
        if (now - at > 2 * 60e3) offline = 1;
        if (now - at > 2 * 864e5) at = now;
      }
      const devTs = m.device_ts ? String(m.device_ts).slice(0, 40) : null;
      // The ronda the tablet was on; an older screen that doesn't send one gets
      // the ronda its tap time falls in.
      const ronda = [1, 2, 3].includes(Number(m.ronda)) ? Number(m.ronda) : rondaAt(locationId, date, at);
      if (rv) {
        const r = db.prepare(`INSERT INTO prep_reviews (location_id, item_id, business_date, sazon, sabor, olfato, textura, apariencia,
            resultado, gerente_id, tablet_id, client_uid, reviewed_at, device_ts, offline, ronda) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(locationId, it.id, date, rv.sabor, rv.sabor, rv.olfato, rv.textura, rv.apariencia, rv.resultado,
            who.gerenteId || null, who.tabletId || null, uid, toSql(at), devTs, offline, ronda);
        if (rv.resultado === 'tirado') {
          db.prepare(`INSERT INTO prep_waste (review_id, location_id, item_id, business_date, fraccion, gerente_id, thrown_at, ronda)
            VALUES (?,?,?,?,?,?,?,?)`).run(r.lastInsertRowid, locationId, it.id, date, rv.fraccion, who.gerenteId || null, toSql(at), ronda);
          saved++; continue;                                       // thrown out: the item is still not ready
        }
      }
      db.prepare(`INSERT INTO prep_marks (location_id, item_id, business_date, done, gerente_id, tablet_id, client_uid, marked_at, device_ts, offline, ronda)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(locationId, it.id, date, m.done || rv ? 1 : 0, who.gerenteId || null, who.tabletId || null,
        rv ? `${uid}:m` : uid, toSql(at), devTs, offline, ronda);
      saved++;
    }
  });
  return { saved, duplicates, rejected };
}

function history({ locationIds, from, to, itemId = null, grupo = null, limit = 2000 }) {
  if (!locationIds.length) return [];
  const args = [...locationIds, from, to];
  let extra = '';
  if (itemId) { extra += ' AND m.item_id = ?'; args.push(itemId); }
  if (grupo) { extra += ' AND i.grupo = ?'; args.push(grupo); }
  return db.prepare(
    `SELECT m.id, m.business_date, COALESCE(m.ronda, 1) ronda, m.marked_at, m.done, m.offline, i.nombre item, i.grupo, l.name sucursal, m.location_id,
            COALESCE(g.name, '—') quien, r.sabor, r.olfato, r.textura, r.apariencia
       FROM prep_marks m JOIN prep_items i ON i.id = m.item_id JOIN locations l ON l.id = m.location_id
       LEFT JOIN gerentes g ON g.id = m.gerente_id
       LEFT JOIN prep_reviews r ON m.client_uid = r.client_uid || ':m'
      WHERE m.location_id IN (${locationIds.map(() => '?').join(',')}) AND m.business_date BETWEEN ? AND ? ${extra}
      ORDER BY m.marked_at DESC, m.id DESC LIMIT ${Number(limit) || 2000}`).all(...args);
}

// ------------------------------------------------------------------ merma --
const ASPECTO_LABEL = { sabor: 'Sabor', olfato: 'Olfato', textura: 'Textura', apariencia: 'Apariencia' };
function merma({ locationIds, from, to }) {
  if (!locationIds.length) return { rows: [], porItem: [], porAspecto: {} };
  const rows = db.prepare(
    `SELECT w.id, w.business_date, COALESCE(w.ronda, 1) ronda, w.thrown_at, w.fraccion, i.nombre item, i.grupo, l.name sucursal, w.location_id,
            COALESCE(g.name, '—') quien, r.sabor, r.olfato, r.textura, r.apariencia, r.offline
       FROM prep_waste w JOIN prep_reviews r ON r.id = w.review_id JOIN prep_items i ON i.id = w.item_id
       JOIN locations l ON l.id = w.location_id LEFT JOIN gerentes g ON g.id = w.gerente_id
      WHERE w.location_id IN (${locationIds.map(() => '?').join(',')}) AND w.business_date BETWEEN ? AND ?
      ORDER BY w.thrown_at DESC, w.id DESC LIMIT 2000`).all(...locationIds, from, to)
    .map(r => ({ ...r, malos: ASPECTOS.filter(a => r[a] === 1).map(a => ASPECTO_LABEL[a]) }));
  const by = new Map(), porAspecto = Object.fromEntries(Object.values(ASPECTO_LABEL).map(l => [l, 0]));
  for (const r of rows) {
    const k = r.item;
    const x = by.get(k) || { item: r.item, grupo: r.grupo, veces: 0, insertos: 0 };
    x.veces++; x.insertos += r.fraccion; by.set(k, x);
    for (const m of r.malos) porAspecto[m]++;
  }
  return { rows, porItem: [...by.values()].sort((a, b) => b.insertos - a.insertos || b.veces - a.veces), porAspecto };
}

// ------------------------------------------------------------------ items --
function saveItem(id, b) {
  const nombre = b.nombre !== undefined ? String(b.nombre).trim().replace(/\s+/g, ' ').slice(0, 60) : undefined;
  if (nombre !== undefined && !nombre) throw fail('Falta el nombre');
  const grupo = b.grupo;
  if (grupo !== undefined && !GRUPOS.includes(grupo)) throw fail('Grupo inválido');
  if (!id) {
    if (!nombre || !grupo) throw fail('Nombre y grupo son obligatorios');
    const orden = db.prepare('SELECT COALESCE(MAX(orden), -1) + 1 o FROM prep_items WHERE grupo = ?').get(grupo).o;
    return db.prepare("INSERT INTO prep_items (nombre, grupo, orden, fuente) VALUES (?, ?, ?, 'manual') RETURNING *").get(nombre, grupo, orden);
  }
  const cur = db.prepare('SELECT * FROM prep_items WHERE id = ?').get(Number(id));
  if (!cur) throw fail('No encontrado', 404);
  db.prepare('UPDATE prep_items SET nombre = ?, grupo = ?, activo = ? WHERE id = ?').run(
    nombre ?? cur.nombre, grupo ?? cur.grupo, b.activo === undefined ? cur.activo : (b.activo ? 1 : 0), cur.id);
  return db.prepare('SELECT * FROM prep_items WHERE id = ?').get(cur.id);
}

module.exports = { RONDAS_DEFAULT, rondas, saveRondas, rondaAt, ASPECTOS, FRACCIONES, checkReview, merma, GRUPOS, DEFAULT_CUTOFF, seedIfEmpty, items, cutoffs, saveCutoffs, cutoffMs, board, saveMarks, history, saveItem, businessDate, sqlMs };
