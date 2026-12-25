#!/usr/bin/env bash
# One command: new photos in inbox/ → digital fabrics → lookbook → collection PDFs.
set -euo pipefail
cd "$(dirname "$0")/.."
python3 pipeline/process_swatches.py "$@"
[ -f site/model/maps.png ] || python3 pipeline/build_model.py
for c in $(python3 -c "import json;print(' '.join(c['id'] for c in json.load(open('site/data/fabrics.json'))['collections']))"); do
  python3 pipeline/render_look.py --lookbook "$c"
done
node pipeline/build_catalogue.cjs
echo "Done. Preview with:  python3 -m http.server 8080 --directory site"
