#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"
command -v node >/dev/null 2>&1 || { echo "Node.js 18+ が必要です。"; exit 1; }
COMPILER="${CXX:-g++}"
command -v "$COMPILER" >/dev/null 2>&1 || { echo "$COMPILER が見つかりません。"; exit 1; }
echo "Starting Code Studio at http://127.0.0.1:3000"
node server.js
