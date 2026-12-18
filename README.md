# Al Día — Restaurant profitability tracker

A hosted web app that answers three questions at a glance:

1. **How much did I make and spend** in a given day, week, or month?
2. **Where is my break-even point** — the sales level where I stop losing money?
3. **How much profit am I actually keeping** once all costs are counted?

Multi-location, multi-user (owner + managers), fully configurable categories, invoiced/not-invoiced tracking on every cost, MXN formatting, mobile-first UI.

## Stack (and why)

- **Node.js 22 + Express** — one small server, no build step, easy to keep running.
- **SQLite** (Node's built-in `node:sqlite`) — a real server-side database with zero native dependencies. Your data lives in one file on a persistent volume; backups are a file copy. More than enough for this workload, and there's nothing extra to pay for or administer.
- **Vanilla JS frontend** served by the same server — no framework churn, loads fast on a phone during service.
- **Auth** — bcrypt-hashed passwords, HMAC-signed httpOnly session cookies. Owner sees everything; managers can log sales/costs and view the dashboard for their assigned locations only.

## Deploy to Railway (~10 minutes, ~US$5/mo)

1. **Put this folder on GitHub.** Create a new repository at github.com/new, then from this folder:
   ```
   git init && git add . && git commit -m "Al Día"
   git remote add origin https://github.com/YOURNAME/al-dia.git
   git push -u origin main
   ```
2. **Create the Railway project.** At railway.app → *New Project* → *Deploy from GitHub repo* → pick `al-dia`. Railway detects the Dockerfile and builds it.
3. **Add the persistent volume (important).** On the project canvas, right-click empty space → *Volume* (or press ⌘K / Ctrl+K → "Create Volume"). Attach it to the al-dia service and set the mount path to `/data`. Without this, the database resets on every deploy.
4. **Set two variables.** Service → *Variables* → add `SESSION_SECRET` = any long random string (e.g. from https://generate-secret.vercel.app/32), and `SETUP_CODE` = a code only you know. The setup code is required to create the owner account on an empty database — without it, anyone who opens your URL while the database is empty (fresh deploy, missing volume) could claim the app as theirs.
5. **Expose it.** Service → *Settings* → *Networking* → *Generate domain*. You'll get `something.up.railway.app` over HTTPS.
6. **Open the URL.** The first visit shows a 30-second setup screen where you create your owner account and first location. There are no default passwords.

Pushing new commits to GitHub redeploys automatically. The volume keeps your data across deploys.

### Other hosts
The Dockerfile runs anywhere (Render, Fly.io, a VPS). Requirements: Node 22+, a persistent directory for `DATA_DIR` (defaults to `./data`), and `PORT`/`SESSION_SECRET` env vars.

### Run locally
```
npm install
npm start        # http://localhost:3000
```

## Using it

- **Home** — pick Day/Week/Month, arrow between periods. You get a status banner (Profitable / At break-even / Below break-even), money in/out, what you kept, break-even progress, a 30-day trend, and comparisons vs the previous period. For a period still in progress, costs accrue only up to today and the previous-period comparison covers the same number of days — so mid-month numbers are honest.
- **Log → Sales** — date + total, under a minute. Break it down by sales channel (Uber Eats, Rappi, card in store, cash…) and each channel's commission is calculated automatically and counted as a cost — with its own invoiced (facturado) status. Commission percentages live on each channel in Settings; changing a % only affects sales logged from then on, so history stays exact.
- **Log → Daily costs** — one row per cost category, with the day's sales shown for reference. Percent-based categories suggest an amount from that day's sales; tap to accept or type your own. Invoiced toggles are pre-set from each category's default.
- **Log → One-off cost** — date, description, amount, invoiced yes/no.
- **Log → Recurring costs** (owner) — add rent, payroll, etc. once with how often you pay it (weekly / every 2 weeks / monthly). They spread into a daily equivalent automatically. Deleting one ends it from today so past numbers stay correct.
- **Costs** — the breakdown view: recurring vs day-to-day vs channel commissions vs one-offs, by category and by channel, and invoiced (facturado) vs not — totals and per-category.
- **Settings** (owner) — manage categories in all three groups (add/rename/delete; categories with history are archived, not destroyed), locations, managers, and CSV import.

### CSV import
- **Sales:** columns `date,total` — or `date,category,amount` to import with a category breakdown.
- **Costs:** columns `date,category,amount,invoiced`. Rows matching one of your day-to-day cost categories land there; anything else becomes a one-off cost.
- Dates as `YYYY-MM-DD`. Re-importing the same date overwrites it (safe to re-run).

### Benchmarks
The dashboard compares your food, labor, prime, occupancy and net-margin percentages against **general industry ranges** (clearly labeled — they're not your targets) and flags anything well outside them. Tag categories in Settings ("counts as food / labor / occupancy") to keep these accurate.

## Demo mode (shareable, fake data)
Deploy the same repo a second time with `DEMO_MODE=1` and you get a fully interactive demo: no login (every visitor is the demo owner), a fake two-location restaurant ("La Milpa") with 8 weeks of seeded history — simulated PideDirecto orders across every channel and payment method, costs, schedules, loyalty customers, goals — a visible "Demo — sample data" ribbon with a **Reset demo** button, and a **"Simulate an incoming PideDirecto order"** button on the dashboard that runs a fake order through the real webhook pipeline live. Total isolation: it's a separate service with its own database; demo endpoints return 404 and the login wall stays up on the real deployment (`DEMO_MODE` unset). To share: Railway → New → Deploy from the same GitHub repo → add variable `DEMO_MODE=1` → Generate domain → send that URL. No volume needed (a restart just reseeds). Regenerate the domain to invalidate a shared link.

## Customer loyalty cards
A shared stamp program across all locations. Print the signup QR (Settings → Loyalty → printable QR) for a table tent; customers scan it, sign up with just a name and phone/email, and get a live digital card at `/card/<code>` with their own QR, stamp progress, and reward status — updated automatically after every visit. Staff stamp visits from **Log → Scan loyalty card** (phone camera; one stamp per customer per day) and redeem rewards from the same screen. Configure the program (name, stamps needed, reward) in Settings.

**Apple Wallet / Google Wallet**: fully implemented (signed `.pkpass` with automatic updates + lock-screen notices via APNs; Save-to-Google-Wallet with card messages) but dormant until you add your credentials — the buttons appear on customer cards automatically once configured. Follow **docs/WALLET-SETUP.md**; it also explains the honest notification limits (wallet passes notify on card changes; use WhatsApp/SMS for marketing campaigns) and the yearly Apple certificate renewal you must not miss.

**Privacy**: only name + contact + visit dates are stored. Customers can delete their own data from their card page; you can delete anyone from Settings → Loyalty.

## Forecast & insights
From the dashboard, **Forecast & insights** projects the next 7 and 30 days from your own history: weekday patterns (Fridays ≠ Tuesdays), recent trend, exact upcoming recurring costs, and — importantly — cost and commission ratios *learned from your recent weeks*, so when your channel mix shifts toward delivery apps, the forecast's commission burden shifts with it. Projections show a range, a confidence note tied to how much history exists, projected break-even status, and a rough cash-position projection per money account. Estimates from your own data, not guarantees — and not financial advice.

Insights include a ten-second plain-language summary (updated on every visit), your week ranked by day, channel growth/decline, cost categories creeping faster than revenue, weekly margin and effective commission rate series, unusual days flagged against weekday norms, best/worst records, and scheduled labor vs revenue. Extras: a what-if simulator (price ±%, food cost ±%, extra recurring cost — instant margin/break-even effect on a copy of this month, real data untouched), monthly profit/margin goals with pace tracking, month-to-date location comparison (2+ locations), and upcoming Mexican holiday notes.

## Money accounts
The **Costs** tab has an **Accounts** sub-view showing where money actually sits — not just how much you made. Four default accounts (Cash, Bank 1, Bank 2, Delivery apps) are fully editable in Settings, each with an optional opening balance. When logging sales you can optionally split the total across accounts ("$800 cash, $1,500 to Bank 1, $700 pending from apps"); when logging any cost you can optionally tag which account paid it. Both are independent of the category/channel breakdowns and never required. The Accounts view shows money in / out / net per account for the selected period plus a running balance, records transfers between accounts (cash deposits), and anything untagged appears as "unassigned" so totals always match the dashboard. Commissions never touch an account — the platforms deduct them before paying out.

## Team schedule
Scheduled labor books itself into your P&L automatically, day by day: hourly staff cost lands on the days they work, and weekly salaries are spread evenly across any week that has a schedule. It flows into profit, break-even, the trend chart, the labor benchmark, insights, and forecasts (future weeks you've already scheduled use their real cost; unscheduled weeks assume your most recent scheduled week). If you also keep payroll as a recurring cost, the app warns you about double-counting — keep the recurring item only as the budget line, or delete it and let the schedule be the source of truth.

The **Team** tab has the employee roster (name, role, hourly rate or fixed weekly salary) and a weekly shift grid — tap a cell to set start/end times (an end time earlier than the start means the shift runs past midnight). "Copy last week" duplicates the previous week's schedule. As you build the week it totals hours and labor cost per employee (salaried people count at their flat weekly rate) and compares the total against your budgeted payroll — recurring costs in categories tagged "labor" — flagging deviations beyond ±10%. Anyone over 48 h/week (the typical Mexican full-time standard) gets a soft heads-up. "Export as image" downloads a clean PNG of the grid — names, days and times only, no pay information — sized to read well on a phone, ready for the team's WhatsApp group. Past weeks stay browsable.

## Password reset
Managers: the owner resets it from **Settings → People → ✎**. For the owner account, run this on the server (Railway: project → service → three-dot menu → *SSH*, or `railway ssh` with the CLI):
```
node scripts/reset-password.js you@email.com newpassword123
```

## Logs tab (admin)
Inventario, SOTA and Vista de Gerente live under the **Logs** tab in the bottom bar (no longer in Settings). Every admin user can use them: the owner sees every sucursal; a manager sees and edits only their own sucursales (gerentes shared with another sucursal keep it when a manager edits them). Cost charts on the Costs page and the rest of Settings stay owner-only.

## Vista de Gerente (tablet compartida)
A touch-first screen at **`/gerente`** for the shared tablet in each sucursal. A gerente can do three things there and nothing else: scan a loyalty card, log an expense, and run the apertura / cierre checklist. It has no access to dashboards, settings or any financial data — the tablet talks only to `/api/g/*`.

**Setup (once per tablet):** open `/gerente` on the tablet, sign in once as the owner, pick the sucursal. That plants a device cookie (only its hash is stored); the owner session is closed again immediately. Revoke a tablet from *Settings → Vista de Gerente → Tablets*.

**People:** gerentes are a separate list (*Gerentes* tab), not app users — a name, a 4-digit PIN stored hashed, and their sucursales. PINs are unique within a sucursal because the PIN alone identifies the person. Five wrong PINs lock the tablet for a minute; the screen (and the /compra phone) auto-locks after 1 idle hour. Every visit, redemption, expense and checklist tick records the gerente.

**Checklists:** templates are data, per sucursal and type, editable under the *Checklists* tab (add, edit, reorder, deactivate). **Pegar lista** bulk-adds activities: one per line, `# TÍTULO` opens a section (an existing one is matched ignoring case/accents), `!` marks a warning; activities already in the template are skipped, so pasting twice adds nothing. It opens pre-filled with `data-seed/checklist-<type>.txt`, previews the counts, and applies on the second tap. *Reemplazar* deactivates the current sections first (nothing is deleted). A run copies the template when it **starts**, so editing a template never changes a record — finished or in progress. One apertura and one cierre per sucursal per business day; anything before 5:00 am counts as the previous day, so a cierre that ends after midnight belongs to the day it closes. A finished record is immutable.

**Flaky wifi:** every tick is saved on the tablet first and sent in the background; a refresh or a dropped connection loses nothing, and timestamps are the moment of the tap, not of the sync. Starting a checklist, the PIN, expenses and finishing need a connection.

**History:** owner sees everything with filters (*Historial* tab) plus a dashboard banner for days with no apertura/cierre (counted from the first one ever completed, skipping days marked closed). Gerentes see the last 7 days, read-only.

Tests: `node scripts/gerente-tests.js`.

**Refresh all cards** (Settings → Loyalty) re-sends every wallet pass: it bumps every customer's `updated_at`, pings each registered Apple device through APNs and rewrites each Google object, so passes already on phones pick up a new program name, card art or reward text. Use it after any change to those.

## Account types: credit cards and cashback

`accounts` has three types (column `type`; NULL = debit, so every account from before is debit and untouched):
- **debit** — cash, banks, delivery apps. As before.
- **credit** — bank, limit, cut day (día de corte), pay-by day. Charges are the costs tagged to the card; paying the card is a **transfer** from a bank into it. Shows owed, remaining (limit − owed), this cycle's usage, next cut and next payment. A purchase on the cut date is in the closing cycle; the day after starts the next. Cut day 31 clamps to the month's last day.
- **cashback** — a store monedero with its own balance and an optional usual %.

Credit and cashback accounts can be **shared** across sucursales: one row per sucursal with the same `card_group`; limit, owed and balance add up across them, and name/terms are edited once for all.

**Cashback** (`cashback_transactions`, tied to a one-off or a compra; a purchase can carry one *earn* and one *redeem* at once — same monedero or different ones): *earn* adds to the monedero (flat or % of the purchase; a % follows the purchase if its total is edited); *redeem R* on a purchase of T paid with account P charges P only T − R and takes R from the monedero. A purchase can also be paid entirely from a monedero. **Purchases are always recorded at full price** in their own tables and categories (benchmarks, invoiced split). **Cashback used is a discount**: `calc.summary()` subtracts it from that day's costs as its own line, *Cashback usado* (`costs.cashbackUsed`; `costs.gross` is before it, `costs.total` after), so it raises net profit, break-even, the trend and the what-if follow. It counts by the purchase's date: a redemption attached to a purchase, plus purchases (and daily costs) paid from a monedero, never twice. **Earned cashback never changes profit** — it only grows the monedero. Cashback not tied to a purchase (a store bonus, a correction) is a balance correction on the monedero and doesn't touch profit either. Account balances move the full price (`calc.accountMovement`), so they still tie out with costs before the discount. Every write that touches a monedero (new, edit, delete, a removed earn) is refused if any monedero would end below zero; nothing is clamped. Recurring costs can't be paid from a monedero.

**Sales default accounts:** each sales channel can have a default cash/bank account (*Settings → Sales channels → Money lands in*). PideDirecto orders and days logged without an account split land there; a split typed by hand always wins; channels without a default stay unassigned (PideDirecto keeps its old guess: delivery → "Delivery apps", cash → "Cash"). From now on only — past days keep their split.

**POS payment methods → your sales channels** (*Settings → Sales channels → Buscar métodos de pago del POS*): lists every PideDirecto channel + payment method in the last 90 days of stored orders (count, total, where the built-in rules put it today, and the dates the data covers) and lets you assign each to one of your sales channels (`pd_payment_map`). **Incoming orders only:** each order records its channel when it arrives, or when its payment method first becomes known (`pd_orders.category_id`); orders already in keep the built-in rules even when a day is recalculated or re-fetched, and changing the mapping later never moves an order that is already in. The channel's default account then applies as usual.

**Por pagar** (type `payable`): money owed — salaries, a supplier paid later. Costs tagged to it (e.g. the recurring "Salaries") raise what's owed; the team schedule's payroll can accrue into one too (*Settings → Money accounts → Team schedule payroll accrues in*, `locations.labor_account_id`). **Pagar** on the Accounts page records a transfer from cash/bank into it. Costs count when they happen; paying never changes profit. Every cash/bank account has **Transferir**, every card **Pagar tarjeta** (amount pre-filled with what's owed).

**Forgotten cashback** (*Accounts → Registrar cashback*): pick the date, the monedero, *se ganó* / *se usó*, and the purchase of that day it belonged to (one-offs and compras are listed; a purchase that already has that kind — earned or used — is greyed out). Attached, it takes the purchase's date, a % is of its total, and a redemption lowers what that purchase's payer was charged. Unattached is a store bonus or a correction, on its own date. Never in the future, never more than the balance; any line can be deleted with ✕ (two taps) unless that would leave the monedero below zero.

**Recommendation (first pass):** in every payment selector, credit cards show ⭐ *más crédito libre* (most limit − owed − this purchase, when there is more than one card), ⚠️ at 80% used, ⛔ if this purchase goes over; monederos show *gana X%* (⭐ when the store matches the supplier) and *saldo* when ≥ $100. Gerente screens (tablet, /compra, /go) get the badges only — never limits or balances.

Tests: `node scripts/accounts-tests.js`. Migration dry run: `scripts/accounts-migration-dryrun.js` (snapshot with the old code, snapshot after with the new, compare every row and every account/period total).

## Checador (registro electrónico de jornada)

LFT art. 132 fr. XXXIV (DOF 1 may 2026): each employee's start and end of work, recorded electronically and deliverable to the authority. As of December 2026 the STPS general rules (scope, exceptions) are still unpublished — re-check before relying on retention or format.

- **Kiosk at `/checador`** on the sucursal tablet already registered for `/gerente` (same device cookie). Big clock, 4-digit PIN pad; the employee sees their name and *Marcar ENTRADA / SALIDA* (toggle from their last mark; an entrada older than 16 h counts as without salida and the next mark is a new entrada). First use asks them to **accept** the mechanism (`employees.clock_accepted_at`), which gives the record full evidentiary value. 5 wrong PINs lock the tablet for a minute.
- **Time that counts:** the server's when the mark arrives. **Offline**, marks wait on the tablet (each with an id: retries never duplicate) and on upload the tablet time is corrected by the tablet-vs-server clock offset measured then; flagged `offline`, both times kept, never in the future.
- **Nothing is ever updated or deleted** in `time_clock_events`: corrections (`correction`, `void`, `manual`) are new rows pointing at the mark they change, with the gerente/owner and a mandatory reason.
- **Gerente view** (tablet, gerente PIN → *Checador*): who's in, out or missing per day; correct / void / add with a reason (two taps); CSV report. **Owner**: PIN per employee (Team → ✎), CSV report on the Team page.
- **Report** (CSV, UTF-8 with BOM for Excel): every effective mark with origin (tablet / sin conexión / agregada por gerente), original time and corrections with who and why, voided marks listed as ANULADA, and each employee's acceptance date.
- PIN hashes never leave the server. Nothing here touches costs or `calc.summary()`; payroll from hours is out of scope.

## Inventario (insumos + compras)
Purchase-side cost tracking: what was bought, how much, at what price per kg / litro / pieza. No recipes, yields, counts or stock — `cantidad_base` is stored on every line so those can be built on top later.

**One ledger.** A purchase line owns exactly one row in `oneoff_costs`, the same table the quick register writes, created in the same transaction. Profit, benchmarks and accounts read that table as before; the inventario tables only add *what* the money bought. A cost row that belongs to a purchase can't be edited from the one-off screen — it is corrected or voided as a purchase (*Inventario → Compras*). `inventario.ledgerDrift()` lists any line that disagrees with its cost row and must always be empty (tested).

**History is frozen.** Each line stores `factor_snapshot`, `cantidad_base`, `costo_unitario_base` and the unit at purchase time. Editing a presentación, changing an insumo's unit (which asks for confirmation) or merging insumos never recomputes them.

**Capture (gerente, phone):** `/compra`. The owner generates a personal link per gerente (*Inventario → Accesos*, shown once, revocable); the gerente opens it once on their phone and from then on enters with their PIN. Search and create are one field; matching ignores case, accents, plurals, word order and spelling-by-ear (`public/compra/normalize.js`, shared by phone and server). Drafts and saved purchases are kept on the phone and sent in the background; each purchase carries a client-made id, so a retry never duplicates. Gerentes see only their own captures of today and no prices beyond what they type.

The quick-expense link (`/go/<token>`, per manager account, *Settings → Quick links*) reaches the same capture: opening it plants a device cookie, and its "Compra por producto" button opens `/compra` as that user with no PIN (the link itself is the secret). Purchases made this way carry `usuario_id` instead of `gerente_id`; insumos a manager creates still wait in *Pendientes de revisar*, an owner's are trusted. Revoking the quick link closes both.

**Catalog (owner):** one catalog for all sucursales. *Catálogo → Cargar catálogo base* loads `data-seed/catalogo-base.json` (everything Bugo y Bogo buys, with proveedores and their ordering notes) — two taps, idempotent: anything already in the catalog under any spelling is left untouched, so re-running it only adds what is missing. Insumos created by gerentes land in *Pendientes de revisar*. **Merge** re-points every purchase line to the surviving insumo and folds presentaciones; the merged insumo is kept (inactive, `merged_into`), nothing is deleted. Each insumo categoría posts into an existing cost category per sucursal (*Inventario → Ajustes*).

**Analytics (owner only):** spend per insumo vs the previous period, top insumos, unit price over time, supplier comparison, and price alerts (default: more than 12% above the average of the last 5 purchases of that insumo at the same sucursal; configurable).

**Cost charts (Costs page):** daily composition, revenue line and cost-as-%-of-sales. Every day's figures come from `calc.summary(location, day, day)` — there is no second aggregation path — and the card states whether the bars add up to the period total.

Tests: `node scripts/inventario-tests.js`.

### Conteo de inventario → lista de compras
- **Niveles** (web, Inventario → Niveles): per sucursal and insumo, a mínimo, a recomendado and a zona, in the insumo's base unit. Only insumos with a recomendado show up in the count.
- **Conteo** (tablet, tile *Inventario*): grouped by zona; the gerente types each amount in the base unit or in a presentación (3 Costales → 30 kg). Blank = not counted, 0 = none left. The draft is saved on the tablet on every keystroke and the finished count waits in an outbox until the server has it (`client_uid`, never duplicated; offline counts keep their real time). Counts are never overwritten.
- **Por comprar**: stock = latest count of each insumo + compras of it logged after that count. Urgent below the mínimo; buy up to the recomendado, rounded to the presentación it's usually bought in.
- **Proveedor sugerido**: most-used supplier of the last 90 days (tie → most recent), this sucursal first, then the other, then older history; another one ≥10 % cheaper gets its own line. With no history: "sin proveedor conocido". Computed from compras on every request, never stored. Gerentes see names only, no prices; the owner sees last prices and an estimate.
- Tables: `insumo_niveles`, `inventario_conteos`, `inventario_conteo_lineas`. Nothing here writes costs or touches `calc.summary()`. Tests: `scripts/stock-tests.js`.

## SOTA — preparación (tablet)
Operational checklist of what has to be ready before service — never touches money.
- **List**: the PideDirecto menu's option groups (Tu BOGO / Tu BUGO: Tipo de Tortilla, Bases, Proteínas, Toppings, Salsas) plus the Bebidas category minus the sealed drinks (Coca Regular, Coca Zero, Agua) — 36 items, seeded once from `data-seed/prep-items.json`. Same list in every sucursal; editable in the admin page (rename, hide, add).
- **Tablet** (Vista de Gerente → 🥣 SOTA): one screen, a big tile per item grouped by Tortillas / Bases / Proteínas / Toppings / Salsas / Bebidas. One tap = listo (green, with time and gerente). Tapping a green tile asks "¿Quitar?" — a second tap undoes it (no dialogs). Taps are saved on the tablet first and sent in the background (`client_uid`, never duplicated; offline taps keep their real time). The board resets each business day (5 am).
- **Quality review**: tapping a pending item opens a screen to taste and rate Sabor, Olfato, Textura and Apariencia with drawn faces (Excelente · Bueno · Regular · Malo). All rated and none Malo → LISTO. Any Malo → a red TIRAR button, then "¿Cuánto del inserto se tiró?" with pictures (¼ · ½ · ¾ · Todo): the batch is logged as waste (`prep_reviews`, `prep_waste`) and the item stays pending ("Se tiró ¾ · haz otra tanda"). The owner sees the scores in Historial and a **Merma** tab (insertos thrown per product, what failed most).
- **3 rondas a day**: each sucursal has 3 horas límite (default 12:00, 16:00, 19:00, editable in Logs → SOTA). Every ronda starts with all items pending; the tablet shows Ronda 1 · 2 · 3 tabs and opens on the current one. Older per-group times (`prep_cutoffs`) are kept but no longer used.
- **Alerts**: an item not tasted in a ronda whose hora límite has passed turns red; Anything not listo by then turns red on the tablet and a red banner shows on the tablet's home screen. The owner sees it on its own page (Settings → SOTA), **not** on the Home dashboard.
- **History**: every tap (listo and quitado) with who, when, sucursal; filter by dates, sucursal and group.
- Tables: `prep_items`, `prep_cutoffs`, `prep_marks` (new only). Tests: `scripts/prep-tests.js`.

## Which location an order belongs to
Every PideDirecto order is filed by the **restaurant ID inside the order itself**, matched against the location's Restaurant ID in *Settings → POS webhook → PideDirecto*. Nothing else is ever used — not the webhook URL, not the location you happen to be viewing, not the order's name. PideDirecto allows a single webhook URL for all restaurants, so the URL says nothing about who sent the order.

An order whose restaurant ID matches no location is saved with **no location** and listed under *Unassigned orders*; it counts in nobody's sales until you either set that ID on a location or assign the batch there. One restaurant ID can belong to only one location (enforced in the database).

To re-file orders that were stored before this rule existed:
```
node scripts/fix-order-locations.js               # dry run — shows exactly what would move
node scripts/fix-order-locations.js --fetch-ids   # first ask PideDirecto for missing restaurant IDs
node scripts/fix-order-locations.js --apply       # do it
```
It only changes `location_id` — amounts, dates and channels are never touched — and writes every move to `pd_order_location_fixes`. The same tool is in *Settings → POS webhook → Re-check every stored order's location*.

## Recurring costs: ending vs deleting
A recurring cost spreads per day between its start date and its end date, both included (America/Monterrey). Leave the end date empty for "ongoing".

- **End it** — sets the end date to today. Past days, weeks and months keep the cost, so no historical total moves; it simply stops counting tomorrow. Ended costs move to the collapsed *Ended costs* section and can be resumed with ↻.
- **Delete permanently** — removes the cost outright. Only offered when it never applied to a closed day or a reconciled period, because otherwise past numbers would silently change.

## Break-even math
Break-even sales = fixed costs ÷ (1 − variable-cost ratio). Fixed costs are your recurring costs (daily equivalents) plus one-offs for the period; the variable ratio comes from your actual logged data, falling back to category defaults until you have real numbers.

## Backups
Your entire database is one file on the volume: `/data/aldia.db`. Railway CLI: `railway ssh` then copy it out, or add any scheduled backup you like.
