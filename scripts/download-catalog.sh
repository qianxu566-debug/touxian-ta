#!/usr/bin/env bash
set -euo pipefail
# The public /catalog.gz is a short preview for old browsers. It must never
# become the source for a subsequent release, even during a GitHub outage.
for delay in 0 5 15; do
  sleep "$delay"
  if gh release download catalog-latest -p catalog.gz --clobber 2>/dev/null &&
      gzip -t catalog.gz && python3 scripts/check_intro_coverage.py --source-only catalog.gz; then
    exit 0
  fi
done
echo "::error::无法获取完整书目，保留上次发布版本"
exit 1
