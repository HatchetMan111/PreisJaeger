#!/usr/bin/env bash
# PreisJaeger Harness: Syntax + Unit-Tests + HTTP-Smoke (ohne echte Shops).
# Aufruf: bash harness/run.sh
set -Eeuo pipefail
unset -f grep 2>/dev/null || true

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "PASS: $*"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL: $*"; }

echo "== Syntax =="
for f in app/server.js app/lib/*.js app/public/app.js app/test/*.js; do
  if node --check "$f" 2>/tmp/pj-nodecheck.err; then ok "node --check $f"; else bad "node --check $f: $(cat /tmp/pj-nodecheck.err)"; fi
done
if bash -n install/preisjaeger.sh; then ok "bash -n install/preisjaeger.sh"; else bad "bash -n install/preisjaeger.sh"; fi
if command -v shellcheck >/dev/null 2>&1; then
  if shellcheck -S warning install/preisjaeger.sh harness/run.sh; then ok "shellcheck"; else bad "shellcheck"; fi
else
  echo "SKIP: shellcheck nicht installiert"
fi

echo "== Abhaengigkeiten + Unit-Tests =="
if [[ ! -d app/node_modules ]]; then
  (cd app && npm ci --omit=dev --no-audit --no-fund) || bad "npm ci"
fi
# --test-force-exit (package.json): das geladene mcp-shop-server-Utils-Modul
# (Playwright) haelt Handles offen, sonst beendet sich der Testprozess nicht.
if (cd app && npm test 2>&1 | tee /tmp/pj-npmtest.log); then
  ok "npm test ($(grep -c '^ok' /tmp/pj-npmtest.log || true) ok-Zeilen)"
else
  bad "npm test"; tail -30 /tmp/pj-npmtest.log
fi

echo "== HTTP-Smoke (Health + Validierung, keine Shop-Suche) =="
SMOKE_DIR="$(mktemp -d)"
SMOKE_PORT=18097
PORT=$SMOKE_PORT HOST=127.0.0.1 DB_PATH="$SMOKE_DIR/smoke.db" \
  node app/server.js >"$SMOKE_DIR/server.log" 2>&1 &
SMOKE_PID=$!
cleanup() { kill "$SMOKE_PID" 2>/dev/null || true; rm -rf "$SMOKE_DIR"; }
trap cleanup EXIT

UP=0
for _ in $(seq 1 30); do
  if curl -fs "http://127.0.0.1:$SMOKE_PORT/api/health" >/dev/null 2>&1; then UP=1; break; fi
  sleep 0.5
done
if [[ "$UP" == "1" ]]; then ok "GET /api/health"; else bad "GET /api/health"; cat "$SMOKE_DIR/server.log"; fi

check_code() { # name expected_code curl-args...
  local name="$1" want="$2"; shift 2
  local got
  got="$(curl -s -o /tmp/pj-smoke-body.json -w '%{http_code}' "$@")"
  if [[ "$got" == "$want" ]]; then ok "$name (HTTP $got)"; else bad "$name (HTTP $got, erwartet $want): $(cat /tmp/pj-smoke-body.json)"; fi
}

check_code "POST /api/search ohne query -> 400" 400 -X POST -H 'Content-Type: application/json' \
  -d '{}' "http://127.0.0.1:$SMOKE_PORT/api/search"
check_code "POST /api/search kaputter Preis -> 400" 400 -X POST -H 'Content-Type: application/json' \
  -d '{"query":"x","price_min":"abc"}' "http://127.0.0.1:$SMOKE_PORT/api/search"
check_code "POST /api/search Min>Max -> 400" 400 -X POST -H 'Content-Type: application/json' \
  -d '{"query":"x","price_min":"100","price_max":"50"}' "http://127.0.0.1:$SMOKE_PORT/api/search"
check_code "POST /api/settings kaputter Timeout -> 400" 400 -X POST -H 'Content-Type: application/json' \
  -d '{"key":"SHOP_TIMEOUT_MS","value":"abc"}' "http://127.0.0.1:$SMOKE_PORT/api/settings"
check_code "POST kaputtes JSON -> 400 JSON (kein HTML)" 400 -X POST -H 'Content-Type: application/json' \
  -d '{kaputt' "http://127.0.0.1:$SMOKE_PORT/api/search"
check_code "GET /api/unbekannt -> 404 JSON" 404 "http://127.0.0.1:$SMOKE_PORT/api/unbekannt"
check_code "GET / -> 200" 200 "http://127.0.0.1:$SMOKE_PORT/"
check_code "GET /api/history/export?format=csv -> 200" 200 \
  "http://127.0.0.1:$SMOKE_PORT/api/history/export?format=csv"

cleanup
trap - EXIT

echo ""
echo "Harness: $PASS PASS, $FAIL FAIL"
[[ "$FAIL" -eq 0 ]]
