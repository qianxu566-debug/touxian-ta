"""Check the full catalog before upload and the generated introduction paths before publish."""

import argparse
import gzip
import hashlib
import json
from pathlib import Path


def read_json(path, version=None):
    raw = path.read_bytes()
    if version is not None and hashlib.sha1(raw).hexdigest()[:10] != version:
        raise ValueError(f'{path.name} differs from boot.subVers')
    return json.loads(gzip.decompress(raw))


def load_source(path):
    # Keep the first entry for each ID, as prepare.py does before quarantine filtering.
    source = {}
    for row in read_json(path)['books']:
        source.setdefault(str(row['id']), (row.get('intro') or '').strip())
    count = sum(bool(text) for text in source.values())
    if not count:
        raise ValueError('source contains no introductions')
    # The public catalog.gz fallback only contains 112 characters plus an ellipsis.
    # Reject that signature even if a few records have since been refreshed.
    previews = sum(len(text) == 113 and text.endswith('…') for text in source.values())
    if previews * 2 > count:
        raise ValueError(f'{previews}/{count} introductions match the public preview cutoff, '
                         'restore the full catalog-latest release before writing or publishing')
    print(f'[intro] source={len(source)} with_text={count} preview_signature={previews}')
    return source


def check_site(data, source):
    boot = read_json(data / 'boot.json.gz')
    versions = boot['subVers']
    core = read_json(data / 'catalog-core.json.gz')
    if core['bookBuckets'] != 100 or boot['bookBuckets'] != 100:
        raise ValueError('browser lookup expects 100 buckets')
    chunks = versions['intros']
    if not chunks or core['introChunks'] != len(chunks) or boot['introChunks'] != len(chunks):
        raise ValueError('invalid introduction chunk count')

    # The core omits quarantined books. Check every published book, including those
    # below the search cutoff, against the original text (never the preview catalog).
    plain = versions['introText']
    if len(plain) != (len(core['books']) + 29) // 30:
        raise ValueError('incomplete WebView introduction manifest')
    for i, version in enumerate(plain):
        raw = (data / 'intro-text' / f'b{i}.json').read_bytes()
        page = {str(b['id']): source[str(b['id'])] for b in core['books'][30*i:30*i+30] if source[str(b['id'])]}
        if hashlib.sha1(raw).hexdigest()[:10] != version or json.loads(raw) != page:
            raise ValueError(f'WebView introduction page {i} differs from source or manifest')
    expected = {}
    for book in core['books']:
        bid = str(book['id'])
        if bid not in source:
            raise ValueError(f'core book {bid} missing from source')
        if source[bid]:
            expected[bid] = source[bid]
            preview = source[bid][:46].rstrip() + ('…' if len(source[bid]) > 46 else '')
            if book.get('introPreview') != preview:
                raise ValueError(f'catalog preview missing or different for {bid}')
    if not expected:
        raise ValueError('published core contains no books with introductions')

    digest = hashlib.sha1()
    for offset in range(0, len(core['books']), 90):
        name = f'b{offset // 90}.json.gz'
        raw = (data / 'intro-pages' / name).read_bytes()
        digest.update(raw)
        ids = [str(book['id']) for book in core['books'][offset:offset + 90]]
        if json.loads(gzip.decompress(raw)) != {bid: expected[bid] for bid in ids if bid in expected}:
            raise ValueError(f'wrong page or truncated introduction in {name}')
    if digest.hexdigest()[:10] != versions['introPages']:
        raise ValueError('intro-pages differ from boot.subVers.introPages')

    hot = read_json(data / 'intros-hot.json.gz', versions['introsHot'])
    for bid in hot.keys() & expected.keys():
        if hot[bid] != expected[bid]:
            raise ValueError(f'hot introduction mismatch for {bid}')
    missing = set(expected)
    for index, version in enumerate(chunks):
        part = read_json(data / f'intros-{index}.json.gz', version)
        for bid, text in part.items():
            if bid not in missing or expected[bid] != text:
                raise ValueError(f'unexpected, duplicate or mismatched introduction {bid} in chunk {index}')
            missing.remove(bid)
    if missing:
        raise ValueError(f'{len(missing)} missing from introduction chunks, including {min(missing)}')

    buckets = [[] for _ in range(100)]
    for bid in expected:
        # Match bookBucketId in assets/detail.js, avoiding 64-bit precision loss.
        buckets[int(bid[-2:])].append(bid)
    digest = hashlib.sha1()
    for index, ids in enumerate(buckets):
        name = f'b{index:02d}.json.gz'
        raw = (data / 'card-intros' / name).read_bytes()
        digest.update(f'{index:02d}:'.encode() + raw)
        cards = json.loads(gzip.decompress(raw))
        books = read_json(data / 'books' / name)['books']
        for bid in ids:
            if cards.get(bid) != expected[bid]:
                raise ValueError(f'card introduction missing or mismatched for {bid} in {name}')
            if books.get(bid, {}).get('intro') != expected[bid]:
                raise ValueError(f'detail introduction missing or mismatched for {bid} in {name}')
    if digest.hexdigest()[:10] != versions['cardIntros']:
        raise ValueError('card-intros differ from boot.subVers.cardIntros')
    print(f'[intro] core={len(core["books"])} verified={len(expected)} '
          f'outside_hot={len(expected.keys() - hot.keys())} chunks={len(chunks)} buckets={len(buckets)}')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source-only', action='store_true', help='validate the catalog before upload')
    parser.add_argument('site', nargs='?', type=Path, help='output directory, normally _site')
    parser.add_argument('catalog', type=Path, help='original catalog.gz from catalog-latest')
    args = parser.parse_args()
    if args.source_only != (args.site is None):
        parser.error('use --source-only catalog.gz or _site catalog.gz')
    source = load_source(args.catalog)
    if args.site:
        check_site(args.site / 'data', source)
