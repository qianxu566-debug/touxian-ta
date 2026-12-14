"""Select an unmodified second signed URL from records for the same ID."""
from urllib.parse import urlsplit, parse_qs

ALLOWED_COVER_HOSTS = ('byteimg.com', 'fqnovelpic.com', 'bytecdn.cn', 'toutiaoimg.com')


def backup_url(sources, primary, now_s):
    host = urlsplit(primary).hostname
    candidates = []
    for source in sources:
        if not isinstance(source, dict):
            continue
        for key in ('coverUrl', 'freshCoverUrl', 'longCoverUrl'):
            u = source.get(key)
            if not isinstance(u, str) or not u.startswith('https://') or u == primary:
                continue
            try:
                parts = urlsplit(u)
                h = parts.hostname or ''
                exp = int(parse_qs(parts.query, keep_blank_values=True).get('x-expires', [now_s + 86400])[0])
            except ValueError:
                continue
            if exp > now_s and any(h == d or h.endswith('.' + d) for d in ALLOWED_COVER_HOSTS):
                candidates.append((h != host, exp, u))
    return max(candidates)[2] if candidates else ''

