#!/usr/bin/env bash
# Rust (rustup) and Agave/Solana CLI from the official sources, no sudo.
set -eo pipefail
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
sh -c "$(curl -sSfL https://release.anza.xyz/stable/install)"
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
grep -q 'solana/install/active_release' ~/.bashrc || echo 'export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"' >> ~/.bashrc
rustc --version; cargo --version; solana --version
echo "TOOLCHAIN OK"
