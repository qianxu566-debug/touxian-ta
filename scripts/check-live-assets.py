"""Probe the same published asset URLs that browsers request."""
import concurrent.futures
import gzip
import hashlib
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from cover_candidates import ALLOWED_COVER_HOSTS

SITE = 'https://touxianta.top'
REPORT = Path('live-assets.json')


def download(url, limit=25 * 1024 * 1024, *, prefix=False):
    request = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
    with urllib.request.urlopen(request, timeout=8) as response:
        raw = response.read(limit if prefix else limit + 1)
    if not prefix and len(raw) > limit:
        raise ValueError('response-size')
    return raw


def asset(path, version=None, *, digests=None):
    query = '?' + urllib.parse.urlencode({'v': version}) if version else ''
    raw = download(f'{SITE}/data/{path}{query}')
    expected = (digests or {}).get(path)
    if expected and hashlib.sha256(raw).hexdigest() != expected:
        raise ValueError(f'version-mismatch: {path}')
    return json.loads(gzip.decompress(raw))


def manifest(nonce):
    return json.loads(download(f'{SITE}/data/publication.json?live-check={nonce}', limit=512 * 1024))


def error_label(error):
    if isinstance(error, urllib.error.HTTPError):
        return f'HTTP {error.code}'
    if isinstance(error, urllib.error.URLError):
        return type(error.reason).__name__
    if isinstance(error, ValueError) and str(error).startswith('version-mismatch: '):
        return str(error)
    return type(error).__name__


def check_image(url):
    host = ''
    try:
        parsed = urllib.parse.urlsplit(url)
        host = parsed.hostname or ''
        if not url:
            return {'status': 'missing'}
        if parsed.scheme != 'https' or not any(
            host == allowed or host.endswith('.' + allowed) for allowed in ALLOWED_COVER_HOSTS
        ):
            return {'status': 'invalid-host'}
        raw = download(url, 16, prefix=True)
        is_image = raw.startswith((b'\xff\xd8\xff', b'\x89PNG\r\n\x1a\n', b'GIF8')) or (
            raw.startswith(b'RIFF') and raw[8:12] == b'WEBP'
        ) or raw[4:12] in (b'ftypavif', b'ftypavis')
        return {'status': 'ok' if is_image else 'invalid-image', 'host': host}
    except (OSError, ValueError) as error:
        return {'status': error_label(error), 'host': host}


def probe_sample(sample, boot, digests, covers, backups):
    offset, book_id = sample
    bucket = f'{int(book_id) % 100:02}'
    resources = {
        'introPage': (f'intro-pages/b{offset // 90}.json.gz', boot['subVers']['introPages']),
        'introById': (f'card-intros/b{bucket}.json.gz', boot['subVers']['cardIntros']),
        'detail': (f'books/b{bucket}.json.gz', boot['dataVer']),
    }
    texts, checks = {}, {}
    for key, (path, version) in resources.items():
        try:
            payload = asset(path, version, digests=digests)
            if key == 'detail':
                if payload.get('v') != boot['dataVer']:
                    raise ValueError(f'version-mismatch: {path}')
                text = payload['books'].get(book_id, {}).get('intro')
            else:
                text = payload.get(book_id)
            texts[key] = text.strip() if isinstance(text, str) else ''
            checks[key] = 'ok' if texts[key] else 'missing-intro'
        except (OSError, ValueError, KeyError) as error:
            checks[key] = error_label(error)
    same_intro = len(texts) == len(resources) and all(texts.values()) and len(set(texts.values())) == 1
    primary = check_image(covers[book_id])
    alternate = check_image(backups.get(book_id, '')) if primary['status'] != 'ok' else None
    return {'id': book_id, 'position': offset + 1, **checks, 'introMatched': same_intro,
            'primaryCover': primary, 'alternateCover': alternate}


def measure(run_id, attempt, nonce):
    before = manifest(nonce + '-before')
    actual = (str(before.get('runId')), str(before.get('runAttempt')))
    if actual != (run_id, attempt):
        return {'status': 'unverified', 'reason': 'publication-not-visible', 'visibleVersion': actual}
    digests = before['sha256']
    boot = asset('boot.json.gz', digests=digests)
    names = ('catalog-core.json.gz', 'catalog-covers.json.gz', 'cover-backups.json.gz')
    versions = [boot['subVers'][key] for key in ('core', 'covers', 'coverBackups')]
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        core, covers, backups = pool.map(lambda item: asset(*item, digests=digests), zip(names, versions))
    if core.get('dataVer') != boot.get('dataVer'):
        return {'status': 'unverified', 'reason': 'core-version-mismatch'}
    books = core['books']
    eligible = [(i, str(book['id'])) for i, book in enumerate(books)
                if str(book['id']).isdigit() and covers.get(str(book['id']))]
    if len(eligible) < 6:
        return {'status': 'failed', 'reason': 'insufficient-cover-sample',
                'catalogBooks': len(books), 'coverEntries': len(eligible)}
    sample = [eligible[j * (len(eligible) - 1) // 5] for j in range(6)]
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        rows = list(pool.map(lambda item: probe_sample(item, boot, digests, covers, backups), sample))
    totals = {
        'tested': len(rows),
        'catalogBooks': len(books),
        'coverEntries': len(eligible),
        'introMatched': sum(row['introMatched'] for row in rows),
        'primaryCover': sum(row['primaryCover']['status'] == 'ok' for row in rows),
        'alternateCover': sum((row['alternateCover'] or {}).get('status') == 'ok' for row in rows),
    }
    if manifest(nonce + '-after') != before:
        return {'status': 'unverified', 'reason': 'publication-changed', 'sample': rows}
    success = (totals['tested'] == totals['introMatched'] ==
               totals['primaryCover'] + totals['alternateCover'])
    return {'status': 'passed' if success else 'failed', **totals, 'sample': rows}


def main():
    run_id = os.environ['GITHUB_RUN_ID']
    attempt = os.environ.get('GITHUB_RUN_ATTEMPT', '1')
    checks = []

    def save(result):
        report = {'runId': run_id, 'runAttempt': attempt,
                  'checkedAt': datetime.now(timezone.utc).isoformat(), **result, 'attempts': checks}
        tmp = REPORT.with_suffix('.tmp')
        tmp.write_text(json.dumps(report) + '\n', encoding='utf-8')
        tmp.replace(REPORT)

    save({'status': 'unverified', 'reason': 'probe-in-progress'})
    for retry in range(2):
        try:
            result = measure(run_id, attempt, f'{run_id}-{attempt}-{time.time_ns()}')
        except (OSError, KeyError, ValueError) as error:
            result = {'status': 'unverified', 'reason': error_label(error)}
        checks.append(result)
        save(result)
        if result['status'] == 'passed':
            break
        if retry == 0:
            time.sleep(8)

    label = {'passed': '通过', 'failed': '发现异常', 'unverified': '未能确认版本'}[result['status']]
    line = '正式站资源抽查 ' + label
    if result.get('tested'):
        line += f"。页面、书号简介和详情一致 {result['introMatched']}/{result['tested']}，封面可获取 " + (
            f"{result['primaryCover'] + result['alternateCover']}/{result['tested']}（含备用 {result['alternateCover']}）")
    if os.getenv('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as output:
            output.write(line + '\n')
    print(line if result['status'] == 'passed' else '::warning::' + line)
    return result['status'] != 'passed'


if __name__ == '__main__':
    raise SystemExit(main())
