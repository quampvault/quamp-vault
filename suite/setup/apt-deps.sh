#!/usr/bin/env bash
# Build dependencies for Rust/Solana programs. Needs the Ubuntu sudo password (typed by the user).
set -eo pipefail
sudo apt-get update
sudo apt-get install -y build-essential pkg-config libudev-dev llvm libclang-dev protobuf-compiler libssl-dev
echo "APT DEPS OK"
