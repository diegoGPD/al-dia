/* Al Día — Preparación (solo dueño). Its own page, reached from Settings:
   live status per sucursal (where the late items show for the owner — never
   on the home dashboard), who marked what and when, cutoff times and the list. */
'use strict';
(() => {
  const { api, state, registerRoute, render, esc, toast } = App;
  const ui = { tab: 'ahora', loc: 'all', from: '', to: '', grupo: '', setLoc: null };
  const guard = fn => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };
  const hora = sql => sql ? new Date(sql.replace(' ', 'T') + 'Z').toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }) : '';
  const dia = d => new Date(d + 'T12:00:00').toLocaleDateString('es-MX', { weekday: 'short', day: 'numeric', month: 'short' });
  const TABS = [['ahora', 'Ahora'], ['historial', 'Historial'], ['merma', 'Merma'], ['ajustes', 'Horarios y lista']];
  const NOTA = { 4: ['Excelente', '#2e7d32'], 3: ['Bueno', '#7cb342'], 2: ['Regular', '#c79100'], 1: ['Malo', '#c62828'] };
  const ASP = [['sabor', 'Sabor'], ['olfato', 'Olfato'], ['textura', 'Textura'], ['apariencia', 'Apariencia']];
  const FR = { 0.25: '¼', 0.5: '½', 0.75: '¾', 1: 'Todo' };
  const notas = r => r.sabor ? ASP.map(([k, l]) => `<span title="${l}: ${NOTA[r[k]][0]}" style="color:${NOTA[r[k]][1]};font-weight:700">${l.slice(0, 3)} ${NOTA[r[k]][0]}</span>`).join(' · ') : '<span class="hint">—</span>';

  registerRoute('prep', async () => {
    const tabs = `<div class="quick-actions" style="margin-bottom:12px">${TABS.map(([k, l]) =>
      `<button class="btn ${ui.tab === k ? 'primary' : ''} p-tab" data-tab="${k}">${l}</button>`).join('')}</div>`;
    let body;
    if (ui.tab === 'ahora') body = ahoraHtml(await api('/prep/status?location=all'));
    else if (ui.tab === 'historial') {
      const q = new URLSearchParams({ location: ui.loc });
      if (ui.from) q.set('from', ui.from); if (ui.to) q.set('to', ui.to); if (ui.grupo) q.set('grupo', ui.grupo);
      const h = await api(`/prep/history?${q}`);
      if (!ui.from) { ui.from = h.from; ui.to = h.to; }
      body = historialHtml(h);
    } else if (ui.tab === 'merma') {
      const q = new URLSearchParams({ location: ui.loc });
      if (ui.from) q.set('from', ui.from); if (ui.to) q.set('to', ui.to);
      const m = await api(`/prep/merma?${q}`);
      if (!ui.from) { ui.from = m.from; ui.to = m.to; }
      body = mermaHtml(m);
    } else {
      if (!ui.setLoc) ui.setLoc = state.locationId;
      body = ajustesHtml(await api(`/prep/settings?location=${ui.setLoc}`));
    }
    return `<h2 class="page-title">SOTA</h2>
      <p class="hint" style="margin-top:-6px">Lo que la sucursal prueba y califica en la tablet (Vista de Gerente → SOTA). Las alertas se ven aquí y en la tablet, no en Home.</p>${tabs}${body}`;
  });

  function ahoraHtml(d) {
    const pillOf = i => `<span class="pill" title="${i.done ? `${esc(i.quien)} ${hora(i.at)}` : ''}"
      style="${i.done ? 'background:#e3f3e6;color:#1e6b34' : i.tarde ? 'background:#fde2dc;color:#b3261e;font-weight:700' : ''}">${i.done ? '✓' : i.tarde ? '⚠️' : '○'} ${esc(i.nombre)}${i.done ? ` · ${hora(i.at)}` : ''}</span>`;
    return d.sucursales.map(s => {
      const rondas = s.rondas.map(r => {
        const estado = r.listos === r.total ? '<span class="pill" style="background:#e3f3e6;color:#1e6b34">Completa</span>'
          : r.atrasados ? `<span class="pill" style="background:#fde2dc;color:#b3261e">⚠️ ${r.atrasados} sin probar</span>`
          : r.n === s.current ? '<span class="pill">En curso</span>' : '<span class="pill">Pendiente</span>';
        const groups = s.grupos.map(g => {
          const its = r.items.filter(i => i.grupo === g);
          return `<div style="margin-top:8px"><strong>${esc(g)}</strong> <span class="hint">${its.filter(i => i.done).length}/${its.length}</span>
            <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px">${its.map(pillOf).join('')}</div></div>`;
        }).join('');
        return `<details style="margin-top:10px;border-top:1px solid var(--line);padding-top:8px" ${r.n === s.current ? 'open' : ''}>
          <summary style="cursor:pointer;display:flex;justify-content:space-between;gap:8px;align-items:center">
            <span><strong>Ronda ${r.n}</strong> · hasta ${esc(r.hasta)} ${estado}</span><strong>${r.listos}/${r.total}</strong></summary>${groups}</details>`;
      }).join('');
      return `<div class="card">
        <div class="be-row"><span><strong>${esc(s.name)}</strong> · ${dia(s.date)}</span><span class="hint">3 rondas al día</span></div>
        ${rondas}</div>`;
    }).join('') || '<div class="card hint">Sin sucursales.</div>';
  }


  function historialHtml(h) {
    const locs = state.me.locations;
    const filas = h.rows.map(r => `<tr><td>${dia(r.business_date)}</td><td>R${r.ronda}</td><td>${hora(r.marked_at)}${r.offline ? ' 📴' : ''}</td>
      ${ui.loc === 'all' && locs.length > 1 ? `<td>${esc(r.sucursal)}</td>` : ''}
      <td>${esc(r.item)}</td><td class="hint">${esc(r.grupo)}</td>
      <td>${r.done ? '<span style="color:#1e6b34">✓ Probado</span>' : '<span style="color:#b3261e">↺ Quitado</span>'}</td><td>${esc(r.quien)}</td>
      <td style="font-size:12px">${r.done ? notas(r) : ''}</td></tr>`).join('');
    return `<div class="card">
        <div class="row2">
          <label>Sucursal<select id="hLoc"><option value="all">Todas</option>${locs.map(l => `<option value="${l.id}" ${String(ui.loc) === String(l.id) ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select></label>
          <label>Grupo<select id="hGrupo"><option value="">Todos</option>${['Tortillas', 'Bases', 'Proteínas', 'Toppings', 'Salsas', 'Bebidas'].map(g => `<option ${ui.grupo === g ? 'selected' : ''}>${g}</option>`).join('')}</select></label>
        </div>
        <div class="row2"><label>Desde<input type="date" id="hFrom" value="${esc(ui.from)}"></label><label>Hasta<input type="date" id="hTo" value="${esc(ui.to)}"></label></div>
        <button class="btn primary" id="hApply">Aplicar</button></div>
      <div class="card" style="overflow-x:auto"><div class="card-title">${h.rows.length} marca${h.rows.length === 1 ? '' : 's'}</div>
        ${h.rows.length ? `<table class="data-table" style="width:100%;font-size:14px"><thead><tr><th>Día</th><th>Ronda</th><th>Hora</th>${ui.loc === 'all' && locs.length > 1 ? '<th>Sucursal</th>' : ''}<th>Producto</th><th>Grupo</th><th>Acción</th><th>Quién</th><th>Calificación</th></tr></thead>
          <tbody>${filas}</tbody></table><p class="hint">📴 = marcado sin internet (hora real de la tablet).</p>` : '<div class="hint">Nada en estas fechas.</div>'}</div>`;
  }

  function filtros(id) {
    const locs = state.me.locations;
    return `<div class="card">
        <div class="row2">
          <label>Sucursal<select id="${id}Loc"><option value="all">Todas</option>${locs.map(l => `<option value="${l.id}" ${String(ui.loc) === String(l.id) ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select></label>
          <label>Desde<input type="date" id="${id}From" value="${esc(ui.from)}"></label>
        </div>
        <div class="row2"><label>Hasta<input type="date" id="${id}To" value="${esc(ui.to)}"></label><label style="align-self:end"><button class="btn primary" id="${id}Apply" style="width:100%">Aplicar</button></label></div></div>`;
  }
  function mermaHtml(m) {
    const locs = state.me.locations;
    const total = m.porItem.reduce((s, x) => s + x.insertos, 0);
    const asp = Object.entries(m.porAspecto).filter(([, n]) => n).sort((a, b) => b[1] - a[1]);
    return filtros('m') + `
      <div class="card highlight"><div class="be-row"><span>Tirado · ${dia(m.from)} – ${dia(m.to)}</span><strong>${m.rows.length} vez${m.rows.length === 1 ? '' : 'es'} · ${String(Math.round(total * 100) / 100)} insertos</strong></div>
        ${asp.length ? `<div class="hint">Lo que salió mal: ${asp.map(([l, n]) => `${l} ${n}`).join(' · ')}</div>` : ''}</div>
      <div class="card"><div class="card-title">Por producto</div>
        ${m.porItem.length ? m.porItem.map(x => `<div class="list-row"><div><strong>${esc(x.item)}</strong><div class="hint">${esc(x.grupo)}</div></div>
          <div class="list-right"><strong>${String(Math.round(x.insertos * 100) / 100)} insertos</strong><div class="hint">${x.veces} vez${x.veces === 1 ? '' : 'es'}</div></div></div>`).join('')
          : '<div class="hint">Nada tirado en estas fechas.</div>'}</div>
      ${m.rows.length ? `<div class="card" style="overflow-x:auto"><div class="card-title">Registro</div>
        <table class="data-table" style="width:100%;font-size:14px"><thead><tr><th>Día</th><th>Ronda</th><th>Hora</th>${ui.loc === 'all' && locs.length > 1 ? '<th>Sucursal</th>' : ''}<th>Producto</th><th>Cuánto</th><th>Qué salió mal</th><th>Quién</th></tr></thead>
        <tbody>${m.rows.map(r => `<tr><td>${dia(r.business_date)}</td><td>R${r.ronda}</td><td>${hora(r.thrown_at)}${r.offline ? ' 📴' : ''}</td>${ui.loc === 'all' && locs.length > 1 ? `<td>${esc(r.sucursal)}</td>` : ''}
          <td>${esc(r.item)}</td><td><strong>${FR[r.fraccion]}</strong> inserto</td><td style="color:#b3261e">${r.malos.join(', ')}</td><td>${esc(r.quien)}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
  }

  function ajustesHtml(d) {
    const locs = state.me.locations;
    const it = g => d.items.filter(i => i.grupo === g);
    return `<div class="card">
        <label>Sucursal<select id="sLoc">${locs.map(l => `<option value="${l.id}" ${l.id === ui.setLoc ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select></label>
        <p class="hint">SOTA se hace 3 veces al día. Cada ronda tiene su hora límite: lo que no se haya probado a esa hora se pone en rojo en la tablet y aquí. El día empieza a las 5:00 am.</p>
        <div class="row2" style="grid-template-columns:repeat(3,1fr)">${d.rondas.map(r => `<label>Ronda ${r.n} hasta<input type="time" class="s-ronda" data-n="${r.n}" value="${esc(r.hasta)}"></label>`).join('')}</div>
        <button class="btn primary" id="sSave">Guardar horarios</button></div>
      ${d.grupos.map(g => `<div class="card">
        <div class="card-title">${esc(g)}</div>
        ${it(g).map(i => `<div class="list-row" style="${i.activo ? '' : 'opacity:.5'}">
          <div style="flex:1"><input class="s-name" data-id="${i.id}" value="${esc(i.nombre)}" style="max-width:240px">${i.activo ? '' : ' <span class="pill">Oculto</span>'}</div>
          <button class="btn tiny s-act" data-id="${i.id}" data-on="${i.activo ? 0 : 1}">${i.activo ? 'Ocultar' : 'Mostrar'}</button></div>`).join('')}
        <div class="list-row"><input class="s-new" data-g="${esc(g)}" placeholder="+ Agregar a ${esc(g)}…" style="flex:1"><button class="btn tiny s-add" data-g="${esc(g)}">Agregar</button></div>
      </div>`).join('')}`;
  }


  registerRoute('prep_bind', app => {
    app.querySelectorAll('.p-tab').forEach(b => b.onclick = () => { ui.tab = b.dataset.tab; render(); });
    const ha = app.querySelector('#hApply');
    if (ha) ha.onclick = () => {
      ui.loc = app.querySelector('#hLoc').value; ui.grupo = app.querySelector('#hGrupo').value;
      ui.from = app.querySelector('#hFrom').value; ui.to = app.querySelector('#hTo').value; render();
    };
    const ma = app.querySelector('#mApply');
    if (ma) ma.onclick = () => {
      ui.loc = app.querySelector('#mLoc').value; ui.from = app.querySelector('#mFrom').value; ui.to = app.querySelector('#mTo').value; render();
    };
    const sl = app.querySelector('#sLoc');
    if (sl) sl.onchange = () => { ui.setLoc = Number(sl.value); render(); };
    const ss = app.querySelector('#sSave');
    if (ss) ss.onclick = guard(async () => {
      const horas = [...app.querySelectorAll('.s-ronda')].sort((a, b) => a.dataset.n - b.dataset.n).map(i => i.value);
      await api('/prep/rondas', { method: 'PUT', body: { location_id: ui.setLoc, horas } });
      toast('Horarios guardados'); render();
    });
    app.querySelectorAll('.s-name').forEach(inp => inp.onchange = guard(async () => {
      await api(`/prep/items/${inp.dataset.id}`, { method: 'PUT', body: { nombre: inp.value } }); toast('Nombre guardado');
    }));
    app.querySelectorAll('.s-act').forEach(b => b.onclick = guard(async () => {
      await api(`/prep/items/${b.dataset.id}`, { method: 'PUT', body: { activo: b.dataset.on === '1' } }); render();
    }));
    app.querySelectorAll('.s-add').forEach(b => b.onclick = guard(async () => {
      const inp = app.querySelector(`.s-new[data-g="${b.dataset.g}"]`);
      if (!inp.value.trim()) return;
      await api('/prep/items', { method: 'POST', body: { nombre: inp.value, grupo: b.dataset.g } }); toast('Agregado'); render();
    }));
  });
})();
