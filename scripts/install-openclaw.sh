#!/usr/bin/env bash
set -euo pipefail
umask 077
claw_root=${POLYNOMIAL_OPENCLAW_DIR:-"$HOME/.local/share/polynomial-openclaw"}
claw_version=2026.12.24
mkdir -p "$claw_root/runtime"
claw_node_version=26.15.1
claw_node="$claw_root/node/bin/node"
if [ ! -x "$claw_node" ]; then
  mkdir -p "$claw_root/downloads" "$claw_root/node"
  claw_archive="node-v$claw_node_version-linux-x64.tar.xz"
  curl --proto '=https' --tlsv1.2 -fsSL --max-time 180 "https://nodejs.org/dist/v$claw_node_version/$claw_archive" -o "$claw_root/downloads/$claw_archive"
  curl --proto '=https' --tlsv1.2 -fsSL --max-time 30 "https://nodejs.org/dist/v$claw_node_version/SHASUMS256.txt" -o "$claw_root/downloads/SHASUMS256.txt"
  ( cd "$claw_root/downloads"; awk -v name="$claw_archive" '$2 == name {print}' SHASUMS256.txt > selected.sha256; test -s selected.sha256; sha256sum --check selected.sha256 )
  tar -xJf "$claw_root/downloads/$claw_archive" -C "$claw_root/node" --strip-components=1
fi
export PATH="$claw_root/node/bin:$PATH"
if [ ! -f "$claw_root/runtime/node_modules/openclaw/openclaw.mjs" ]; then
  NODE_OPTIONS=--max-old-space-size=1024 npm install --prefix "$claw_root/runtime" --omit=dev --no-audit --no-fund "openclaw@$claw_version"
fi
install -m 600 ops/openclaw/relay.js "$claw_root/relay.js"
install -m 600 ops/openclaw/collect.js "$claw_root/collect.js"
POLYNOMIAL_OPENCLAW_DIR="$claw_root" node ops/openclaw/configure.js "$claw_version"
POLYNOMIAL_OPENCLAW_DIR="$claw_root" node ops/openclaw/validate.js
POLYNOMIAL_OPENCLAW_DIR="$claw_root" node "$claw_root/collect.js"
systemctl --user daemon-reload
systemctl --user enable polynomial-openclaw-relay.service polynomial-openclaw-snapshot.timer polynomial-openclaw.service
systemctl --user restart polynomial-openclaw-relay.service polynomial-openclaw-snapshot.timer polynomial-openclaw.service
systemctl --user start polynomial-openclaw-snapshot.service
systemctl --user is-active polynomial-openclaw.service polynomial-openclaw-relay.service
