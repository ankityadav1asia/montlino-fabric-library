#!/bin/bash
# Double-click to run the order desk on this computer. Needs Node.js 20.12 or newer (nodejs.org).
cd "$(dirname "$0")" || exit 1
command -v node >/dev/null || { echo "Please install Node.js from https://nodejs.org first."; exit 1; }
(sleep 1; open http://localhost:8090/orders/ 2>/dev/null || xdg-open http://localhost:8090/orders/ 2>/dev/null) &
node orders/server.mjs
