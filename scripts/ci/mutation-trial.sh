#!/usr/bin/env bash
# The mutation-trial run: StrykerJS on one packages/shared module, from a scratch install that never touches a
# tracked manifest. On GitHub Actions (.github/workflows/mutation-trial.yml) it runs the full trial and leaves the
# report in mutation-report/ at the checkout root for the upload step. Anywhere else it can only dry-run — the initial
# test run at concurrency 1, no mutant — with its output in the scratch dir, so the container never runs mutants and
# the checkout stays clean. Versions: Stryker pinned here, vitest copied from shared's own pin at run time.
set -uo pipefail

STRYKER=10.1.1
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
PKG="$ROOT/packages/shared"
CONFIG="$ROOT/scripts/ci/mutation-trial.stryker.json"

# shared's vitest config adds a heavy.sh globalSetup by relative path, which Stryker's sandbox copy can't reach.
unset HEAVY_DETAIL_DIR

SCRATCH=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/mutation-trial.XXXXXX") || exit 1
if [ "${GITHUB_ACTIONS:-}" = true ]; then
  OUT="$ROOT/mutation-report"
  ARGS=()
else
  OUT="$SCRATCH/report"
  ARGS=(--dryRunOnly --concurrency 1)
fi

cleanup() {
  rm -rf "$SCRATCH/node_modules" "$SCRATCH/install"
  [ "${GITHUB_ACTIONS:-}" = true ] && return
  rm -rf "$PKG/.stryker-tmp" "$PKG/reports/mutation" "$PKG/stryker.log"
  rmdir "$PKG/reports" 2>/dev/null
  echo "mutation-trial: local dry run; output kept in $OUT"
}
trap cleanup EXIT
mkdir -p "$OUT"

# The scratch project: pnpm via corepack at the root's packageManager, Stryker flat beside its plugin (the default
# plugin glob scans core's own @stryker-mutator folder), vitest and typescript at shared's versions so neither is a
# newer copy.
PM=$(node -p 'require(process.argv[1]).packageManager' "$ROOT/package.json") || exit 1
VITEST=$(node -p 'require(process.argv[1]).devDependencies.vitest' "$PKG/package.json") || exit 1
# core's tsconfig preprocessor (it rewrites the sandbox copy's relative `extends`) imports typescript from beside it.
TS=$(node -p 'require(process.argv[1]).devDependencies.typescript' "$PKG/package.json") || exit 1
cat >"$SCRATCH/package.json" <<EOF
{
  "name": "mutation-trial-scratch",
  "private": true,
  "packageManager": "$PM",
  "devDependencies": {
    "@stryker-mutator/core": "$STRYKER",
    "@stryker-mutator/vitest-runner": "$STRYKER",
    "typescript": "$TS",
    "vitest": "$VITEST"
  }
}
EOF
printf 'nodeLinker: hoisted\nstrictDepBuilds: false\n' >"$SCRATCH/pnpm-workspace.yaml"

t0=$(date +%s)
(cd "$SCRATCH" && CI=true pnpm install --no-frozen-lockfile) >"$OUT/install.log" 2>&1
install_rc=$?
t1=$(date +%s)
cp "$SCRATCH/pnpm-lock.yaml" "$OUT/scratch-lock.yaml" 2>/dev/null
if [ "$install_rc" -ne 0 ]; then
  cat "$OUT/install.log"
  echo "::error::scratch install failed ($install_rc)"
  exit "$install_rc"
fi

cd "$PKG" || exit 1
node "$SCRATCH/node_modules/@stryker-mutator/core/bin/stryker.js" run "$CONFIG" "${ARGS[@]}" 2>&1 | tee "$OUT/stryker-output.txt"
rc=${PIPESTATUS[0]}
t2=$(date +%s)

cp reports/mutation/mutation.json reports/mutation/mutation.html stryker.log "$OUT/" 2>/dev/null
{
  echo "head=$(git -C "$ROOT" rev-parse HEAD)"
  echo "node=$(node --version) pnpm=$(pnpm --version) stryker=$STRYKER vitest=$VITEST typescript=$TS nproc=$(nproc)"
  echo "args=${ARGS[*]:-full}"
  echo "install_s=$((t1 - t0)) stryker_s=$((t2 - t1)) stryker_rc=$rc"
} >"$OUT/meta.txt"
cat "$OUT/meta.txt"
exit "$rc"
