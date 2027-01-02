#!/usr/bin/env bash
#
# End-to-end check against a running instance. Read-only apart from the login:
# it never starts, stops or deletes anything.
#
#   ./smoke.sh                        # localhost:8420, password from $SHX_PASSWORD
#   ./smoke.sh http://box:8420        # another host
#
set -uo pipefail

BASE="${1:-http://127.0.0.1:8420}"
USERNAME="${SHX_USERNAME:-admin}"
PASSWORD="${SHX_PASSWORD:-}"
JAR="$(mktemp)"
trap 'rm -f "$JAR"' EXIT

PASS=0
FAIL=0

ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; PASS=$((PASS+1)); }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$*"; FAIL=$((FAIL+1)); }

# check <label> <expected-status> <curl args...>
check() {
  local label="$1" expected="$2"; shift 2
  local status
  status="$(curl -s -o /dev/null -w '%{http_code}' "$@")"
  if [[ "$status" == "$expected" ]]; then ok "$label ($status)"; else bad "$label: expected $expected, got $status"; fi
}

api() { curl -s -b "$JAR" "$BASE/api$1"; }
post() {
  curl -s -b "$JAR" -c "$JAR" -X POST "$BASE/api$1" \
    -H 'Content-Type: application/json' -H 'X-Requested-With: shx' -H "Origin: $BASE" \
    ${2:+-d "$2"}
}

echo "Smoke test against $BASE"
echo

echo "Reachability"
check "GET /api/health is open" 200 "$BASE/api/health"
check "GET /api/servers without sign-in" 401 "$BASE/api/servers"

echo
echo "Sign-in"
if [[ -z "$PASSWORD" ]]; then
  printf '  Password for %s: ' "$USERNAME"
  read -rs PASSWORD
  echo
fi

check "Sign-in with a wrong password" 401 -X POST "$BASE/api/auth/login" \
  -H 'Content-Type: application/json' -H 'X-Requested-With: shx' -H "Origin: $BASE" \
  -d '{"username":"'"$USERNAME"'","password":"definitely-wrong-'"$RANDOM"'"}'

check "Sign-in without CSRF header" 403 -X POST "$BASE/api/auth/login" \
  -H 'Content-Type: application/json' -H "Origin: $BASE" \
  -d '{"username":"'"$USERNAME"'","password":"'"$PASSWORD"'"}'

check "Sign-in with a foreign origin" 403 -X POST "$BASE/api/auth/login" \
  -H 'Content-Type: application/json' -H 'X-Requested-With: shx' -H 'Origin: http://evil.invalid' \
  -d '{"username":"'"$USERNAME"'","password":"'"$PASSWORD"'"}'

LOGIN="$(curl -s -c "$JAR" -X POST "$BASE/api/auth/login" \
  -H 'Content-Type: application/json' -H 'X-Requested-With: shx' -H "Origin: $BASE" \
  -d '{"username":"'"$USERNAME"'","password":"'"$PASSWORD"'"}')"
if grep -q '"username"' <<<"$LOGIN"; then ok "Sign-in succeeded"; else bad "Sign-in failed: $LOGIN"; exit 1; fi
grep -qi 'httponly' "$JAR" && ok "Cookie is HttpOnly" || bad "Cookie is not HttpOnly"

echo
echo "Core functions"
for path in /version /system /models /images /servers /profiles /settings /updates/app /jobs /media; do
  check "GET $path" 200 -b "$JAR" "$BASE/api$path"
done

echo
echo "Protections"
check "Path traversal when deleting" 404 -b "$JAR" -X DELETE "$BASE/api/models?key=../../etc/passwd" \
  -H 'X-Requested-With: shx' -H "Origin: $BASE"

check "Unknown image" 400 -b "$JAR" -X POST "$BASE/api/images/pull" \
  -H 'Content-Type: application/json' -H 'X-Requested-With: shx' -H "Origin: $BASE" \
  -d '{"ref":"docker.io/evil/thing:latest"}'

echo
echo "Summary"
api /system | node -e '
  let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>{
    const j=JSON.parse(s);
    const gib=(b)=>b==null?"–":(b/1024**3).toFixed(1)+" GiB";
    console.log("  GPU:", j.gpu ? `${j.gpu.busyPercent ?? "–"} % · GTT ${gib(j.gpu.gttUsed)} / ${gib(j.gpu.gttTotal)}` : "not found");
    console.log("  RAM:", `${gib(j.memory?.usedBytes)} / ${gib(j.memory?.totalBytes)}`);
  });
' 2>/dev/null || echo "  (summary not available)"

api /servers | node -e '
  let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>{
    const j=JSON.parse(s);
    console.log("  Server:", j.servers.length ? j.servers.map(x=>`${x.name} (${x.state})`).join(", ") : "none");
  });
' 2>/dev/null || true

echo
if [[ $FAIL -eq 0 ]]; then
  printf '\033[32m%d/%d checks passed.\033[0m\n' "$PASS" "$((PASS+FAIL))"
else
  printf '\033[31m%d of %d checks failed.\033[0m\n' "$FAIL" "$((PASS+FAIL))"
  exit 1
fi
