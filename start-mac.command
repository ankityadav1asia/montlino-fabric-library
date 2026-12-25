#!/bin/bash
# Double-click to run the demo on this computer.
cd "$(dirname "$0")" || exit 1
(sleep 1; open http://localhost:8080 2>/dev/null || xdg-open http://localhost:8080 2>/dev/null) &
python3 -m http.server 8080 --directory site
