// Inventario: stock levels, counts and "what to buy".
//
//   insumo_niveles            per sucursal × insumo: mínimo, recomendado, zona
//   inventario_conteos        one row per count (who, when, offline or not)
//   inventario_conteo_lineas  what was counted, in base units + what was typed
//
// Nothing here is a cost: suppliers and prices are read from compras on every
// request, never stored. A count is never overwritten; the latest count of an
// insumo is its stock, plus whatever compras of it were logged after the count.
'use strict';
const { db } = require('../db');
const { addDays, todayStr } = require('../lib/dates');
const inv = require('./core');

const { fail } = inv;
const round4 = n => Math.round(n * 10000) / 10000;
const MAX_ZONA = 40;
const CHEAPER = 0.9;                // another supplier ≥10 % cheaper gets a line
const sqlNow = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const toSql = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

function tx(fn) {
  db.exec('BEGIN');
  try { const out = fn(); db.exec('COMMIT'); return out; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

function presentaciones() {
  const out = {};
  for (const p of db.prepare('SELECT id, insumo_id, nombre, factor FROM insumo_presentaciones ORDER BY factor, id').all())
    (out[p.insumo_id] = out[p.insumo_id] || []).push({ id: p.id, nombre: p.nombre, factor: p.factor });
  return out;
}

// ------------------------------------------------------------------ levels --
// The whole active catalog with this sucursal's levels (null when not set).
function niveles(locationId) {
  const pres = presentaciones();
  const lv = Object.fromEntries(db.prepare('SELECT * FROM insumo_niveles WHERE location_id = ?').all(locationId).map(r => [r.insumo_id, r]));
  return db.prepare(
    `SELECT id, nombre, categoria, unidad_base FROM insumos WHERE activo = 1 AND merged_into IS NULL ORDER BY categoria, nombre`).all()
    .map(i => {
      const l = lv[i.id];
      return { ...i, presentaciones: pres[i.id] || [],
        minimo: l ? l.minimo : null, recomendado: l ? l.recomendado : null, zona: l ? l.zona : null };
    });
}

const numOrNull = v => (v === null || v === undefined || String(v).trim() === '') ? null : Number(v);

// rows: [{insumo_id, minimo, recomendado, zona}]. An empty recomendado takes
// the insumo out of the count (its level row is removed).
function saveNiveles(locationId, rows) {
  if (!Array.isArray(rows) || !rows.length) throw fail('Nada que guardar.');
  const clean = rows.map(r => {
    const ins = inv.resolveInsumo(r.insumo_id);
    if (!ins || !ins.activo) throw fail('Uno de los insumos ya no existe.', 404);
    const rec = numOrNull(r.recomendado), min = numOrNull(r.minimo);
    if (rec === null) return { insumo_id: ins.id, off: true };
    if (!Number.isFinite(rec) || rec <= 0) throw fail(`${ins.nombre}: el recomendado debe ser mayor a 0.`);
    const m = min === null ? 0 : min;
    if (!Number.isFinite(m) || m < 0) throw fail(`${ins.nombre}: el mínimo no puede ser negativo.`);
    if (m > rec) throw fail(`${ins.nombre}: el mínimo (${m}) no puede ser mayor que el recomendado (${rec}).`);
    const zona = String(r.zona || '').trim().slice(0, MAX_ZONA) || null;
    return { insumo_id: ins.id, minimo: m, recomendado: rec, zona };
  });
  tx(() => {
    for (const r of clean) {
      if (r.off) { db.prepare('DELETE FROM insumo_niveles WHERE location_id = ? AND insumo_id = ?').run(locationId, r.insumo_id); continue; }
      db.prepare(
        `INSERT INTO insumo_niveles (location_id, insumo_id, minimo, recomendado, zona, updated_at)
         VALUES (?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(location_id, insumo_id) DO UPDATE SET minimo = excluded.minimo, recomendado = excluded.recomendado,
           zona = excluded.zona, updated_at = excluded.updated_at`).run(locationId, r.insumo_id, r.minimo, r.recomendado, r.zona);
    }
  });
  return niveles(locationId);
}

// What the gerente counts: only insumos with a level here, grouped by zona.
function hoja(locationId) {
  const pres = presentaciones();
  const last = latestCounts(locationId);
  const items = db.prepare(
    `SELECT i.id, i.nombre, i.categoria, i.unidad_base, n.zona, n.minimo, n.recomendado
       FROM insumo_niveles n JOIN insumos i ON i.id = n.insumo_id
      WHERE n.location_id = ? AND i.activo = 1 AND i.merged_into IS NULL
      ORDER BY COALESCE(n.zona, 'zzz'), i.nombre`).all(locationId)
    .map(i => ({ ...i, presentaciones: pres[i.id] || [], ultimo: last[i.id] ? last[i.id].qty : null }));
  return { items, ultimo: ultimoConteo(locationId) };
}

// ------------------------------------------------------------------ counts --
// lineas: [{insumo_id, cantidad, presentacion_id|null}] — blanks are skipped
// (not counted), a typed 0 is a real zero.
// device_ts/device_now let an offline count keep its real time: the tablet's
// clock is corrected by how far off it was at upload, like the checador.
function saveConteo(locationId, who, body) {
  const uid = String(body.client_uid || '').slice(0, 80) || null;
  if (uid) {
    const dup = db.prepare('SELECT id, location_id FROM inventario_conteos WHERE client_uid = ?').get(uid);
    if (dup) {
      if (dup.location_id !== locationId) throw fail('Conteo de otra sucursal.', 409);
      return { id: dup.id, duplicate: true };
    }
  }
  const lineas = [];
  for (const l of Array.isArray(body.lineas) ? body.lineas : []) {
    const qty = numOrNull(l.cantidad);
    if (qty === null) continue;
    const ins = inv.resolveInsumo(l.insumo_id);
    if (!ins) throw fail('Un insumo del conteo ya no existe.', 404);
    if (!Number.isFinite(qty) || qty < 0) throw fail(`${ins.nombre}: cantidad inválida.`);
    let factor = 1, presNombre = null;
    if (l.presentacion_id) {
      const p = db.prepare('SELECT nombre, factor FROM insumo_presentaciones WHERE id = ? AND insumo_id = ?').get(Number(l.presentacion_id), ins.id);
      if (!p) throw fail(`${ins.nombre}: esa presentación ya no existe.`);
      factor = p.factor; presNombre = p.nombre;
    }
    lineas.push({ insumo_id: ins.id, cantidad: qty, factor, presentacion_nombre: presNombre, cantidad_base: round4(qty * factor) });
  }
  if (!lineas.length) throw fail('Escribe al menos una cantidad.');

  const now = Date.now();
  let at = now, offline = 0;
  const dts = Date.parse(body.device_ts || ''), dnow = Date.parse(body.device_now || '');
  if (Number.isFinite(dts) && Number.isFinite(dnow)) {
    at = Math.min(now, now - (dnow - dts));
    if (now - at > 2 * 60e3) offline = 1;
    if (now - at > 7 * 864e5) at = now;        // nonsense clock: use upload time
  }
  const id = tx(() => {
    const r = db.prepare(
      `INSERT INTO inventario_conteos (location_id, client_uid, gerente_id, usuario_id, contado_en, device_ts, offline, notas)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(locationId, uid, who.gerenteId || null, who.userId || null, toSql(at),
      body.device_ts ? String(body.device_ts).slice(0, 40) : null, offline, String(body.notas || '').slice(0, 500) || null);
    const ins = db.prepare(
      `INSERT INTO inventario_conteo_lineas (conteo_id, insumo_id, cantidad_base, cantidad, presentacion_nombre, factor) VALUES (?, ?, ?, ?, ?, ?)`);
    for (const l of lineas) ins.run(r.lastInsertRowid, l.insumo_id, l.cantidad_base, l.cantidad, l.presentacion_nombre, l.factor);
    return Number(r.lastInsertRowid);
  });
  return { id, duplicate: false };
}

function ultimoConteo(locationId) {
  const c = db.prepare(
    `SELECT c.id, c.contado_en, c.offline, g.name gerente, u.name usuario,
            (SELECT COUNT(*) FROM inventario_conteo_lineas WHERE conteo_id = c.id) lineas
       FROM inventario_conteos c LEFT JOIN gerentes g ON g.id = c.gerente_id LEFT JOIN users u ON u.id = c.usuario_id
      WHERE c.location_id = ? ORDER BY c.contado_en DESC, c.id DESC LIMIT 1`).get(locationId);
  if (!c) return null;
  return { id: c.id, contado_en: c.contado_en, offline: !!c.offline, quien: c.gerente || c.usuario || '—', lineas: c.lineas,
    dias: Math.max(0, Math.floor((Date.now() - Date.parse(c.contado_en.replace(' ', 'T') + 'Z')) / 864e5)) };
}

// Latest count of each insumo here (a count may cover only part of the list).
function latestCounts(locationId) {
  const out = {};
  for (const r of db.prepare(
    `SELECT l.insumo_id, c.id conteo_id, c.contado_en, SUM(l.cantidad_base) qty
       FROM inventario_conteo_lineas l JOIN inventario_conteos c ON c.id = l.conteo_id
      WHERE c.location_id = ? GROUP BY c.id, l.insumo_id ORDER BY c.contado_en DESC, c.id DESC`).all(locationId)) {
    if (!out[r.insumo_id]) out[r.insumo_id] = { qty: r.qty, conteo_id: r.conteo_id, contado_en: r.contado_en };
  }
  return out;
}

function historial(locationId, limit = 30) {
  return db.prepare(
    `SELECT c.id, c.contado_en, c.offline, g.name gerente, u.name usuario,
            (SELECT COUNT(*) FROM inventario_conteo_lineas WHERE conteo_id = c.id) lineas
       FROM inventario_conteos c LEFT JOIN gerentes g ON g.id = c.gerente_id LEFT JOIN users u ON u.id = c.usuario_id
      WHERE c.location_id = ? ORDER BY c.contado_en DESC, c.id DESC LIMIT ?`).all(locationId, limit)
    .map(c => ({ id: c.id, contado_en: c.contado_en, offline: !!c.offline, quien: c.gerente || c.usuario || '—', lineas: c.lineas }));
}

function conteoDetalle(locationId, id) {
  const c = db.prepare('SELECT * FROM inventario_conteos WHERE id = ? AND location_id = ?').get(Number(id), locationId);
  if (!c) throw fail('No encontrado', 404);
  return { ...historial(locationId, 1000).find(h => h.id === c.id),
    lineas: db.prepare(
      `SELECT l.*, i.nombre, i.unidad_base FROM inventario_conteo_lineas l JOIN insumos i ON i.id = l.insumo_id
        WHERE l.conteo_id = ? ORDER BY i.nombre`).all(c.id) };
}

// ---------------------------------------------------------------- shortages --
// Most-used supplier of an insumo (ties → most recent), with its last price,
// plus another one when it was ≥10 % cheaper. Looks at this sucursal's compras
// of the last 90 days first, then every sucursal, then older history.
function proveedorSugerido(insumoId, locationId) {
  const since = addDays(todayStr(), -90);
  const q = (where, args) => db.prepare(
    `SELECT c.proveedor_id, p.nombre, c.id compra_id, c.fecha, l.id linea_id, l.costo_unitario_base precio
       FROM compra_lineas l JOIN compras c ON c.id = l.compra_id JOIN proveedores p ON p.id = c.proveedor_id
      WHERE l.insumo_id = ? AND ${where} ORDER BY c.fecha DESC, l.id DESC`).all(insumoId, ...args);
  const pools = [
    ['esta sucursal', () => q('c.location_id = ? AND c.fecha >= ?', [locationId, since])],
    ['otra sucursal', () => q('c.fecha >= ?', [since])],
    ['historial', () => q('c.location_id = ?', [locationId])],
    ['historial', () => q('1 = 1', [])]
  ];
  for (const [fuente, get] of pools) {
    const rows = get();
    if (!rows.length) continue;
    const by = new Map();
    for (const r of rows) {                         // rows are newest first
      let p = by.get(r.proveedor_id);
      if (!p) by.set(r.proveedor_id, p = { id: r.proveedor_id, nombre: r.nombre, compras: new Set(), ultimo: r.fecha, precio: r.precio });
      p.compras.add(r.compra_id);
    }
    const list = [...by.values()].map(p => ({ ...p, compras: p.compras.size }));
    list.sort((a, b) => b.compras - a.compras || String(b.ultimo).localeCompare(String(a.ultimo)));
    const top = list[0];
    const cheaper = list.slice(1).filter(p => p.precio <= top.precio * CHEAPER).sort((a, b) => a.precio - b.precio)[0] || null;
    return { id: top.id, nombre: top.nombre, precio: top.precio, ultimo: top.ultimo, compras: top.compras, fuente,
      mas_barato: cheaper ? { id: cheaper.id, nombre: cheaper.nombre, precio: cheaper.precio, ultimo: cheaper.ultimo } : null };
  }
  return null;
}

// The presentación this insumo is usually bought in (here first), to round
// "comprar 18 kg" into "≈ 2 Cajas".
function presentacionHabitual(insumoId, locationId) {
  const q = (extra, args) => db.prepare(
    `SELECT l.presentacion_nombre nombre, l.factor_snapshot factor, COUNT(*) n, MAX(c.fecha) f
       FROM compra_lineas l JOIN compras c ON c.id = l.compra_id
      WHERE l.insumo_id = ? AND l.presentacion_nombre IS NOT NULL AND l.factor_snapshot > 0 ${extra}
      GROUP BY l.presentacion_nombre, l.factor_snapshot ORDER BY n DESC, f DESC LIMIT 1`).get(insumoId, ...args);
  return q('AND c.location_id = ?', [locationId]) || q('', []) || null;
}

// prices: false for the gerente (they never see price data).
function faltantes(locationId, { prices = true } = {}) {
  const last = latestCounts(locationId);
  const rows = db.prepare(
    `SELECT i.id, i.nombre, i.categoria, i.unidad_base, n.zona, n.minimo, n.recomendado
       FROM insumo_niveles n JOIN insumos i ON i.id = n.insumo_id
      WHERE n.location_id = ? AND i.activo = 1 AND i.merged_into IS NULL`).all(locationId);
  const boughtSince = db.prepare(
    `SELECT COALESCE(SUM(l.cantidad_base), 0) q FROM compra_lineas l JOIN compras c ON c.id = l.compra_id
      WHERE l.insumo_id = ? AND c.location_id = ? AND c.creado_en > ?`);
  const items = [], sinContar = [];
  for (const r of rows) {
    const c = last[r.id];
    if (!c) { sinContar.push({ id: r.id, nombre: r.nombre, zona: r.zona }); continue; }
    const comprado = round4(boughtSince.get(r.id, locationId, c.contado_en).q);
    const disponible = round4(c.qty + comprado);
    const falta = round4(Math.max(0, r.recomendado - disponible));
    if (falta <= 0) continue;
    const urgente = disponible < r.minimo;
    const pres = presentacionHabitual(r.id, locationId);
    const prov = proveedorSugerido(r.id, locationId);
    const item = { insumo_id: r.id, nombre: r.nombre, categoria: r.categoria, unidad: r.unidad_base, zona: r.zona,
      minimo: r.minimo, recomendado: r.recomendado, contado: c.qty, contado_en: c.contado_en, comprado_desde: comprado,
      disponible, falta, urgente,
      sugerido: pres ? { presentacion: pres.nombre, factor: pres.factor, cantidad: Math.ceil(falta / pres.factor - 1e-9) } : null,
      proveedor: prov };
    if (!prices && prov) {
      item.proveedor = { nombre: prov.nombre, fuente: prov.fuente, mas_barato: prov.mas_barato ? { nombre: prov.mas_barato.nombre } : null };
    }
    if (prices && prov) item.costo_estimado = Math.round(falta * prov.precio * 100) / 100;
    items.push(item);
  }
  // urgent first, then by how far below the recommended level (as a share)
  items.sort((a, b) => (b.urgente - a.urgente) || (b.falta / b.recomendado - a.falta / a.recomendado) || a.nombre.localeCompare(b.nombre));
  return { items, sin_contar: sinContar, ultimo: ultimoConteo(locationId), generado: sqlNow() };
}

// Current stock of every insumo this sucursal tracks (has a level or was
// counted): latest count + compras logged after it, against its levels.
// estado: urgente (< mínimo) · bajo (< recomendado) · ok · sin_contar.
function stockActual(locationId) {
  const last = latestCounts(locationId);
  const lv = Object.fromEntries(db.prepare('SELECT * FROM insumo_niveles WHERE location_id = ?').all(locationId).map(r => [r.insumo_id, r]));
  const ids = new Set([...Object.keys(lv), ...Object.keys(last)].map(Number));
  const boughtSince = db.prepare(
    `SELECT COALESCE(SUM(l.cantidad_base), 0) q FROM compra_lineas l JOIN compras c ON c.id = l.compra_id
      WHERE l.insumo_id = ? AND c.location_id = ? AND c.creado_en > ?`);
  const lastPrice = db.prepare(
    `SELECT l.costo_unitario_base p FROM compra_lineas l JOIN compras c ON c.id = l.compra_id
      WHERE l.insumo_id = ? ORDER BY (c.location_id = ?) DESC, c.fecha DESC, l.id DESC LIMIT 1`);
  const items = [];
  for (const id of ids) {
    const ins = db.prepare('SELECT id, nombre, categoria, unidad_base FROM insumos WHERE id = ? AND activo = 1 AND merged_into IS NULL').get(id);
    if (!ins) continue;
    const n = lv[id] || null, c = last[id] || null;
    const comprado = c ? round4(boughtSince.get(id, locationId, c.contado_en).q) : 0;
    const disponible = c ? round4(c.qty + comprado) : null;
    const estado = !c ? 'sin_contar' : n && disponible < n.minimo ? 'urgente' : n && disponible < n.recomendado ? 'bajo' : 'ok';
    const p = lastPrice.get(id, locationId);
    items.push({ insumo_id: id, nombre: ins.nombre, categoria: ins.categoria, unidad: ins.unidad_base, zona: n ? n.zona : null,
      minimo: n ? n.minimo : null, recomendado: n ? n.recomendado : null,
      contado: c ? c.qty : null, contado_en: c ? c.contado_en : null, comprado_desde: comprado, disponible, estado,
      valor: disponible !== null && p ? Math.round(disponible * p.p * 100) / 100 : null });
  }
  const ORDER = { urgente: 0, bajo: 1, ok: 2, sin_contar: 3 };
  items.sort((a, b) => ORDER[a.estado] - ORDER[b.estado] || String(a.zona || 'zzz').localeCompare(String(b.zona || 'zzz')) || a.nombre.localeCompare(b.nombre));
  const count = e => items.filter(i => i.estado === e).length;
  return { items, ultimo: ultimoConteo(locationId),
    resumen: { urgente: count('urgente'), bajo: count('bajo'), ok: count('ok'), sin_contar: count('sin_contar'),
      valor: Math.round(items.reduce((s2, i) => s2 + (i.valor || 0), 0) * 100) / 100 } };
}

// Plain text for WhatsApp, grouped by supplier.
function textoLista(locationName, f) {
  const fmt = n => String(round4(n)).replace(/\.0+$/, '');
  const groups = new Map();
  for (const i of f.items) {
    const k = i.proveedor ? i.proveedor.nombre : 'Sin proveedor conocido';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
  }
  const lines = [`Lista de compras · ${locationName}`];
  for (const [prov, list] of groups) {
    lines.push('', `*${prov}*`);
    for (const i of list) {
      const s = i.sugerido ? ` (≈ ${i.sugerido.cantidad} ${i.sugerido.presentacion})` : '';
      lines.push(`${i.urgente ? '🔴 ' : '• '}${i.nombre}: ${fmt(i.falta)} ${i.unidad}${s}`);
    }
  }
  return lines.join('\n');
}

module.exports = { niveles, saveNiveles, hoja, saveConteo, ultimoConteo, latestCounts, historial, conteoDetalle,
  proveedorSugerido, presentacionHabitual, faltantes, textoLista, stockActual };
