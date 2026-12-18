// Inventario stock: levels per sucursal, counts from the gerente tablet
// (offline, no duplicates, never overwritten), what to buy, suggested supplier
// from compras (never stored), no prices for gerentes, merges, money untouched.
// Run: node scripts/stock-tests.js   (boots the real server on a temp db)
process.env.DATA_DIR = process.env.DATA_DIR || '/tmp/aldia-stock-tests';
process.env.PORT = process.env.PORT || '4619';
delete process.env.SETUP_CODE;
require('node:fs').rmSync(process.env.DATA_DIR, { recursive: true, force: true });
const { db } = require('../src/db');
require('../server.js');
const calc = require('../src/calc');
const inv = require('../src/inventario/core');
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
const today = todayStr();

(async () => {
  await new Promise(r => setTimeout(r, 400));
  const owner = client();
  await owner('POST', '/setup', { name: 'Diego', email: 'd@t.mx', password: 'password123', locationName: 'Bugo MTY' });
  await owner('POST', '/locations', { name: 'Bugo TRC' });
  const [MTY, TRC] = db.prepare('SELECT id FROM locations ORDER BY id').all().map(r => r.id);
  await owner('POST', '/gerente-admin/gerentes', { name: 'Ana', pin: '1234', location_ids: [MTY] });
  const ana = q1(`SELECT id FROM gerentes WHERE name='Ana'`).id;

  const mk = (nombre, categoria, unidad_base) => inv.findOrCreateInsumo({ nombre, categoria, unidad_base }, { userId: 1 }).insumo;
  const papa = mk('Papa', 'Abarrotes', 'kg'), queso = mk('Queso', 'Lácteos', 'kg'), vasos = mk('Vasos 16oz', 'Desechables', 'pieza'),
    sal = mk('Sal', 'Abarrotes', 'kg'), salFina = mk('Sal fina', 'Abarrotes', 'kg'), nuevo = mk('Chile morrón', 'Abarrotes', 'kg');
  const caja = inv.findOrCreatePresentacion(papa.id, { nombre: 'Costal', factor: 10 });
  const paq = inv.findOrCreatePresentacion(vasos.id, { nombre: 'Paquete', factor: 50 });

  // purchase history (logged a day ago, so it is before any count below)
  const buy = (loc, day, prov, lineas) => inv.saveCompra({ locationId: loc, userId: 1, name: 'Diego' },
    { fecha: addDays(today, -day), proveedor_nombre: prov, lineas });
  buy(MTY, 20, 'Central A', [{ insumo_id: papa.id, presentacion_id: caja.id, cantidad: 2, total: 400 }]);     // $20/kg
  buy(MTY, 12, 'Central A', [{ insumo_id: papa.id, presentacion_id: caja.id, cantidad: 2, total: 440 }]);     // $22/kg
  buy(MTY, 5, 'Mercado B', [{ insumo_id: papa.id, presentacion_id: caja.id, cantidad: 1, total: 180 }]);      // $18/kg, 18% cheaper
  buy(TRC, 8, 'Lácteos TRC', [{ insumo_id: queso.id, cantidad: 5, total: 900 }]);                          // only TRC buys queso
  buy(MTY, 30, 'Desechables X', [{ insumo_id: vasos.id, presentacion_id: paq.id, cantidad: 4, total: 400 }]);
  buy(MTY, 3, 'Desechables Y', [{ insumo_id: vasos.id, presentacion_id: paq.id, cantidad: 4, total: 380 }]);   // tie 1–1 → most recent wins
  db.exec(`UPDATE compras SET creado_en = datetime('now', '-1 day')`);
  const sumBefore = JSON.stringify(calc.summary(MTY, addDays(today, -40), today));
  const costsBefore = q1('SELECT COUNT(*) c, SUM(amount) s FROM oneoff_costs');

  console.log('== admin: levels per sucursal ==');
  const L = `?location=${MTY}`;
  let r = await owner('GET', `/inventario/niveles${L}`);
  chk('catalog with no levels yet', [200, null], [r.status, r.json.insumos.find(i => i.id === papa.id).recomendado]);
  chk('min > rec refused', 400, (await owner('PUT', `/inventario/niveles${L}`, { location_id: MTY, rows: [{ insumo_id: papa.id, minimo: 50, recomendado: 30 }] })).status);
  chk('rec 0 refused', 400, (await owner('PUT', `/inventario/niveles${L}`, { location_id: MTY, rows: [{ insumo_id: papa.id, minimo: 0, recomendado: 0 }] })).status);
  chk('other owner\'s sucursal refused', 403, (await owner('GET', '/inventario/niveles?location=999')).status);
  r = await owner('PUT', `/inventario/niveles${L}`, { location_id: MTY, rows: [
    { insumo_id: papa.id, minimo: 10, recomendado: 40, zona: 'Bodega' },
    { insumo_id: queso.id, minimo: 2, recomendado: 6, zona: 'Refri' },
    { insumo_id: vasos.id, minimo: 100, recomendado: 300, zona: 'Bodega' },
    { insumo_id: sal.id, minimo: 1, recomendado: 3, zona: 'Alacena' },
    { insumo_id: salFina.id, minimo: 1, recomendado: 2, zona: 'Alacena' },
    { insumo_id: nuevo.id, minimo: 1, recomendado: 2, zona: 'Refri' }] });
  chk('saved', [200, 40], [r.status, r.json.insumos.find(i => i.id === papa.id).recomendado]);
  chk('levels are per sucursal (TRC has none)', 0, q1('SELECT COUNT(*) c FROM insumo_niveles WHERE location_id = ?', TRC).c);
  await owner('PUT', `/inventario/niveles?location=${TRC}`, { location_id: TRC, rows: [{ insumo_id: papa.id, minimo: 5, recomendado: 8 }] });
  r = await owner('PUT', `/inventario/niveles${L}`, { location_id: MTY, rows: [{ insumo_id: nuevo.id, recomendado: '' }] });
  chk('blank recomendado removes it from the count', null, r.json.insumos.find(i => i.id === nuevo.id).recomendado);

  console.log('== tablet: the count sheet ==');
  const tab = client();
  await tab('POST', '/login', { email: 'd@t.mx', password: 'password123' });
  await tab('POST', '/gerente-admin/tablets/register', { location_id: MTY, name: 'Cocina' });
  await tab('POST', '/logout');
  chk('no PIN, no inventario', 401, (await tab('GET', '/g/inventario')).status);
  const G = { 'X-Gerente': (await tab('POST', '/g/pin', { pin: '1234' })).json.token };
  r = await tab('GET', '/g/inventario', null, G);
  chk('only insumos with a level here, grouped by zona', ['Sal', 'Sal fina', 'Papa', 'Vasos 16oz', 'Queso'], r.json.items.map(i => i.nombre));
  chk('presentaciones come along', 'Costal', r.json.items.find(i => i.id === papa.id).presentaciones[0].nombre);
  chk('never counted', [null, 5], [r.json.ultimo, r.json.faltantes.sin_contar.length]);

  console.log('== saving a count ==');
  chk('empty count refused', 400, (await tab('POST', '/g/inventario/conteos', { client_uid: 'x0', lineas: [{ insumo_id: papa.id, cantidad: '' }] }, G)).status);
  chk('negative refused', 400, (await tab('POST', '/g/inventario/conteos', { client_uid: 'x1', lineas: [{ insumo_id: papa.id, cantidad: -1 }] }, G)).status);
  chk('a presentación of another insumo refused', 400,
    (await tab('POST', '/g/inventario/conteos', { client_uid: 'x2', lineas: [{ insumo_id: queso.id, cantidad: 1, presentacion_id: caja.id }] }, G)).status);
  const body1 = { client_uid: 'c1', device_ts: new Date().toISOString(), device_now: new Date().toISOString(), lineas: [
    { insumo_id: papa.id, cantidad: 1, presentacion_id: caja.id },   // 10 kg — below the 10 kg minimum? equal → not urgent
    { insumo_id: queso.id, cantidad: 1 },                             // 1 < 2 → urgent
    { insumo_id: vasos.id, cantidad: 6, presentacion_id: paq.id },    // 300 → full
    { insumo_id: sal.id, cantidad: 0 },                               // a typed zero is a real zero
    { insumo_id: salFina.id, cantidad: '' }] };                       // blank = not counted
  r = await tab('POST', '/g/inventario/conteos', body1, G);
  chk('saved', [200, false], [r.status, r.json.duplicate]);
  const c1 = r.json.id;
  chk('who counted is recorded', [ana, 0], [q1('SELECT gerente_id g FROM inventario_conteos WHERE id = ?', c1).g, q1('SELECT offline o FROM inventario_conteos WHERE id = ?', c1).o]);
  chk('stored in base units + what was typed', [10, 1, 'Costal'],
    Object.values(q1('SELECT cantidad_base, cantidad, presentacion_nombre FROM inventario_conteo_lineas WHERE conteo_id = ? AND insumo_id = ?', c1, papa.id)));
  chk('blank line not stored', 4, q1('SELECT COUNT(*) c FROM inventario_conteo_lineas WHERE conteo_id = ?', c1).c);
  r = await tab('POST', '/g/inventario/conteos', body1, G);
  chk('same upload twice = one count', [true, c1, 1], [r.json.duplicate, r.json.id, q1('SELECT COUNT(*) c FROM inventario_conteos').c]);
  chk('levels + counts wrote no cost rows', costsBefore, q1('SELECT COUNT(*) c, SUM(amount) s FROM oneoff_costs'));
  chk('calc.summary() identical', sumBefore, JSON.stringify(calc.summary(MTY, addDays(today, -40), today)));

  console.log('== what to buy ==');
  let f = r.json.faltantes;
  chk('order: urgent first, then most missing (sal 100 %, queso 83 %)', ['Sal', 'Queso', 'Papa'], f.items.map(i => i.nombre));
  const P = f.items.find(i => i.nombre === 'Papa'), Q = f.items.find(i => i.nombre === 'Queso'), S = f.items.find(i => i.nombre === 'Sal');
  chk('papa: 40 − 10 = 30 kg, not urgent (10 is not below 10)', [30, false], [P.falta, P.urgente]);
  chk('rounded to the usual presentación', { presentacion: 'Costal', factor: 10, cantidad: 3 }, P.sugerido);
  chk('sal at 0 is urgent', [true, 3], [S.urgente, S.falta]);
  chk('vasos full → not listed', undefined, f.items.find(i => i.nombre === 'Vasos 16oz'));
  chk('sal fina still never counted', ['Sal fina'], f.sin_contar.map(s => s.nombre));
  chk('supplier: most used (Central A, 2 compras), name only for the gerente', { nombre: 'Central A', fuente: 'esta sucursal', mas_barato: { nombre: 'Mercado B' } }, P.proveedor);
  chk('no prices anywhere in the gerente answer', false, /precio|costo/.test(JSON.stringify(f)));
  chk('queso: only TRC buys it → TRC supplier', ['Lácteos TRC', 'otra sucursal'], [Q.proveedor.nombre, Q.proveedor.fuente]);
  chk('sal: no history', null, S.proveedor);
  chk('whatsapp text grouped by supplier', true, /\*Central A\*\n🔴? ?• Papa: 30 kg \(≈ 3 Costal\)/.test(f.texto) || f.texto.includes('• Papa: 30 kg (≈ 3 Costal)'));
  chk('whatsapp: sin proveedor group', true, f.texto.includes('*Sin proveedor conocido*\n🔴 Sal: 3 kg'));

  r = await owner('GET', `/inventario/faltantes${L}`);
  const PO = r.json.items.find(i => i.nombre === 'Papa');
  chk('admin sees last price of the suggested supplier + cheaper one', [22, 18, 660], [PO.proveedor.precio, PO.proveedor.mas_barato.precio, PO.costo_estimado]);
  chk('admin: history of counts with who', [1, 'Ana'], [r.json.historial.length, r.json.historial[0].quien]);
  r = await owner('GET', `/inventario/conteos/${c1}${L}`);
  chk('count detail', 4, r.json.lineas.length);
  chk('other sucursal cannot read it', 404, (await owner('GET', `/inventario/conteos/${c1}?location=${TRC}`)).status);
  // tie on usage → the most recent supplier
  const vs = require('../src/inventario/stock').proveedorSugerido(vasos.id, MTY);
  chk('tie → most recent supplier', 'Desechables Y', vs.nombre);
  chk('X is 5% pricier, Y→ no "cheaper" line', null, vs.mas_barato);

  console.log('== "ya comprado": compras after the count lower the shortage ==');
  db.prepare(`UPDATE inventario_conteos SET contado_en = datetime('now', '-1 hour') WHERE id = ?`).run(c1);
  buy(MTY, 0, 'Central A', [{ insumo_id: papa.id, presentacion_id: caja.id, cantidad: 2, total: 440 }]);
  buy(TRC, 0, 'Central A', [{ insumo_id: queso.id, cantidad: 9, total: 1500 }]);      // another sucursal's compra doesn't count
  f = (await tab('GET', '/g/inventario', null, G)).json.faltantes;
  chk('papa: 40 − (10 + 20 bought) = 10', [10, 20, 1], (({ falta, comprado_desde, sugerido }) => [falta, comprado_desde, sugerido.cantidad])(f.items.find(i => i.nombre === 'Papa')));
  chk('queso unchanged by TRC compra', 5, f.items.find(i => i.nombre === 'Queso').falta);
  buy(MTY, 0, 'Central A', [{ insumo_id: papa.id, cantidad: 15, total: 330 }]);
  f = (await tab('GET', '/g/inventario', null, G)).json.faltantes;
  chk('papa covered → off the list', undefined, f.items.find(i => i.nombre === 'Papa'));

  console.log('== a new count resets it; old counts are kept ==');
  const ago = new Date(Date.now() - 3 * 3600e3).toISOString();
  r = await tab('POST', '/g/inventario/conteos', { client_uid: 'c2', device_ts: ago, device_now: new Date().toISOString(),
    lineas: [{ insumo_id: papa.id, cantidad: 12 }] }, G);
  const c2 = r.json.id;
  const row2 = q1('SELECT contado_en, offline FROM inventario_conteos WHERE id = ?', c2);
  chk('offline count keeps its real time (≈3 h ago)', [1, true], [row2.offline, Math.abs(Date.parse(row2.contado_en.replace(' ', 'T') + 'Z') - Date.parse(ago)) < 5000]);
  // c2 is older than the compras logged a moment ago → those still count on top
  chk('papa: 12 counted 3 h ago + 35 bought since → nothing to buy', undefined, r.json.faltantes.items.find(i => i.nombre === 'Papa'));
  r = await tab('POST', '/g/inventario/conteos', { client_uid: 'c3', lineas: [{ insumo_id: papa.id, cantidad: 12 }] }, G);
  db.prepare(`UPDATE inventario_conteos SET contado_en = datetime('now', '+1 second') WHERE id = ?`).run(r.json.id);
  f = (await tab('GET', '/g/inventario', null, G)).json.faltantes;
  chk('fresh count of 12 → buy 28 again', 28, f.items.find(i => i.nombre === 'Papa').falta);
  chk('queso still from the first count', 5, f.items.find(i => i.nombre === 'Queso').falta);
  chk('earlier counts untouched', [3, 10], [q1('SELECT COUNT(*) c FROM inventario_conteos').c,
    q1('SELECT cantidad_base q FROM inventario_conteo_lineas WHERE conteo_id = ? AND insumo_id = ?', c1, papa.id).q]);
  chk('nonsense clock (a month ago) → upload time', true,
    (await tab('POST', '/g/inventario/conteos', { client_uid: 'c4', device_ts: '2026-01-01T00:00:00Z', device_now: new Date().toISOString(), lineas: [{ insumo_id: sal.id, cantidad: 1 }] }, G),
     Math.abs(Date.parse(q1(`SELECT contado_en t FROM inventario_conteos WHERE client_uid = 'c4'`).t.replace(' ', 'T') + 'Z') - Date.now()) < 5000));

  console.log('== stock actual (Resumen → Stock actual) ==');
  r = await owner('GET', `/inventario/stock?location=${MTY}`);
  const st = Object.fromEntries(r.json.items.map(i => [i.nombre, i]));
  chk('every tracked insumo listed, counts add up', r.json.items.length,
    r.json.resumen.urgente + r.json.resumen.bajo + r.json.resumen.ok + r.json.resumen.sin_contar);
  chk('queso: counted 1 < mín 2 → urgente', ['urgente', 1], [st.Queso.estado, st.Queso.disponible]);
  chk('vasos: 300 = ideal → ok, valued at last price', ['ok', 300, true], [st['Vasos 16oz'].estado, st['Vasos 16oz'].disponible, st['Vasos 16oz'].valor > 0]);
  chk('papa: 12 counted + compras after → hay = count + bought', st.Papa.contado + st.Papa.comprado_desde, st.Papa.disponible);
  chk('urgent first', 'urgente', r.json.items[0].estado);
  chk('another owner\'s sucursal refused', 403, (await owner('GET', '/inventario/stock?location=999')).status);

  console.log('== the tablet PIN session also opens the purchase capture (/compra) ==');
  r = await tab('GET', '/p/boot');
  chk('boot: tablet mode, its sucursal only', ['tablet', [MTY]], [r.json.mode, r.json.locations.map(l => l.id)]);
  r = await tab('GET', '/p/catalogo', null, G);
  chk('catalog with the gerente token, no prices', [200, false], [r.status, /costo|precio/.test(JSON.stringify(r.json.insumos))]);
  r = await tab('POST', '/p/compras', { client_uid: 'tab-c1', fecha: today, proveedor_nombre: 'Central A',
    lineas: [{ insumo_id: queso.id, cantidad: 1, total: 180 }] }, G);
  chk('purchase saved as Ana from the tablet', [200, ana], [r.status, q1(`SELECT gerente_id g FROM compras WHERE client_uid = 'tab-c1'`).g]);
  chk('other sucursal refused', 403, (await tab('GET', `/p/catalogo?location=${TRC}`, null, G)).status);
  chk('no token → PIN', 401, (await tab('GET', '/p/catalogo')).status);

  console.log('== merge: levels and counts follow the survivor ==');
  inv.mergeInsumos(sal.id, [salFina.id]);
  chk('salFina level gone, sal keeps its own', [0, 3], [q1('SELECT COUNT(*) c FROM insumo_niveles WHERE insumo_id = ?', salFina.id).c,
    q1('SELECT recomendado r FROM insumo_niveles WHERE insumo_id = ? AND location_id = ?', sal.id, MTY).r]);
  r = await tab('POST', '/g/inventario/conteos', { client_uid: 'c5', lineas: [{ insumo_id: salFina.id, cantidad: 2 }] }, G);
  chk('an offline line for the merged id lands on the survivor', sal.id, q1('SELECT insumo_id i FROM inventario_conteo_lineas WHERE conteo_id = ?', r.json.id).i);

  console.log(failures ? `\n${failures} STOCK TEST(S) FAILED` : '\nALL STOCK TESTS PASSED');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
