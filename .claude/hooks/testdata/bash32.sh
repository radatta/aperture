#!/bin/bash
# Prints the path of a bash 3.2.57 binary — the bash every Mac ships as /bin/bash — building it on first use from GNU's
# source into ~/.cache/aperture/bash-3.2.57/bash. The fixture runner's `--profile mac` runs the hooks under it
# (.claude/hooks/README.md → Testing). Linux only: on a Mac, /bin/bash already is this bash.
# The tarball is checked against a pinned sha256 before it is unpacked; the build happens in a fresh temp dir and the
# binary moves into the cache in one step, so a concurrent run never picks up a half-built one.
set -euo pipefail
[ $# = 0 ] || { echo "usage: bash32.sh (no arguments): prints the cached bash 3.2.57's path, building it first if needed" >&2; exit 64; }
VERSION=3.2.57
SHA256=3fa9daf85ebf35068f090ce51283ddeeb3c75eb5bc70b1a4a7cb05868bfe06a4
URL=https://ftp.gnu.org/gnu/bash/bash-$VERSION.tar.gz
OUT=${XDG_CACHE_HOME:-$HOME/.cache}/aperture/bash-$VERSION/bash

[ "$(uname -s)" = Linux ] || { echo "bash32.sh: Linux only; on a Mac use /bin/bash" >&2; exit 1; }
if [ -x "$OUT" ] && "$OUT" -c '[ "${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]}" = 3.2 ]'; then
  echo "$OUT"
  exit 0
fi

TMP=$(mktemp -d)
trap 'chmod -R u+w "$TMP" 2>/dev/null; find "$TMP" -mindepth 1 -delete 2>/dev/null; rmdir "$TMP" 2>/dev/null' EXIT
echo "bash32.sh: building bash $VERSION (about 2 min, once)" >&2
curl -fsSL -o "$TMP/src.tar.gz" "$URL"
echo "$SHA256  $TMP/src.tar.gz" | sha256sum -c --quiet - >&2
tar -xzf "$TMP/src.tar.gz" -C "$TMP"
cd "$TMP/bash-$VERSION"
# gcc 14 refuses 2007's C without these; --build because its config.guess predates aarch64.
CFLAGS="-O2 -std=gnu89 -fcommon -Wno-implicit-function-declaration -Wno-implicit-int -Wno-int-conversion -Wno-incompatible-pointer-types" \
  ./configure --build="$(uname -m)-unknown-linux-gnu" --without-bash-malloc >"$TMP/configure.log" 2>&1 \
  || { tail -20 "$TMP/configure.log" >&2; exit 1; }
make -j4 >"$TMP/make.log" 2>&1 || { tail -20 "$TMP/make.log" >&2; exit 1; }
mkdir -p "${OUT%/*}"
cp bash "$OUT.tmp.$$"
mv -f "$OUT.tmp.$$" "$OUT"
echo "$OUT"
