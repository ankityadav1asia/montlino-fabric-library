#!/usr/bin/env bash
# Run by .github/workflows/publish.yml on every change to main.
#   1. New photos in inbox/, edited labels or changed tools → rebuild fabrics, lookbook and PDFs.
#   2. Commit what was generated.
#   3. Put site/ on the gh-pages branch, which GitHub Pages serves.
# Project files uploaded as montlino-*.zip (for example from a phone) are already built, so 1 is skipped.
set -euo pipefail
cd "$(dirname "$0")/.."
git config user.name "montlino-library-bot"
git config user.email "actions@users.noreply.github.com"

photos=$(find inbox -type f ! -name '.*' 2>/dev/null | head -1)
edited=$(git diff --name-only HEAD~1 HEAD -- catalog pipeline 2>/dev/null | head -1 || true)
if [ -f /tmp/unpacked ]; then
  echo "Project unpacked from the uploaded zip files."
elif [ -n "$photos$edited" ] || [ "${GITHUB_EVENT_NAME:-}" = "workflow_dispatch" ]; then
  if [ -z "${SKIP_INSTALL:-}" ]; then
    pip install -q -r pipeline/requirements.txt
    npm install --no-audit --no-fund --silent
    npx playwright install --with-deps chromium
  fi
  bash pipeline/build_all.sh
else
  echo "No new photos or label changes: publishing the site as it is."
fi

git add -A
git diff --cached --quiet || git commit -q -m "Library update [skip ci]"
git push -q origin HEAD:main

commit=$(git commit-tree "$(git rev-parse HEAD:site)" -m "Publish $(git rev-parse --short HEAD)")
git push -q -f origin "$commit:refs/heads/gh-pages"
echo "Published."
