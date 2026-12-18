/* Al Día — Logs: the operational sections of the tablet and the phones, in one
   tab for every admin user (owner and managers; managers see only their own
   sucursales). Inventario, SOTA, Vista de Gerente. */
'use strict';
(() => {
  const { registerRoute } = App;
  const SECTIONS = [
    { href: '#/inventario', icon: '📦', title: 'Inventario',
      text: 'Compras por producto, precios, niveles, conteos y lista de compras.' },
    { href: '#/prep', icon: '🥣', title: 'SOTA',
      text: 'Lo que cada sucursal prueba en la tablet: calificación, lo que se tiró (merma), lo que va tarde y horas límite.' },
    { href: '#/gerentes', icon: '📋', title: 'Vista de Gerente',
      text: 'Apertura y cierre (historial y checklists), gerentes y PINs, tablets registradas.' }
  ];
  registerRoute('logs', async () => `<h2 class="page-title">Logs</h2>
    ${SECTIONS.map(s => `<a class="card" href="${s.href}" style="display:flex;gap:14px;align-items:center;text-decoration:none;color:inherit">
      <span style="font-size:34px;line-height:1">${s.icon}</span>
      <span style="flex:1"><span class="card-title" style="display:block;margin:0 0 4px">${s.title}</span><span class="hint">${s.text}</span></span>
      <span style="font-size:22px;color:var(--muted)">›</span></a>`).join('')}`);
})();
