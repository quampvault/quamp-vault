# Sourced by the other scripts: toolchain on PATH, test key paths.
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
export QV="$HOME/qv"
command -v cc >/dev/null 2>&1 || export PATH="$HOME/qv/bin:$PATH"
