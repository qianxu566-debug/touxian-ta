#!/usr/bin/env bash
set -euo pipefail
# Use the exact bundled site about to be uploaded. Browser tests use local
# responses, including images. External CDN probes run separately.
python3 scripts/check_intro_coverage.py _site catalog.gz
node --test scripts/tests/media-failover.test.mjs
export NODE_PATH="$PWD/scripts/frontend/node_modules"
timeout 90s node server/test-browser/startup-performance.cjs _site --executable "$(command -v google-chrome)"
timeout 90s node server/test-browser/intro-regression.cjs _site
timeout 90s node server/test-browser/intro-webview.cjs _site
timeout 90s node server/test-browser/debut-publication.cjs _site
