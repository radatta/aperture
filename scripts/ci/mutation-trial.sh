#!/usr/bin/env bash
# The mutation-trial run: StrykerJS on one packages/shared module, from a scratch install that never touches a
# tracked manifest. On a GitHub hosted runner (.github/workflows/mutation-trial.yml) it runs the full trial and leaves
# the report in mutation-report/ at the checkout root for the upload step. Anywhere else it can only dry-run — the
# initial test run at concurrency 1, no mutant — with its output in the scratch dir, so the container never runs
# mutants and the checkout stays clean. Versions: Stryker pinned here, vitest and typescript copied from shared's pins.
set -uo pipefail

[ $# -eq 0 ] || {
  echo "usage: bash scripts/ci/mutation-trial.sh  (no arguments; off a GitHub runner it only dry-runs)" >&2
  exit 2
}

STRYKER=10.1.1
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd) || exit 1
PKG="$ROOT/packages/shared" # the workflow's upload fallback names this package too
CONFIG="$ROOT/scripts/ci/mutation-trial.stryker.json"

# Full mode needs every runner marker, and none of the COI container's: GITHUB_ACTIONS alone is one variable anyone
# can set, and a full run here would take 8 of the shared container's 9 cores.
if [ "${GITHUB_ACTIONS:-}" = true ] && [ -n "${RUNNER_TEMP:-}" ] && [ "${GITHUB_WORKSPACE:-}" = "$ROOT" ] &&
  [ ! -e /workspace/.coi ]; then
  MODE=full
else
  MODE=dry-run
fi
echo "mutation-trial: mode=$MODE"
# On Actions a dry run would end green with no result: a runner marker missing is an error, not a quieter mode.
if [ "$MODE" = dry-run ] && [ "${GITHUB_ACTIONS:-}" = true ]; then
  echo "::error::on Actions, but not every runner marker matched; refusing a dry run"
  exit 1
fi

# shared's vitest config adds a heavy.sh globalSetup by relative path, which Stryker's sandbox copy can't reach.
unset HEAVY_DETAIL_DIR

SCRATCH=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/mutation-trial.XXXXXX") || exit 1
if [ "$MODE" = full ]; then
  OUT="$ROOT/mutation-report"
  ARGS=()
else
  OUT="$SCRATCH/report"
  ARGS=(--dryRunOnly --concurrency 1)
fi

# Locally the scratch dir goes, all but its report/, and so does what Stryker left in the package.
META=''
cleanup() {
  local rc=$?
  [ -n "$META" ] && echo "exit=$rc" >>"$META"
  rm -rf "$SCRATCH/node_modules"
  [ "$MODE" = full ] && return
  rm -f "$SCRATCH/package.json" "$SCRATCH/pnpm-lock.yaml" "$SCRATCH/pnpm-workspace.yaml"
  rm -rf "$PKG/.stryker-tmp" "$PKG/reports/mutation" "$PKG/stryker.log"
  rmdir "$PKG/reports" 2>/dev/null
  echo "mutation-trial: dry run; output kept in $OUT"
}
trap cleanup EXIT
mkdir -p "$OUT"

# Written first, so a run that dies early still says what it ran on; the trap appends its exit code.
META="$OUT/meta.txt"
{
  echo "head=$(git -C "$ROOT" rev-parse HEAD)"
  echo "mode=$MODE args=${ARGS[*]:-none} node=$(node --version) pnpm=$(pnpm --version) stryker=$STRYKER nproc=$(nproc)"
} >"$META"

# The scratch project: pnpm via corepack at the root's packageManager, Stryker flat beside its plugin (the default
# plugin glob scans core's own @stryker-mutator folder), vitest and typescript at shared's versions so neither is a
# newer copy; typescript because core's tsconfig preprocessor (it rewrites the sandbox copy's relative `extends`)
# imports it. A missing pin fails here, not as a bad spec in pnpm.
node - "$ROOT/package.json" "$PKG/package.json" "$STRYKER" >"$SCRATCH/package.json" <<'JS' || exit 1
const [root, pkg, stryker] = process.argv.slice(2);
const pin = (file, path) => {
  const v = path.reduce((o, k) => o?.[k], require(file));
  if (typeof v !== 'string') throw new Error(`no ${path.join('.')} in ${file}`);
  return v;
};
const shared = (name) => pin(pkg, ['devDependencies', name]);
const manifest = {
  name: 'mutation-trial-scratch',
  private: true,
  packageManager: pin(root, ['packageManager']),
  devDependencies: {
    '@stryker-mutator/core': stryker,
    '@stryker-mutator/vitest-runner': stryker,
    typescript: shared('typescript'),
    vitest: shared('vitest'),
  },
};
console.log(JSON.stringify(manifest, null, 2));
JS
printf 'nodeLinker: hoisted\nstrictDepBuilds: false\n' >"$SCRATCH/pnpm-workspace.yaml"
node -p 'const d = require(process.argv[1]).devDependencies; `vitest=${d.vitest} typescript=${d.typescript}`' \
  "$SCRATCH/package.json" >>"$META"

t0=$(date +%s)
(cd "$SCRATCH" && CI=true pnpm install --no-frozen-lockfile) >"$OUT/install.log" 2>&1
install_rc=$?
t1=$(date +%s)
cp "$SCRATCH/pnpm-lock.yaml" "$OUT/scratch-lock.yaml" 2>/dev/null
if [ "$install_rc" -ne 0 ]; then
  cat "$OUT/install.log"
  echo "install_s=$((t1 - t0)) install_rc=$install_rc" >>"$META"
  echo "::error::scratch install failed ($install_rc)"
  exit "$install_rc"
fi

cd "$PKG" || exit 1
node "$SCRATCH/node_modules/@stryker-mutator/core/bin/stryker.js" run "$CONFIG" "${ARGS[@]}" 2>&1 | tee "$OUT/stryker-output.txt"
rc=${PIPESTATUS[0]}
t2=$(date +%s)

cp reports/mutation/mutation.json reports/mutation/mutation.html stryker.log "$OUT/" 2>/dev/null
# A green full run with no report would read as a result: it isn't one.
if [ "$MODE" = full ] && [ "$rc" -eq 0 ] && [ ! -s "$OUT/mutation.json" ]; then
  echo "::error::Stryker exited 0 but wrote no reports/mutation/mutation.json"
  rc=1
fi
echo "install_s=$((t1 - t0)) stryker_s=$((t2 - t1)) rc=$rc" >>"$META"
cat "$META"
exit "$rc"
