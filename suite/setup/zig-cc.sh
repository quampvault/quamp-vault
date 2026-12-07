#!/usr/bin/env bash
# C linker without sudo: the official Zig toolchain in ~/qv/zig, used as `cc` for host build scripts.
set -eo pipefail
. "$(dirname "$0")/env.sh"
mkdir -p "$QV" && cd "$QV"
if [ ! -x zig/zig ]; then
  URL=$(curl -sSf https://ziglang.org/download/index.json | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["0.14.1"]["x86_64-linux"]["tarball"])')
  echo "download $URL"
  curl -sSfL "$URL" -o zig.tar.xz
  mkdir -p zig && tar -xJf zig.tar.xz -C zig --strip-components=1 && rm zig.tar.xz
fi
mkdir -p "$QV/bin"
printf '#!/usr/bin/env bash\nexec "%s/zig/zig" cc -target x86_64-linux-gnu "$@"\n' "$QV" > "$QV/bin/cc"
printf '#!/usr/bin/env bash\nexec "%s/zig/zig" ar "$@"\n' "$QV" > "$QV/bin/ar"
chmod +x "$QV/bin/cc" "$QV/bin/ar"
"$QV/zig/zig" version
