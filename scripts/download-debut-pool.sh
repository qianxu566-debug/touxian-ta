#!/usr/bin/env bash
set -euo pipefail
tmp="$(mktemp ./debut-pool.XXXXXX.tmp)"
trap 'rm -f "$tmp"' EXIT

valid_pool() {
  python3 - "$1" <<'PY'
import gzip
import json
import sys

try:
    with gzip.open(sys.argv[1], 'rt', encoding='utf-8') as source:
        pool = json.load(source)
except (OSError, EOFError, ValueError):
    sys.exit(1)
books = pool.get('books') if isinstance(pool, dict) else None
sys.exit(0 if isinstance(books, dict) and books else 1)
PY
}

for attempt in 1 2 3; do
  if gh release download debut-latest -p debut-pool.json.gz -O "$tmp" --clobber 2>/dev/null && valid_pool "$tmp"; then
    mv "$tmp" debut-pool.json.gz
    exit 0
  fi
  if (( attempt < 3 )); then sleep "$((attempt * 5))"; fi
done
echo '::error::首秀原始快照读取失败，保留当前上线的数据'
exit 1
