"""Use the full rolling debut Release for both production builders."""
import gzip
import json
import time
from http.client import HTTPException
from urllib.request import Request, urlopen

RELEASE_URL = ('https://github.com/qianxu566-debug/touxian-ta/releases/'
               'download/debut-latest/debut-pool.json.gz')


def read_pool(stream):
    with gzip.GzipFile(fileobj=stream, mode='rb') as source:
        pool = json.load(source)
    books = pool.get('books') if isinstance(pool, dict) else None
    if not isinstance(books, dict) or not books:
        raise ValueError('Expected a non-empty debut Release, not a site preview')
    return pool


def load_debut_snapshot(path, *, pages=False, actions=False):
    # Git-connected Pages checkouts don't include the rolling Release asset.
    # Do not write the source asset into the published site or reuse branch cache.
    if pages and not actions and not path.exists():
        for attempt in range(3):
            try:
                req = Request(RELEASE_URL, headers={'User-Agent': 'TouxianTa-Pages/1.0'})
                with urlopen(req, timeout=45) as response:
                    return read_pool(response)
            except (OSError, HTTPException, ValueError, EOFError) as exc:
                if attempt == 2:
                    raise RuntimeError('首秀 Release 读取失败，保留备用站现有版本') from exc
                time.sleep(3 * (attempt + 1))
    try:
        with path.open('rb') as source:
            return read_pool(source)
    except (OSError, ValueError, EOFError) as exc:
        if actions or pages:
            raise ValueError('首秀原始快照缺失、损坏或为空，保留已发布网站') from exc
        return {}  # Local development without a Release fixture.
