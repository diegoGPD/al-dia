#!/usr/bin/env bash
# End-to-end smoke test against a scratch database.
# Usage: DATA_DIR=/tmp/aldia-smoke bash scripts/smoke-test.sh
# Starts its own server on port 3999 and verifies every module's math.
set -e
PORT=${PORT:-3999}
export DATA_DIR=${DATA_DIR:-/tmp/aldia-smoke}
rm -rf "$DATA_DIR"
B="http://localhost:$PORT/api"
J="-H Content-Type:application/json"
FAIL=0
chk() { # chk <label> <expected> <actual>
  if [ "$2" == "$3" ]; then echo "  ok: $1"; else echo "  FAIL: $1 (expected $2, got $3)"; FAIL=1; fi
}

PORT=$PORT node server.js & SRV=$!
trap "kill $SRV 2>/dev/null" EXIT
sleep 1.5

echo "== auth =="
chk "status needs setup" '{"needsSetup":true,"setupCodeRequired":false}' "$(curl -s $B/status)"
curl -s -c /tmp/sm.cj -X POST $B/setup $J -d '{"email":"o@t.mx","name":"O","password":"password123","locationName":"L1"}' >/dev/null
C="-b /tmp/sm.cj -H Content-Type:application/json"
chk "wrong pw" 401 "$(curl -s -X POST $B/login $J -d '{"email":"o@t.mx","password":"nope"}' -o /dev/null -w '%{http_code}')"
chk "unauthed" 401 "$(curl -s $B/dashboard?location=1 -o /dev/null -w '%{http_code}')"

echo "== categories =="
CATS=$(curl -s $C "$B/categories?location=1")
chk "10 channels seeded" 10 "$(echo "$CATS" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)["revenue"]))')"
chk "4 accounts seeded" 4 "$(echo "$CATS" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)["accounts"]))')"
UBER=$(echo "$CATS" | python3 -c 'import json,sys;d=json.load(sys.stdin);print([c["id"] for c in d["revenue"] if "Uber Eats" in c["name"]][0])')
EFEC=$(echo "$CATS" | python3 -c 'import json,sys;d=json.load(sys.stdin);print([c["id"] for c in d["revenue"] if c["name"]=="Efectivo en tienda"][0])')
FOOD=$(echo "$CATS" | python3 -c 'import json,sys;d=json.load(sys.stdin);print([c["id"] for c in d["variable"] if "ingredients" in c["name"]][0])')
RENT=$(echo "$CATS" | python3 -c 'import json,sys;d=json.load(sys.stdin);print([c["id"] for c in d["recurring"] if c["name"]=="Rent"][0])')

echo "== logging & math =="
# revenue: uber 10000 (30% comm), cash 5000; accounts: 5000 cash, 10000 delivery apps
R=$(curl -s $C -X PUT $B/revenue -d "{\"location_id\":1,\"date\":\"2026-01-05\",\"items\":[{\"category_id\":$UBER,\"amount\":10000},{\"category_id\":$EFEC,\"amount\":5000}],\"accounts\":[{\"account_id\":1,\"amount\":5000},{\"account_id\":4,\"amount\":10000}]}")
chk "commission computed" 3000 "$(echo "$R" | python3 -c 'import json,sys;print(round(json.load(sys.stdin)["commissions"]))')"
curl -s $C -X PUT $B/costs/day -d "{\"location_id\":1,\"date\":\"2026-01-05\",\"rows\":[{\"category_id\":$FOOD,\"amount\":4500,\"invoiced\":true,\"account_id\":2}]}" >/dev/null
curl -s $C -X POST $B/recurring -d "{\"location_id\":1,\"category_id\":$RENT,\"description\":\"Rent\",\"amount\":3650,\"frequency\":\"monthly\",\"invoiced\":true,\"start_date\":\"2026-01-01\",\"account_id\":2}" >/dev/null
curl -s $C -X POST $B/oneoff -d '{"location_id":1,"date":"2026-01-05","description":"Repair","amount":500,"invoiced":false,"account_id":1}' >/dev/null
D=$(curl -s $C "$B/dashboard?location=1&granularity=day&date=2026-01-05")
# profit = 15000 - 4500 - 3000 - 120(rent daily) - 500 = 6880
chk "day profit" 6880 "$(echo "$D" | python3 -c 'import json,sys;print(round(json.load(sys.stdin)["current"]["profit"]))')"
chk "BE rate is commissions only" 0.2 "$(echo "$D" | python3 -c 'import json,sys;b=json.load(sys.stdin)["breakEven"];print(round(b["commRatio"],1))')"
chk "BE agrees with profit" "True" "$(echo "$D" | python3 -c 'import json,sys;d=json.load(sys.stdin);print((d["current"]["profit"]>0)==(d["breakEven"]["status"]=="above"))')"
chk "invoiced split" 7620 "$(echo "$D" | python3 -c 'import json,sys;print(round(json.load(sys.stdin)["current"]["invoiced"]["total"]))')"

echo "== home chart follows the period =="
chk "day → 1 row" 1 "$(curl -s $C "$B/dashboard?location=1&granularity=day&date=2026-01-05" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)["periodTrend"]))')"
chk "week → 7 rows" 7 "$(curl -s $C "$B/dashboard?location=1&granularity=week&date=2026-01-07" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)["periodTrend"]))')"
chk "month → 31 rows" 31 "$(curl -s $C "$B/dashboard?location=1&granularity=month&date=2026-01-15" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)["periodTrend"]))')"
chk "custom → its days" 10 "$(curl -s $C "$B/dashboard?location=1&granularity=custom&start=2026-01-01&end=2026-01-10" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)["periodTrend"]))')"
chk "chart day = dashboard day" "True" "$(curl -s $C "$B/dashboard?location=1&granularity=week&date=2026-01-07" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(abs(sum(r["costs"] for r in d["periodTrend"])-d["current"]["costs"]["total"])<0.01)')"

echo "== loyalty: refresh all cards =="
chk "refresh needs owner" 401 "$(curl -s -X POST $B/loyalty/refresh-cards -o /dev/null -w '%{http_code}')"
chk "refresh with no wallets yet" '{"ok":true,"apple":0,"google":0,"googleClass":false}' "$(curl -s $C -X POST $B/loyalty/refresh-cards)"

echo "== accounts =="
A=$(curl -s $C "$B/accounts-view?location=1&granularity=day&date=2026-01-05")
chk "cash net (5000-500)" 4500 "$(echo "$A" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(round([a for a in d["accounts"] if a["name"]=="Cash"][0]["net"]))')"
chk "unassigned zero" 0 "$(echo "$A" | python3 -c 'import json,sys;print(round(json.load(sys.stdin)["unassigned"]["moneyIn"]))')"
curl -s $C -X POST $B/transfers -d '{"location_id":1,"date":"2026-01-05","from_account_id":1,"to_account_id":2,"amount":1000}' >/dev/null
chk "adjust wrong PIN" 403 "$(curl -s $C -X POST $B/accounts/adjust -d '{"location_id":1,"account_id":1,"new_balance":99,"pin":"0000"}' -o /dev/null -w '%{http_code}')"

echo "== team (turn-based) =="
E=$(curl -s $C -X POST "$B/employees?location=1" -d '{"location_id":1,"name":"Ana","pay_type":"hourly","rate":65,"start_date":"2025-01-01"}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
TURN=$(curl -s $C -X POST "$B/schedule/turns?location=1" -d '{"location_id":1,"date":"2026-01-05","label":"Mañana","start_min":540,"end_min":1020}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
curl -s $C -X POST "$B/schedule/turns/$TURN/assign?location=1" -d "{\"location_id\":1,\"employee_id\":$E}" >/dev/null
S=$(curl -s $C "$B/schedule?location=1&week=2026-01-05")
chk "8h turn cost" 520 "$(echo "$S" | python3 -c 'import json,sys;print(round(json.load(sys.stdin)["totals"]["cost"]))')"
D2=$(curl -s $C "$B/dashboard?location=1&granularity=day&date=2026-01-05")
chk "labor booked daily" 520 "$(echo "$D2" | python3 -c 'import json,sys;print(round(json.load(sys.stdin)["current"]["costs"]["labor"]))')"
chk "save day template" 200 "$(curl -s $C -X POST "$B/schedule/templates?location=1" -d '{"location_id":1,"name":"Normal","date":"2026-01-05"}' -o /dev/null -w '%{http_code}')"
chk "apply template" 200 "$(curl -s $C -X POST "$B/schedule/templates/1/apply?location=1" -d '{"location_id":1,"date":"2026-01-06"}' -o /dev/null -w '%{http_code}')"
chk "copy last week" 200 "$(curl -s $C -X POST "$B/schedule/copy-last-week" -d '{"location_id":1,"week":"2026-01-12"}' -o /dev/null -w '%{http_code}')"
S2=$(curl -s $C "$B/schedule?location=1&week=2026-01-12")
chk "copied week keeps people" 520 "$(echo "$S2" | python3 -c 'import json,sys;print(round(json.load(sys.stdin)["totals"]["cost"]))')"
echo "== schedule grid =="
chk "create shift row" 200 "$(curl -s $C -X POST "$B/schedule/rows?location=1" -d '{"location_id":1,"week":"2026-01-05","label":"Mañana","start_min":560,"end_min":960,"color":"#cfe8cf"}' -o /dev/null -w '%{http_code}')"
chk "assign via cell" 200 "$(curl -s $C -X POST "$B/schedule/cell?location=1" -d "{\"location_id\":1,\"date\":\"2026-01-07\",\"key\":\"Mañana|560|960\",\"employee_id\":$E}" -o /dev/null -w '%{http_code}')"
chk "grid row keyed by label+times" 1 "$(curl -s $C "$B/schedule?location=1&week=2026-01-05" | python3 -c 'import json,sys;print(len([r for r in json.load(sys.stdin)["rows"] if r["key"]=="Mañana|560|960"]))')"
chk "cell assignment lands in that row" 1 "$(curl -s $C "$B/schedule?location=1&week=2026-01-05" | python3 -c 'import json,sys;r=[x for x in json.load(sys.stdin)["rows"] if x["key"]=="Mañana|560|960"][0];print(len(r["byDate"].get("2026-01-07",{}).get("employee_ids",[])))')"
curl -s $C -X POST "$B/schedule/closed?location=1" -d '{"location_id":1,"date":"2026-01-08","closed":true}' >/dev/null
chk "closed day listed" "2026-01-08" "$(curl -s $C "$B/schedule?location=1&week=2026-01-05" | python3 -c 'import json,sys;print((json.load(sys.stdin)["closed"] or [""])[0])')"
chk "no assigning on closed day" 400 "$(curl -s $C -X POST "$B/schedule/cell?location=1" -d "{\"location_id\":1,\"date\":\"2026-01-08\",\"key\":\"Mañana|560|960\",\"employee_id\":$E}" -o /dev/null -w '%{http_code}')"

TAGID=$(curl -s $C -X POST "$B/staff-tags?location=1" -d '{"location_id":1,"name":"Cocinero","color":"#2d6cdf"}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
chk "tag created" "Cocinero" "$(curl -s $C "$B/staff-tags?location=1" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["name"])')"
curl -s $C -X PUT "$B/employees/$E?location=1" -d "{\"location_id\":1,\"tag_id\":$TAGID}" >/dev/null
chk "employee carries tag" "Cocinero" "$(curl -s $C "$B/employees?location=1" | python3 -c 'import json,sys;print([e["tag_name"] for e in json.load(sys.stdin) if e["id"]=='"$E"'][0])')"
chk "schedule exposes tags" 1 "$(curl -s $C "$B/schedule?location=1&week=2026-01-05" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)["tags"]))')"
curl -s $C -X DELETE "$B/staff-tags/$TAGID?location=1" >/dev/null
chk "deleting tag keeps person" 1 "$(curl -s $C "$B/employees?location=1" | python3 -c 'import json,sys;print(len([e for e in json.load(sys.stdin) if e["id"]=='"$E"']))')"

echo "== custom period =="
CP=$(curl -s $C "$B/dashboard?location=1&granularity=custom&start=2026-01-01&end=2026-01-10")
chk "custom range respected" "2026-01-01" "$(echo "$CP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["current"]["start"])')"
chk "custom prev is preceding 10d" "2025-12-22" "$(echo "$CP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["previous"]["start"])')"


echo "== employee dates & channels =="
EMPF=$(curl -s $C -X POST "$B/employees?location=1" -d '{"location_id":1,"name":"Gone","pay_type":"hourly","rate":100,"start_date":"2026-01-01","end_date":"2026-01-02"}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
chk "former hidden by default" 1 "$(curl -s $C "$B/employees?location=1" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)))')"
chk "former shown on request" 2 "$(curl -s $C "$B/employees?location=1&former=1" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)))')"
chk "assign outside range refused" 400 "$(curl -s $C -X POST "$B/schedule/turns/$TURN/assign?location=1" -d "{\"location_id\":1,\"employee_id\":$EMPF}" -o /dev/null -w '%{http_code}')"
chk "channels endpoint" 200 "$(curl -s $C "$B/channels?location=1&granularity=custom&start=2026-01-01&end=2026-01-31" -o /dev/null -w '%{http_code}')"

chk "recon locked without PIN" 423 "$(curl -s $C -X POST "$B/reconcile?location=1" -d "{\"location_id\":1,\"category_id\":$UBER,\"start\":\"2026-01-01\",\"end\":\"2026-01-31\",\"actual_net\":100}" -o /dev/null -w '%{http_code}')"
chk "recon wrong PIN" 403 "$(curl -s $C -X POST $B/reconcile/unlock -d '{"pin":"0000"}' -o /dev/null -w '%{http_code}')"
chk "recon unlock" 200 "$(curl -s $C -X POST $B/reconcile/unlock -d '{"pin":"2374"}' -o /dev/null -w '%{http_code}')"
chk "recon saves" 200 "$(curl -s $C -X POST "$B/reconcile?location=1" -d "{\"location_id\":1,\"category_id\":$UBER,\"start\":\"2026-01-01\",\"end\":\"2026-01-31\",\"actual_net\":6500}" -o /dev/null -w '%{http_code}')"
chk "actual overrides estimate" 500 "$(curl -s $C "$B/dashboard?location=1&granularity=custom&start=2026-01-01&end=2026-01-31" | python3 -c 'import json,sys;print(round(json.load(sys.stdin)["current"]["costs"]["commissionAdjustment"]))')"

echo "== employee removal & batch schedule =="
DELEMP=$(curl -s $C -X POST "$B/employees?location=1" -d '{"location_id":1,"name":"Temp","pay_type":"hourly","rate":50,"start_date":"2020-01-01"}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
FUTTURN=$(curl -s $C -X POST "$B/schedule/turns?location=1" -d "{\"location_id\":1,\"date\":\"2099-01-05\",\"label\":\"F\",\"start_min\":540,\"end_min\":1020}" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
curl -s $C -X POST "$B/schedule/assignments?location=1" -d "{\"location_id\":1,\"adds\":[{\"turn_id\":$FUTTURN,\"employee_id\":$DELEMP}],\"removes\":[]}" >/dev/null
chk "batch assign applied" 1 "$(curl -s $C "$B/employees/$DELEMP/impact?location=1" | python3 -c 'import json,sys;print(json.load(sys.stdin)["upcomingCount"])')"
curl -s $C -X DELETE "$B/employees/$DELEMP?location=1&mode=former&clear_upcoming=1" >/dev/null
chk "upcoming shifts cleared" 0 "$(curl -s $C "$B/employees/$DELEMP/impact?location=1" | python3 -c 'import json,sys;print(json.load(sys.stdin)["upcomingCount"])')"
chk "former kept in records" 1 "$(curl -s $C "$B/employees?location=1&former=1" | python3 -c 'import json,sys;print(len([e for e in json.load(sys.stdin) if e["name"]=="Temp"]))')"

echo "== break-even sanity & one-off categories =="
curl -s $C -X POST $B/oneoff -d "{\"location_id\":1,\"date\":\"2026-01-05\",\"description\":\"Compra abarrotes\",\"amount\":1000,\"invoiced\":true,\"category_id\":$FOOD}" >/dev/null
DF=$(curl -s $C "$B/dashboard?location=1&granularity=day&date=2026-01-05")
chk "categorized one-off joins day-to-day" 5500 "$(echo "$DF" | python3 -c 'import json,sys;print(round(json.load(sys.stdin)["current"]["costs"]["variable"]))')"
chk "break-even stays plausible" "True" "$(echo "$DF" | python3 -c 'import json,sys;b=json.load(sys.stdin)["breakEven"];print(b["salesNeeded"] is None or b["salesNeeded"] < 200000)')"
chk "ratio under 90%" "True" "$(echo "$DF" | python3 -c 'import json,sys;print(json.load(sys.stdin)["breakEven"]["ratio"] < 0.9)')"

echo "== moves & edits =="
chk "move revenue" 200 "$(curl -s $C -X POST $B/revenue/move -d '{"location_id":1,"from_date":"2026-01-05","to_date":"2026-01-06"}' -o /dev/null -w '%{http_code}')"
chk "move back" 200 "$(curl -s $C -X POST $B/revenue/move -d '{"location_id":1,"from_date":"2026-01-06","to_date":"2026-01-05"}' -o /dev/null -w '%{http_code}')"

echo "== manager permissions =="
curl -s $C -X POST $B/users -d '{"name":"M","email":"m@t.mx","password":"manager123","locationIds":[1]}' >/dev/null
curl -s -c /tmp/sm.cm -X POST $B/login $J -d '{"email":"m@t.mx","password":"manager123"}' >/dev/null
M="-b /tmp/sm.cm -H Content-Type:application/json"
chk "mgr no categories" 403 "$(curl -s $M -X POST "$B/categories/revenue?location=1" -d '{"location_id":1,"name":"X"}' -o /dev/null -w '%{http_code}')"
chk "mgr no users" 403 "$(curl -s $M $B/users -o /dev/null -w '%{http_code}')"
chk "mgr can log" 200 "$(curl -s $M -X PUT $B/revenue -d '{"location_id":1,"date":"2026-01-07","total":1}' -o /dev/null -w '%{http_code}')"

echo "== analytics endpoints respond =="
chk "forecast" 200 "$(curl -s $C "$B/forecast?location=1" -o /dev/null -w '%{http_code}')"
chk "insights" 200 "$(curl -s $C "$B/insights?location=1" -o /dev/null -w '%{http_code}')"
chk "compare" 200 "$(curl -s $C "$B/compare" -o /dev/null -w '%{http_code}')"
chk "goals" 200 "$(curl -s $C -X PUT $B/goals -d '{"location_id":1,"type":"profit","target":10000}' -o /dev/null -w '%{http_code}')"
chk "recalc" 200 "$(curl -s $C -X POST "$B/admin/recalc-commissions?location=1" -d '{"location_id":1}' -o /dev/null -w '%{http_code}')"
chk "import" 200 "$(curl -s $C -X POST "$B/import?location=1" -d '{"location_id":1,"type":"revenue","rows":[{"date":"2026-01-02","total":"100"}]}' -o /dev/null -w '%{http_code}')"

echo "== recurring costs: end date, ending, deleting =="
RCAT=$(curl -s $C "$B/categories?location=1" | python3 -c 'import json,sys;print(json.load(sys.stdin)["recurring"][0]["id"])')
REC=$(curl -s $C -X POST "$B/recurring?location=1" -d "{\"location_id\":1,\"category_id\":$RCAT,\"description\":\"Smoke rent\",\"amount\":3000,\"frequency\":\"monthly\",\"start_date\":\"2026-01-01\",\"end_date\":\"2026-01-15\"}")
RID=$(echo "$REC" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
chk "created with end date" "True" "$([ -n "$RID" ] && echo True)"
chk "end before start rejected" 400 "$(curl -s $C -X POST "$B/recurring?location=1" -d "{\"location_id\":1,\"category_id\":$RCAT,\"description\":\"Bad\",\"amount\":10,\"frequency\":\"monthly\",\"start_date\":\"2026-02-10\",\"end_date\":\"2026-02-01\"}" -o /dev/null -w '%{http_code}')"
chk "ended costs are listed apart" "True" "$(curl -s $C "$B/recurring?location=1" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(any(i["description"]=="Smoke rent" for i in d["ended"]))')"
chk "and not among the active ones" "False" "$(curl -s $C "$B/recurring?location=1" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(any(i["description"]=="Smoke rent" for i in d["active"]))')"
chk "purge refused once it applied" 409 "$(curl -s $C -X DELETE "$B/recurring/$RID?location=1" -d '{"location_id":1,"mode":"purge"}' -o /dev/null -w '%{http_code}')"
chk "resume brings it back" 200 "$(curl -s $C -X POST "$B/recurring/$RID/resume?location=1" -d '{"location_id":1}' -o /dev/null -w '%{http_code}')"
chk "active again" "True" "$(curl -s $C "$B/recurring?location=1" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(any(i["description"]=="Smoke rent" for i in d["active"]))')"
chk "end it" 200 "$(curl -s $C -X DELETE "$B/recurring/$RID?location=1" -d '{"location_id":1,"mode":"end"}' -o /dev/null -w '%{http_code}')"
FUT=$(curl -s $C -X POST "$B/recurring?location=1" -d "{\"location_id\":1,\"category_id\":$RCAT,\"description\":\"Future only\",\"amount\":500,\"frequency\":\"monthly\",\"start_date\":\"2099-01-01\"}" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
chk "never-applied cost can be purged" 200 "$(curl -s $C -X DELETE "$B/recurring/$FUT?location=1" -d '{"location_id":1,"mode":"purge"}' -o /dev/null -w '%{http_code}')"
chk "and it is really gone" "False" "$(curl -s $C "$B/recurring?location=1" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(any(i["description"]=="Future only" for i in d["active"]+d["ended"]))')"

echo "== order routing endpoints =="
chk "unassigned list" 200 "$(curl -s $C "$B/webhooks/pd-unassigned" -o /dev/null -w '%{http_code}')"
chk "repair dry run" "True" "$(curl -s $C -X POST "$B/webhooks/pd-repair-locations" -d '{}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["dryRun"])')"
chk "apply needs confirmation" "True" "$(curl -s $C -X POST "$B/webhooks/pd-repair-locations" -d '{"apply":true}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["dryRun"])')"
chk "restaurant id saves" 200 "$(curl -s $C -X POST "$B/webhooks/pd-config?location=1" -d '{"location_id":1,"pd_store_id":"smoke-store-1"}' -o /dev/null -w '%{http_code}')"
chk "re-saving the same id is fine" 200 "$(curl -s $C -X POST "$B/webhooks/pd-config?location=1" -d '{"location_id":1,"pd_store_id":"smoke-store-1"}' -o /dev/null -w '%{http_code}')"

echo "== period aggregation regression =="
node scripts/period-tests.js >/tmp/period-out.txt 2>&1 || FAIL=1
chk "period tests" "PASS" "$(grep -q 'ALL PERIOD TESTS PASSED' /tmp/period-out.txt && echo PASS || echo FAIL)"

echo "== vista de gerente (tablet) =="
node scripts/gerente-tests.js >/tmp/gerente-out.txt 2>&1 || FAIL=1
chk "gerente tests" "PASS" "$(grep -q 'ALL GERENTE TESTS PASSED' /tmp/gerente-out.txt && echo PASS || echo FAIL)"

echo "== inventario (insumos + compras + gráficas) =="
node scripts/inventario-tests.js >/tmp/inventario-out.txt 2>&1 || FAIL=1
chk "inventario tests" "PASS" "$(grep -q 'ALL INVENTARIO TESTS PASSED' /tmp/inventario-out.txt && echo PASS || echo FAIL)"

echo "== account types (credit cards + cashback) =="
DATA_DIR=/tmp/aldia-accounts-tests node scripts/accounts-tests.js >/tmp/accounts-out.txt 2>&1 || FAIL=1
chk "accounts tests" "PASS" "$(grep -q 'ALL ACCOUNTS TESTS PASSED' /tmp/accounts-out.txt && echo PASS || echo FAIL)"

echo "== checador (registro de jornada) =="
DATA_DIR=/tmp/aldia-timeclock-tests node scripts/timeclock-tests.js >/tmp/timeclock-out.txt 2>&1 || FAIL=1
chk "timeclock tests" "PASS" "$(grep -q 'ALL TIMECLOCK TESTS PASSED' /tmp/timeclock-out.txt && echo PASS || echo FAIL)"
DATA_DIR=/tmp/aldia-stock-tests node scripts/stock-tests.js >/tmp/stock-out.txt 2>&1 || FAIL=1
chk "inventory stock tests" "PASS" "$(grep -q 'ALL STOCK TESTS PASSED' /tmp/stock-out.txt && echo PASS || echo FAIL)"
DATA_DIR=/tmp/aldia-prep-tests node scripts/prep-tests.js >/tmp/prep-out.txt 2>&1 || FAIL=1
chk "preparación tests" "PASS" "$(grep -q 'ALL PREP TESTS PASSED' /tmp/prep-out.txt && echo PASS || echo FAIL)"

echo "== order routing regression =="
node scripts/routing-tests.js >/tmp/routing-out.txt 2>&1 || FAIL=1
chk "routing tests" "PASS" "$(grep -q 'ALL ROUTING TESTS PASSED' /tmp/routing-out.txt && echo PASS || echo FAIL)"

echo
if [ $FAIL -eq 0 ]; then echo "ALL TESTS PASSED"; else echo "FAILURES PRESENT"; exit 1; fi
