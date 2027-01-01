"""Build the static GitHub Pages output (_site) and compile compact trends.json.gz & radar.json.gz.

Inputs:
  - catalog.gz (passed as sys.argv[2] or ./catalog.gz)
  - data/days/YYYY-MM-DD.json.gz (daily detail observations: [ts, readers, words?])
  - data/book-dates.json.gz, data/hot.json
  - history/YYYY-MM-DD.json.gz (official ranks 1..100 & boards across all 40 main categories)
  - index.html, assets/*

Outputs in _site/:
  - index.html, assets/*, catalog.gz
  - data/trends.json.gz  (same-origin compact 1d/7d/30d trends + single-day word diff + 30d sparkline series)
  - data/radar.json.gz   (precompiled index for 「扫榜」, 「首秀」, and全站名片榜单履历)
  - data/card-intros/bNN.json.gz (full intros by book-id bucket)
  - data/intros-hot.json.gz (top hot/ranked/debut full-intro pack)
  - data/book-dates.json.gz, data/hot.json
  - history/index.json, history/YYYY-MM-DD.json.gz (full Top-100 compact snapshots for 「排行榜」)
"""
import gzip
import hashlib
import json
import os
import shutil
import sys
import time
import urllib.parse as urlparse
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

BOARD_NAMES = {3: '巅峰榜', 4: '黑马榜', 5: '热搜榜', 6: '推荐榜'}
CATALOG_BASE_DATE = '2026-11-26'

out = Path(sys.argv[1])
catalog_src = Path(sys.argv[2]) if len(sys.argv) > 2 else Path('catalog.gz')
debut_pool_src = Path(sys.argv[3]) if len(sys.argv) > 3 else Path('debut-pool.json.gz')

out.mkdir(parents=True, exist_ok=True)
(out / 'history').mkdir(exist_ok=True)
(out / 'data').mkdir(exist_ok=True)

cwd = Path.cwd().resolve()
if out.resolve() != cwd:
    shutil.copyfile('index.html', out / 'index.html')
    if Path('manifest.json').exists():
        shutil.copyfile('manifest.json', out / 'manifest.json')
    shutil.copytree('assets', out / 'assets', dirs_exist_ok=True)
    if Path('status/index.html').is_file():
        (out / 'status').mkdir(exist_ok=True)
        shutil.copyfile('status/index.html', out / 'status' / 'index.html')
    if Path('data/status.json').is_file():
        shutil.copyfile('data/status.json', out / 'data' / 'status.json')
    if Path('data/hot.json').exists():
        shutil.copyfile('data/hot.json', out / 'data/hot.json')

from cover_candidates import ALLOWED_COVER_HOSTS, backup_url
from startup_html import write_startup
from debut_snapshot import load_debut_snapshot


def is_allowed_cover_url(u):
    if not isinstance(u, str) or not u.startswith('https://'):
        return False
    host = (urlparse.urlsplit(u).hostname or '').lower()
    return any(host == h or host.endswith('.' + h) for h in ALLOWED_COVER_HOSTS)


def safe_cover_url(u):
    return u if is_allowed_cover_url(u) else ''


def sha10(raw: bytes) -> str:
    return hashlib.sha1(raw).hexdigest()[:10]


def intro_preview(intro, limit=112):
    text = (intro or '').strip()
    return text[:limit].rstrip() + '…' if len(text) > limit else text


# 0. Load catalog_map early so compact history snapshots can omit redundant strings
def best_cover_url(book_obj, now_s, min_ttl_s=0):
    best_u = ''
    best_exp = 0
    if not isinstance(book_obj, dict):
        return best_u, best_exp
    for k in ('longCoverUrl', 'freshCoverUrl', 'coverUrl'):
        u = book_obj.get(k) or ''
        if is_allowed_cover_url(u):
            qs = urlparse.parse_qs(urlparse.urlsplit(u).query)
            try:
                e = int(qs.get('x-expires', [str(int(now_s) + 86400)])[0])
            except (TypeError, ValueError):
                continue
            if e > now_s + min_ttl_s and e > best_exp:
                best_exp = e
                best_u = u
    return best_u, best_exp


def best_cover_across(sources, now_s, min_ttl_s=0):
    best_u = ''
    best_exp = 0
    for src_obj in sources:
        if not isinstance(src_obj, dict):
            continue
        u, exp = best_cover_url(src_obj, now_s, min_ttl_s=min_ttl_s)
        if u and exp > best_exp:
            best_exp = exp
            best_u = u
    return best_u, best_exp


cat = {}
catalog_map = {}
valid_covers = 0
total_books = 0
now_s = time.time()
if catalog_src.exists():
    with gzip.open(catalog_src, 'rt', encoding='utf-8') as fh:
        cat = json.load(fh)
    for b in cat.get('books', []):
        total_books += 1
        bid = str(b['id'])
        catalog_map[bid] = b
        _, best_exp = best_cover_url(b, now_s)
        if best_exp > now_s:
            valid_covers += 1

catalog_ids = set(catalog_map.keys())

raw_debut_pool = load_debut_snapshot(
    debut_pool_src,
    actions=os.environ.get('GITHUB_ACTIONS') == 'true',
    pages=os.environ.get('CF_PAGES') in ('1', 'true'),
)
raw_dp_books = raw_debut_pool.get('books', {})


book_dates = {}
bd_path = Path('data/book-dates.json.gz')
if bd_path.exists():
    try:
        with gzip.open(bd_path, 'rt', encoding='utf-8') as fh:
            book_dates = json.load(fh)
    except Exception:
        book_dates = {}

slim_book_dates = {
    str(bid): {'start': v['start']}
    for bid, v in book_dates.items()
    if isinstance(v, dict) and v.get('start')
}
dates_gz = gzip.compress(
    json.dumps(slim_book_dates, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
    compresslevel=6,
    mtime=0,
)
(out / 'data' / 'book-dates.json.gz').write_bytes(dates_gz)
dates_ver = sha10(dates_gz)


def resolve_score(bid, b_obj=None):
    bd_entry = book_dates.get(bid)
    if isinstance(bd_entry, dict):
        sv = bd_entry.get('score')
        if isinstance(sv, (int, float)) and 0 < sv <= 10:
            sc_cnt = bd_entry.get('sc')
            return round(float(sv), 1), (int(sc_cnt) if isinstance(sc_cnt, int) and sc_cnt > 0 else 0)
    if isinstance(b_obj, dict):
        sv = b_obj.get('score')
        if isinstance(sv, (int, float)) and 0 < sv <= 10:
            sc_cnt = b_obj.get('scoreCount')
            return round(float(sv), 1), (int(sc_cnt) if isinstance(sc_cnt, int) and sc_cnt > 0 else 0)
    return None, 0

# 1. Load ALL valid rank history files (no 90-day cutoff for lifetime badge tenure!)
rank_files = sorted(Path('history').glob('????-??-??.json.gz'))
rank_snaps = {}  # date_str -> parsed json
for f in rank_files:
    try:
        with gzip.open(f, 'rt', encoding='utf-8') as fh:
            s = json.load(fh)
    except Exception:
        continue
    if not any(g.get('ok') for g in s.get('scopes', [])) and not any(
        g.get('rows') for g in s.get('boards', {}).values()
    ):
        continue
    day_str = s.get('date') or f.name[:10]
    s['date'] = day_str
    rank_snaps[day_str] = s

all_rank_dates = sorted(rank_snaps.keys())
# Permanent weekly rank archive: keep 1 snapshot per ISO (year, week) using the latest day in that week.
# Current week naturally serves today's latest snapshot; past weeks freeze permanently without a 90-day cutoff.
week_latest = {}
for d_str in all_rank_dates:
    iso_y, iso_w, _ = date.fromisoformat(d_str).isocalendar()
    week_latest[(iso_y, iso_w)] = d_str
kept_rank_dates = sorted(week_latest.values())
rank_dates_desc = list(reversed(kept_rank_dates))
(out / 'history' / 'index.json').write_text(json.dumps(rank_dates_desc), encoding='utf-8')
latest_rank_preview = None

# Write full Top-100 compact snapshots for last 90 rank dates (deduplicating rows already in catalog.gz)
for day_str in kept_rank_dates:
    s = rank_snaps[day_str]
    compact_scopes = []
    for g in s.get('scopes', []):
        g_copy = {
            'key': g.get('key'),
            'gender': g.get('gender'),
            'cid': g.get('cid'),
            'category': g.get('category'),
            'mold': g.get('mold'),
            'observed': g.get('observed'),
            'ok': g.get('ok'),
        }
        compact_rows = []
        for r in g.get('rows') or []:
            pos = r.get('pos')
            if not isinstance(pos, int) or pos <= 0 or pos > 100:
                continue
            bid = str(r.get('id') or '')
            if bid in catalog_ids and catalog_map[bid].get('title'):
                c_row = {
                    'id': bid,
                    'pos': pos,
                    'readers': r.get('readers'),
                    'words': r.get('words'),
                    'status': r.get('status') or '',
                }
                if isinstance(r.get('lastUpdate'), int) and r['lastUpdate'] > 946684800:
                    c_row['lastUpdate'] = r['lastUpdate']
                compact_rows.append(c_row)
            else:
                sc_val, sc_cnt = resolve_score(bid, r)
                c_row = {
                    'id': bid,
                    'pos': pos,
                    'readers': r.get('readers'),
                    'words': r.get('words'),
                    'status': r.get('status') or '',
                    'title': r.get('title') or '',
                    'author': r.get('author') or '',
                    'intro': r.get('intro') or '',
                    'coverUrl': safe_cover_url(r.get('coverUrl')),
                }
                if isinstance(r.get('lastUpdate'), int) and r['lastUpdate'] > 946684800:
                    c_row['lastUpdate'] = r['lastUpdate']
                if sc_val is not None:
                    c_row['score'] = sc_val
                    if sc_cnt > 0:
                        c_row['scoreCount'] = sc_cnt
                compact_rows.append(c_row)
        g_copy['rows'] = compact_rows
        compact_scopes.append(g_copy)

    compact_boards = {}
    for mk, bdata in (s.get('boards') or {}).items():
        sdk_board = str(mk) == '4'
        b_rows = []
        for r in bdata.get('rows') or []:
            bid = str(r.get('id') or '')
            if bid in catalog_ids and catalog_map[bid].get('title'):
                b_row = {
                    'id': bid,
                    'pos': r.get('pos'),
                }
                if not sdk_board:
                    b_row['readers'] = r.get('readers')
                if r.get('ch'):
                    b_row['ch'] = r['ch']
                b_rows.append(b_row)
            else:
                sc_val, sc_cnt = resolve_score(bid, r)
                b_copy = dict(r)
                if sdk_board:
                    b_copy.pop('readers', None)
                if 'coverUrl' in b_copy:
                    b_copy['coverUrl'] = safe_cover_url(b_copy.get('coverUrl'))
                if sc_val is not None:
                    b_copy['score'] = sc_val
                    if sc_cnt > 0:
                        b_copy['scoreCount'] = sc_cnt
                b_rows.append(b_copy)
        compact_boards[mk] = {'observed': bdata.get('observed'), 'rows': b_rows}

    trimmed = {'date': day_str, 'scopes': compact_scopes, 'boards': compact_boards}
    if day_str == rank_dates_desc[0]:
        latest_rank_preview = {
            'date': day_str,
            'scopes': [{**scope, 'rows': scope['rows'][:3]} for scope in compact_scopes],
            'boards': {key: {**board, 'rows': board['rows'][:30]} for key, board in compact_boards.items()},
        }
    target = out / 'history' / f'{day_str}.json.gz'
    if target.resolve() != (Path('history') / f'{day_str}.json.gz').resolve():
        target.write_bytes(
            gzip.compress(
                json.dumps(trimmed, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
                compresslevel=6,
                mtime=0,
            )
        )

# 2. Load daily detail observations from data/days/YYYY-MM-DD.json.gz (up to last 35 days)
day_files = sorted(Path('data/days').glob('????-??-??.json.gz'))[-35:]
daily_obs = {}  # date_str -> {id: (readers, words_or_None)}
daily_unavail = {}  # date_str -> set(id)
from reader_delta import daily_delta, debut_daily_delta, is_reader_count, reason_counts, qualified_sources


def public_flat_review(review, day):
    """Only release aggregate, internally consistent counts for this snapshot."""
    if not isinstance(review, dict) or review.get('day') != day:
        return None
    fields = ('eligible', 'checked', 'changed', 'failed')
    counts = {key: review.get(key) for key in fields}
    if not all(is_reader_count(n) for n in counts.values()):
        return None
    remaining = counts['eligible'] - counts['checked']
    if counts['changed'] > counts['checked'] or counts['failed'] > remaining:
        return None
    reason = review.get('reason')
    if reason not in ('complete', 'limit', 'time-budget', 'paused', 'unverified'):
        reason = 'unknown'
    return dict(counts, day=day, remaining=remaining, reason=reason)


def review_summary(snapshot, day):
    """Keep verified IDs for local comparisons only, never publish per-book evidence."""
    totals = {}
    checked = set()
    for key in ('flatReview', 'eveningReview', 'fallbackReview'):
        raw = snapshot.get(key)
        summary = public_flat_review(raw, day)
        if not summary:
            continue
        if key == 'eveningReview' or (key == 'fallbackReview' and 'eveningReview' not in totals):
            checked.clear()
        totals[key] = summary
        originals = raw.get('originals')
        if isinstance(originals, dict) and len(originals) == summary['checked']:
            checked.update(originals)
    return totals, checked


def verify_reviewed_counts(checked, trends, today, yesterday):
    for bid in checked:
        row = trends.get(bid)
        current = today.get(bid)
        previous = yesterday.get(bid)
        if not row or not current or not previous or row[0] != current[0]:
            raise ValueError('复查记录与发布的在读人数不一致')
        if row[9] == 'detail_pair' and row[1] != current[0] - previous[0]:
            raise ValueError('复查后的在读变化与两日快照不一致')


def visible_flats(books, trends, checked):
    flat = {book['id'] for book in books if book['id'] in trends
            and trends[book['id']][9] == 'detail_pair' and trends[book['id']][1] == 0}
    return {'flatVisible': len(flat), 'flatVerifiedVisible': len(flat & checked)}


flat_reviews = {}
reader_meta = {}
daily_targets = {}
for f in day_files:
    try:
        with gzip.open(f, 'rt', encoding='utf-8') as fh:
            d = json.load(fh)
    except Exception:
        continue
    day_str = d.get('date') or f.name[:10]
    rows = d.get('rows') or {}
    unavail_ids = {str(x) for x in (d.get('unavailable') or []) if x is not None}
    if not rows:
        continue
    parsed = {}
    for bid, arr in rows.items():
        if not isinstance(arr, list) or len(arr) < 2:
            continue
        rc = arr[1]
        if not is_reader_count(rc):
            continue
        wn = arr[2] if len(arr) >= 3 and isinstance(arr[2], int) and arr[2] > 0 else None
        parsed[str(bid)] = (rc, wn)
    if parsed:
        if day_str == f.name[:10]:
            flat_reviews[day_str] = review_summary(d, day_str)
        sources = qualified_sources(d, f.name[:10])
        reader_meta[day_str] = (sources, set(d.get('provisional') or []))
        daily_obs[day_str] = parsed
        daily_unavail[day_str] = unavail_ids
        daily_targets[day_str] = d.get('targetsCount') or len(d.get('targets') or []) or len(parsed)

all_obs_dates = sorted(daily_obs.keys())
consec_unavail = {}
if all_obs_dates:
    newest_obs_day = all_obs_dates[-1]
    for bid in daily_unavail.get(newest_obs_day, ()):
        if bid in daily_obs.get(newest_obs_day, {}):
            continue
        streak = 0
        for d_str in reversed(all_obs_dates):
            if bid in daily_unavail.get(d_str, ()) and bid not in daily_obs.get(d_str, {}):
                streak += 1
            else:
                break
        if streak > 0:
            consec_unavail[bid] = streak

# Publish verified pairs from the newest observation day, including partial runs.
latest_date = all_obs_dates[-1] if all_obs_dates else None
build_day_cn = datetime.now(timezone(timedelta(hours=8))).date().isoformat()

quarantined_ids = set()
newest_detail_day = all_obs_dates[-1] if all_obs_dates else ''
newest_detail_rows = daily_obs.get(newest_detail_day, {})
for bid in catalog_ids | set(consec_unavail.keys()):
    book = catalog_map.get(bid) or {}
    unavailable_day = book.get('unavailLastDate') or ''
    if consec_unavail.get(bid):
        unavailable_day = max(unavailable_day, newest_detail_day)
    verified_day = book.get('detailVerifiedDay') or ''
    if bid in newest_detail_rows:
        verified_day = max(verified_day, newest_detail_day)
    if verified_day and (verified_day > unavailable_day or
                         (verified_day == unavailable_day and book.get('unavailConfirmed') is not True)):
        eff_u = 0
    else:
        eff_u = max(
            consec_unavail.get(bid, 0),
            int(book.get('unavailDays') or 0),
        )
    if eff_u >= 2:
        quarantined_ids.add(bid)

series_dates = [d for d in all_obs_dates if not latest_date or d <= latest_date][-30:]
date_to_idx = {d: i for i, d in enumerate(series_dates)}


def pct(delta, base):
    if delta is None or not base:
        return None
    return round(100.0 * delta / base, 2)


trends_books = {}
paired1 = 0
paired7 = 0
paired30 = 0
words_paired1 = 0
prev_date_str = None
series_map = {}
word_series_map = {}

if latest_date:
    d_latest = date.fromisoformat(latest_date)
    d1_str = str(d_latest - timedelta(days=1))
    d7_str = str(d_latest - timedelta(days=7))
    d30_str = str(d_latest - timedelta(days=30))
    prev_date_str = d1_str if d1_str in daily_obs else None

    obs_now = daily_obs.get(latest_date, {})
    obs_1 = daily_obs.get(d1_str, {})
    src_now, pending_now = reader_meta[latest_date]
    src_prev, pending_prev = reader_meta.get(d1_str, ({}, set()))
    obs_7 = daily_obs.get(d7_str, {})
    obs_30 = daily_obs.get(d30_str, {})

    rank_words_d1 = {}
    if d1_str in rank_snaps:
        for s in rank_snaps[d1_str].get('scopes', []):
            for r in s.get('rows', []):
                wn = r.get('words')
                if isinstance(wn, int) and wn > 0:
                    rank_words_d1[str(r['id'])] = wn

    for d_str in series_dates:
        idx = date_to_idx[d_str]
        for bid, (rc, _wn) in daily_obs[d_str].items():
            series_map.setdefault(bid, []).append([idx, rc])
            if isinstance(_wn, int) and _wn > 0:
                word_series_map.setdefault(bid, []).append([idx, _wn])

    all_ids = sorted(set(obs_now.keys()) | set(series_map.keys()))
    if catalog_ids:
        valid_id_set = catalog_ids | set(obs_now.keys())
        all_ids = [bid for bid in all_ids if bid in valid_id_set]

    for bid in all_ids:
        cur = obs_now.get(bid)
        cur_r = cur[0] if cur else None
        cur_w = cur[1] if cur else None

        if cur_r is None:
            pts = series_map.get(bid)
            if not pts or bid not in catalog_ids:
                continue
            trends_books[bid] = [pts[-1][1], None, None, None, None, None, None, None, pts, "no_today"]
            continue

        b1 = obs_1.get(bid)
        b7 = obs_7.get(bid)
        b30 = obs_30.get(bid)

        d1, p1, day_state = daily_delta(
            cur_r, b1[0] if b1 else None, latest_date, prev_date_str,
            src_now.get(bid, 'unknown'), src_prev.get(bid, 'unknown'),
            bid in pending_now or bid in pending_prev)
        if day_state == "pending" and bid not in pending_now:
            day_state = "unverified_yesterday"
        d7 = (cur_r - b7[0]) if b7 else None
        p7 = pct(d7, b7[0]) if b7 else None
        d30 = (cur_r - b30[0]) if b30 else None
        p30 = pct(d30, b30[0]) if b30 else None

        dw1 = None
        prev_w = b1[1] if (b1 and b1[1] is not None) else rank_words_d1.get(bid)
        if cur_w is not None and prev_w is not None:
            diff_w = cur_w - prev_w
            if 0 <= diff_w <= 200000:
                dw1 = diff_w
                words_paired1 += 1

        if d1 is not None:
            paired1 += 1
        if d7 is not None:
            paired7 += 1
        if d30 is not None:
            paired30 += 1

        trends_books[bid] = [cur_r, d1, p1, d7, p7, d30, p30, dw1, series_map.get(bid, []), day_state]

trends_payload = {
    'latestDate': latest_date,
    'prevDate': prev_date_str,
    'dates': series_dates,
    'stats': {
        'targets': daily_targets.get(latest_date, total_books) if latest_date else total_books,
        'observed': len(daily_obs.get(latest_date, {})) if latest_date else 0,
        'paired1': paired1,
        'paired7': paired7,
        'paired30': paired30,
        'wordsPaired1': words_paired1,
        'validCovers': valid_covers,
        'totalBooks': total_books,
        'datedBooks': len(slim_book_dates),
    },
    'books': trends_books,
}

trend_signature = sha10(json.dumps(
    trends_books, ensure_ascii=False, separators=(',', ':')
).encode('utf-8'))

# 3. Compile data/radar.json.gz for 「扫榜」, 「首秀」, and lifetime rank badges

top30_base_date = all_rank_dates[0] if all_rank_dates else '9999-99-99'
top100_base_date = '9999-99-99'
for d_str in all_rank_dates:
    has_deep_rank = any(
        (r.get('pos') or 0) > 30
        for s in rank_snaps[d_str].get('scopes', [])
        if s.get('ok')
        for r in s.get('rows', [])
    )
    if has_deep_rank:
        top100_base_date = d_str
        break

win_dates = all_rank_dates[-30:]
win_date_to_idx = {d: i for i, d in enumerate(win_dates)}
latest_rank_date = all_rank_dates[-1] if all_rank_dates else latest_date

cats = []
cat_to_idx = {}


def get_cat_idx(gender_str, name):
    key = (str(gender_str or ''), str(name or ''))
    if key not in cat_to_idx:
        cat_to_idx[key] = len(cats)
        cats.append([key[0], key[1]])
    return cat_to_idx[key]


first_any_30 = {}
first_any_100 = {}
first_mold1_30 = {}
first_mold1_100 = {}
first_hot_30 = {}
first_hot_100 = {}

# Lifetime badge tracking: bid -> {grp -> {date_str: min_pos}}
badge_days = {}
sweep_lanes = {}
rank_meta = {}
rank_readers_by_day = {}
rank_genders = {}

for d_str in all_rank_dates:
    snap = rank_snaps[d_str]
    win_idx = win_date_to_idx.get(d_str)
    bit = (1 << win_idx) if win_idx is not None else 0
    is_latest_rank = (d_str == latest_rank_date)

    for s in snap.get('scopes', []):
        if not s.get('ok'):
            continue
        mold = int(s.get('mold') or 0)
        gender = str(s.get('gender') or '')
        cat_name = str(s.get('category') or '')
        cidx = get_cat_idx(gender, cat_name)
        ch = '男频' if gender == '1' else ('女频' if gender == '0' else '')

        for r in s.get('rows', []):
            bid = str(r.get('id') or '')
            pos = r.get('pos')
            if not bid or not isinstance(pos, int) or pos <= 0 or pos > 100:
                continue

            rc = r.get('readers')
            if isinstance(rc, int) and rc >= 0:
                rank_readers_by_day[(bid, d_str)] = max(rank_readers_by_day.get((bid, d_str), -1), rc)
            if gender in ('0', '1'):
                rank_genders.setdefault(bid, set()).add(gender)

            b_grp = badge_days.setdefault(bid, {}).setdefault(mold, {})
            if d_str not in b_grp or pos < b_grp[d_str]:
                b_grp[d_str] = pos

            if bid not in first_any_100:
                first_any_100[bid] = d_str
            if pos <= 30 and bid not in first_any_30:
                first_any_30[bid] = d_str

            if mold == 1:
                if bid not in first_mold1_100 or (d_str == first_mold1_100[bid][0] and pos < first_mold1_100[bid][1]):
                    if bid not in first_mold1_100 or d_str <= first_mold1_100[bid][0]:
                        first_mold1_100[bid] = (d_str, pos, cat_name)
                if pos <= 30 and (bid not in first_mold1_30 or (d_str == first_mold1_30[bid][0] and pos < first_mold1_30[bid][1])):
                    if bid not in first_mold1_30 or d_str <= first_mold1_30[bid][0]:
                        first_mold1_30[bid] = (d_str, pos, cat_name)
            elif mold == 2:
                lbl = f'{cat_name}阅读榜'
                if bid not in first_hot_100 or (d_str == first_hot_100[bid][0] and pos < first_hot_100[bid][1]):
                    if bid not in first_hot_100 or d_str <= first_hot_100[bid][0]:
                        first_hot_100[bid] = (d_str, pos, lbl)
                if pos <= 30 and (bid not in first_hot_30 or (d_str == first_hot_30[bid][0] and pos < first_hot_30[bid][1])):
                    if bid not in first_hot_30 or d_str <= first_hot_30[bid][0]:
                        first_hot_30[bid] = (d_str, pos, lbl)

            if win_idx is not None:
                lanes_map = sweep_lanes.setdefault(bid, {})
                lk = (mold, cidx)
                st = lanes_map.get(lk)
                if not st:
                    st = [0, 0, 999, 999, 999]
                    lanes_map[lk] = st
                if pos <= 30:
                    st[0] |= bit
                    if pos < st[2]:
                        st[2] = pos
                st[1] |= bit
                if pos < st[3]:
                    st[3] = pos
                if is_latest_rank and pos < st[4]:
                    st[4] = pos

            m = rank_meta.get(bid)
            if not m:
                m = {
                    'id': bid,
                    'title': r.get('title') or '',
                    'author': r.get('author') or '',
                    'intro': r.get('intro') or '',
                    'coverUrl': safe_cover_url(r.get('coverUrl')),
                    'readers': rc if isinstance(rc, int) else None,
                    'words': r.get('words') if isinstance(r.get('words'), int) else None,
                    'lastUpdate': r.get('lastUpdate') if isinstance(r.get('lastUpdate'), int) and r['lastUpdate'] > 946684800 else None,
                    'status': r.get('status') or '',
                    'channel': ch,
                    'primary': [cat_name] if cat_name else [],
                    'tags': [],
                }
                rank_meta[bid] = m
            else:
                if r.get('title'):
                    m['title'] = r['title']
                if r.get('author'):
                    m['author'] = r['author']
                if r.get('intro'):
                    m['intro'] = r['intro']
                if is_allowed_cover_url(r.get('coverUrl')):
                    m['coverUrl'] = r['coverUrl']
                if isinstance(rc, int) and rc >= 0:
                    m['readers'] = rc
                if isinstance(r.get('words'), int) and r['words'] > 0:
                    m['words'] = r['words']
                if isinstance(r.get('lastUpdate'), int) and r['lastUpdate'] > 946684800:
                    m['lastUpdate'] = max(m.get('lastUpdate') or 0, r['lastUpdate'])
                if r.get('status'):
                    m['status'] = r['status']
                if cat_name and cat_name not in m['primary']:
                    m['primary'].append(cat_name)
                if ch and m['channel'] and m['channel'] != ch:
                    m['channel'] = '共用'
                elif ch and not m['channel']:
                    m['channel'] = ch

    for mold_key, bdata in (snap.get('boards') or {}).items():
        mold = int(mold_key)
        bname = BOARD_NAMES.get(mold, f'榜单{mold}')
        cidx = get_cat_idx('', bname)
        for r in bdata.get('rows', []):
            bid = str(r.get('id') or '')
            pos = r.get('pos')
            if not bid or not isinstance(pos, int) or pos <= 0:
                continue
            rc = r.get('readers') if mold != 4 else None
            if isinstance(rc, int) and rc >= 0:
                rank_readers_by_day[(bid, d_str)] = max(rank_readers_by_day.get((bid, d_str), -1), rc)
            r_ch = r.get('ch')
            if r_ch == '男频':
                rank_genders.setdefault(bid, set()).add('1')
            elif r_ch == '女频':
                rank_genders.setdefault(bid, set()).add('0')

            b_grp = badge_days.setdefault(bid, {}).setdefault(mold, {})
            if d_str not in b_grp or pos < b_grp[d_str]:
                b_grp[d_str] = pos

            if bid not in first_any_100:
                first_any_100[bid] = d_str
            if bid not in first_any_30:
                first_any_30[bid] = d_str
            if mold == 4:
                if bid not in first_hot_30 or (d_str == first_hot_30[bid][0] and pos < first_hot_30[bid][1]):
                    if bid not in first_hot_30 or d_str <= first_hot_30[bid][0]:
                        first_hot_30[bid] = (d_str, pos, '黑马榜')
                if bid not in first_hot_100 or (d_str == first_hot_100[bid][0] and pos < first_hot_100[bid][1]):
                    if bid not in first_hot_100 or d_str <= first_hot_100[bid][0]:
                        first_hot_100[bid] = (d_str, pos, '黑马榜')

            if win_idx is not None:
                lanes_map = sweep_lanes.setdefault(bid, {})
                lk = (mold, cidx)
                st = lanes_map.get(lk)
                if not st:
                    st = [0, 0, 999, 999, 999]
                    lanes_map[lk] = st
                if pos <= 30:
                    st[0] |= bit
                    if pos < st[2]:
                        st[2] = pos
                st[1] |= bit
                if pos < st[3]:
                    st[3] = pos
                if is_latest_rank and pos < st[4]:
                    st[4] = pos

            if bid not in rank_meta:
                rank_meta[bid] = {
                    'id': bid,
                    'title': r.get('title') or '',
                    'author': r.get('author') or '',
                    'intro': r.get('intro') or '',
                    'coverUrl': safe_cover_url(r.get('coverUrl')),
                    'readers': rc if isinstance(rc, int) else None,
                    'words': None,
                    'status': '',
                    'channel': '',
                    'primary': list(r.get('primary') or []),
                    'tags': list(r.get('tags') or []),
                }


def span_gain(bid, max_days):
    if not latest_date:
        return None
    obs_now_row = daily_obs.get(latest_date, {}).get(bid)
    if not obs_now_row:
        return None
    cur_r = obs_now_row[0]
    min_d = str(date.fromisoformat(latest_date) - timedelta(days=max_days))
    candidates = [d for d in all_obs_dates if min_d <= d < latest_date and bid in daily_obs[d]]
    if not candidates:
        return None
    base_d = candidates[0]
    return cur_r - daily_obs[base_d][bid][0]


def classify_trend_state(bid):
    pts = [rc for _, rc in series_map.get(bid, [])[-8:]]
    if len(pts) < 2:
        return ''
    net = pts[-1] - pts[0]
    last_step = pts[-1] - pts[-2]
    net_pct = net / max(pts[0], 1)
    step_pct = last_step / max(pts[-2], 1)
    if abs(net_pct) < 0.01 and abs(step_pct) < 0.008:
        return 'flat'
    if net > 0 and last_step >= 0 and all(pts[k] >= pts[k - 1] * 0.993 for k in range(1, len(pts))):
        return 'rising'
    if last_step > 0 and (min(pts[:-1]) < pts[0] * 0.992 or net <= 0):
        return 'rebound'
    if last_step < 0 or net < 0:
        return 'falling'
    return 'rising'


sweep_books = {}
for bid, lanes_map in sweep_lanes.items():
    if bid in quarantined_ids:
        continue
    f30 = first_any_30.get(bid)
    f100 = first_any_100.get(bid)
    new30 = f30 if (f30 and f30 > top30_base_date) else None
    if new30 and f100 == f30:
        new100 = new30
    elif f100 and f100 > top100_base_date:
        new100 = f100
    else:
        new100 = None

    lanes_list = [
        [lk[0], lk[1], st[0], st[1], st[2], st[3], st[4]]
        for lk, st in sorted(lanes_map.items(), key=lambda kv: (kv[1][3], kv[0][0], kv[0][1]))
    ]
    tr = trends_books.get(bid)
    g1 = tr[1] if tr else None
    g7 = span_gain(bid, 7)
    g30 = span_gain(bid, 30)
    t_state = classify_trend_state(bid)
    sweep_books[bid] = [lanes_list, new30, new100, g1, g7, g30, t_state]

# Build compact lifetime rank history badges: radar['badges'][bid]
badges = {}
grp_priority = {2: 0, 1: 1, 4: 2, 3: 3, 5: 4, 6: 5}
for bid, grp_map in badge_days.items():
    items = []
    for grp, dpos in grp_map.items():
        sdates = sorted(dpos.keys())
        total_days = len(sdates)
        first_date = sdates[0]
        first_pos = dpos[first_date]
        last_date = sdates[-1]
        if grp in (1, 2):
            exact_start = 0 if (first_date == top30_base_date or (first_date == top100_base_date and first_pos > 30)) else 1
        else:
            exact_start = 0 if first_date == top30_base_date else 1
        on_today = 1 if (latest_rank_date and last_date == latest_rank_date) else 0
        drop_mmdd = '' if on_today else str(date.fromisoformat(last_date) + timedelta(days=1))[5:]
        best_pos = min(dpos.values())
        top1_days = sum(1 for p in dpos.values() if p == 1)
        top10_days = sum(1 for p in dpos.values() if p <= 10)
        items.append((
            (grp_priority.get(grp, 9), -total_days, best_pos),
            [grp, total_days, first_date[5:], exact_start, best_pos, top1_days, top10_days, on_today, drop_mmdd],
        ))
    items.sort(key=lambda x: x[0])
    badges[bid] = [x[1] for x in items[:3]]


def readers_on_day(bid, d_str):
    row = daily_obs.get(d_str, {}).get(bid)
    if row:
        return row[0]
    return rank_readers_by_day.get((bid, d_str))


# Precompute first_obs_date & verified 10k-crossing dates across daily_obs
first_obs_date = {}
cross10k = {}  # bid -> (cross_date, before_readers)
min_obs_seen = {}  # bid -> min_readers_seen_before
for d_str in all_obs_dates:
    for bid, (rc, _wn) in daily_obs[d_str].items():
        if bid not in first_obs_date:
            first_obs_date[bid] = d_str
        prev_min = min_obs_seen.get(bid)
        if prev_min is None:
            min_obs_seen[bid] = rc
        else:
            if bid not in cross10k and prev_min < 10000 and rc >= 10000:
                cross10k[bid] = (d_str, prev_min)
            if rc < prev_min:
                min_obs_seen[bid] = rc

# Build compact milestones for per-book shards: [date_str, kind, grp, value, is_baseline]
milestones_map = {}
for bid, grp_map in badge_days.items():
    ms_list = milestones_map.setdefault(bid, [])
    for grp, dpos in grp_map.items():
        sdates = sorted(dpos.keys())
        if not sdates:
            continue
        first_date = sdates[0]
        first_pos = dpos[first_date]
        last_date = sdates[-1]
        if grp in (1, 2):
            is_base_enter = 1 if (first_date == top30_base_date or (first_date == top100_base_date and first_pos > 30)) else 0
        else:
            is_base_enter = 1 if first_date == top30_base_date else 0
        ms_list.append([first_date, 'enter', grp, first_pos, is_base_enter])
        best_pos = min(dpos.values())
        best_date = next(d for d in sdates if dpos[d] == best_pos)
        if best_date != first_date and best_pos < first_pos:
            ms_list.append([best_date, 'peak', grp, best_pos, 0])
        if latest_rank_date and last_date < latest_rank_date:
            drop_d = str(date.fromisoformat(last_date) + timedelta(days=1))
            ms_list.append([drop_d, 'drop', grp, len(sdates), 0])

for bid, (c_date, before_r) in cross10k.items():
    milestones_map.setdefault(bid, []).append([c_date, 'cross10k', 0, before_r, 0])

first_all_obs_date = all_obs_dates[0] if all_obs_dates else ''
for bid, obs_d in first_obs_date.items():
    obs_row = daily_obs.get(obs_d, {}).get(bid)
    if not obs_row:
        continue
    obs_is_base = 1 if (first_all_obs_date and obs_d == first_all_obs_date) else 0
    milestones_map.setdefault(bid, []).append([obs_d, 'obs', 0, obs_row[0], obs_is_base])

_ms_kind_prio = {'obs': 1, 'enter': 2, 'cross10k': 3, 'peak': 4, 'drop': 5}
for bid, ms_list in milestones_map.items():
    ms_list.sort(key=lambda m: (m[0], _ms_kind_prio.get(m[1], 0), -m[2]), reverse=True)
    if len(ms_list) > 12:
        milestones_map[bid] = ms_list[:12]

debut_books = {}
candidate_debut_ids = sorted(set(first_mold1_100.keys()) | set(first_hot_100.keys()) | set(cross10k.keys()) | set(catalog_ids))
obs_and_rank_dates = sorted(set(all_obs_dates) | set(all_rank_dates))
ref_today = max(latest_rank_date or '', latest_date or '', CATALOG_BASE_DATE)

for bid in candidate_debut_ids:
    if bid in quarantined_ids:
        continue
    cat_b = catalog_map.get(bid)
    meta_b = rank_meta.get(bid)
    if not cat_b and not meta_b:
        continue

    status = (cat_b or {}).get('status') or (meta_b or {}).get('status') or ''
    if status == '已完结':
        continue
    words = (cat_b or {}).get('words') or (meta_b or {}).get('words')
    if isinstance(words, int) and words > 600000:
        continue
    lpt = (cat_b or {}).get('lastUpdate') or (meta_b or {}).get('lastUpdate')
    if isinstance(lpt, int) and lpt > 946684800 and ref_today:
        ref_end = int(time.mktime(date.fromisoformat(ref_today).timetuple())) + 86400
        if (ref_end - lpt) > 14 * 86400:
            continue

    start_str = (book_dates.get(bid) or {}).get('start')
    if start_str and ref_today:
        try:
            age_d = (date.fromisoformat(ref_today) - date.fromisoformat(start_str)).days
            if age_d > 120:
                continue
        except ValueError:
            pass

    tr = trends_books.get(bid)
    cur_readers = (tr[0] if tr else None) or (cat_b or {}).get('readers') or (meta_b or {}).get('readers')

    sources = []
    dates_matched = []
    primary_label = None
    best_pos = None

    # Signal 1: 新书榜首秀
    m30 = first_mold1_30.get(bid)
    m100 = first_mold1_100.get(bid)
    if m30 and m30[0] > top30_base_date and first_any_30.get(bid, '9999') > top30_base_date:
        sources.append('newrank')
        dates_matched.append(m30[0])
        best_pos = m30[1]
        primary_label = f'{m30[2]}新书榜 · 最高第{best_pos}名'
    elif m100 and m100[0] > top100_base_date and first_any_100.get(bid, '9999') > top100_base_date:
        sources.append('newrank')
        dates_matched.append(m100[0])
        best_pos = m100[1]
        primary_label = f'{m100[2]}新书榜 · 最高第{best_pos}名'

    # Signal 2: 阅读榜 / 黑马榜新晋 (<= 50万字)
    if not isinstance(words, int) or words <= 500000:
        h30 = first_hot_30.get(bid)
        h100 = first_hot_100.get(bid)
        if h30 and h30[0] > top30_base_date and first_any_30.get(bid, '9999') > top30_base_date:
            sources.append('hotrank')
            dates_matched.append(h30[0])
            if not primary_label:
                best_pos = h30[1]
                primary_label = f'{h30[2]} · 最高第{best_pos}名'
        elif h100 and h100[0] > top100_base_date and first_any_100.get(bid, '9999') > top100_base_date:
            sources.append('hotrank')
            dates_matched.append(h100[0])
            if not primary_label:
                best_pos = h100[1]
                primary_label = f'{h100[2]} · 最高第{best_pos}名'

    # Signal 3: 破万新苗 (real observed <10k -> >=10k crossing, or post-baseline >=10k entry)
    if (cur_readers or 0) >= 10000:
        cr = cross10k.get(bid)
        fo = first_obs_date.get(bid)
        if cr:
            sources.append('broke10k')
            dates_matched.append(cr[0])
            if not primary_label:
                primary_label = f'在读突破 1 万（此前 {cr[1]} 人）'
        elif fo and fo > CATALOG_BASE_DATE and (not isinstance(words, int) or words <= 500000):
            sources.append('broke10k')
            dates_matched.append(fo)
            if not primary_label:
                primary_label = '书库新晋破万'

    if not sources:
        continue

    debut_date = min(dates_matched)
    d_debut = date.fromisoformat(debut_date)
    day_num = (date.fromisoformat(ref_today) - d_debut).days + 1 if ref_today else 1
    if day_num > 30:
        continue
    end_cap = str(min(date.fromisoformat(ref_today), d_debut + timedelta(days=13)))

    start_win_end = str(d_debut + timedelta(days=3))
    r_start, d_start = None, None
    for d_s in obs_and_rank_dates:
        if debut_date <= d_s <= start_win_end:
            val = readers_on_day(bid, d_s)
            if val is not None:
                r_start, d_start = val, d_s
                break

    r_end, d_end = None, None
    for d_e in reversed(obs_and_rank_dates):
        if debut_date <= d_e <= end_cap:
            val = readers_on_day(bid, d_e)
            if val is not None:
                r_end, d_end = val, d_e
                break

    if d_start and d_end and d_end > d_start and r_start is not None and r_end is not None:
        period_gain = r_end - r_start
        span_days = max(1, (date.fromisoformat(d_end) - date.fromisoformat(d_start)).days)
        daily_avg = round(period_gain / span_days)
    elif tr and tr[1] is not None:
        period_gain = tr[1]
        daily_avg = tr[1]
    else:
        period_gain = None
        daily_avg = None

    debut_books[bid] = [debut_date, sources, primary_label, day_num, period_gain, daily_avg, best_pos]

extra_books = {}
for bid in sorted((set(sweep_books.keys()) | set(debut_books.keys()) | set(badges.keys())) - catalog_ids - quarantined_ids):
    m = rank_meta.get(bid)
    if m and m.get('title'):
        sc_val, sc_cnt = resolve_score(bid, m)
        if sc_val is not None:
            m = dict(m)
            m['score'] = sc_val
            if sc_cnt > 0:
                m['scoreCount'] = sc_cnt
        extra_books[bid] = m

radar_payload = {
    'rankDates': win_dates,
    'latestRankDate': latest_rank_date,
    'top30BaseDate': top30_base_date,
    'top100BaseDate': top100_base_date,
    'catalogBaseDate': CATALOG_BASE_DATE,
    'cats': cats,
    'sweep': sweep_books,
    'debut': debut_books,
    'badges': badges,
    'extraBooks': extra_books,
}

radar_gz = gzip.compress(
    json.dumps(radar_payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
    compresslevel=6,
    mtime=0,
)
(out / 'data' / 'radar.json.gz').write_bytes(radar_gz)
radar_ver = sha10(radar_gz)

# 4. Write slimmed frontend catalog.gz & instant boot payload (data/boot.json.gz)
m_tag_cnt = {}
f_tag_cnt = {}
for b in cat.get('books', []):
    ch0 = b.get('channel') or ''
    if ch0 == '男频':
        for t in (b.get('tags') or []):
            m_tag_cnt[t] = m_tag_cnt.get(t, 0) + 1
    elif ch0 == '女频':
        for t in (b.get('tags') or []):
            f_tag_cnt[t] = f_tag_cnt.get(t, 0) + 1

fem_strong_tags = {
    t for t, c in f_tag_cnt.items()
    if c >= 15 and c / (c + m_tag_cnt.get(t, 0)) >= 0.85
}
male_strong_tags = {
    t for t, c in m_tag_cnt.items()
    if c >= 15 and c / (c + f_tag_cnt.get(t, 0)) >= 0.85
}


def resolve_effective_channel(b, bid):
    ch0 = b.get('channel') or ''
    if ch0 in ('男频', '女频'):
        return ch0
    gset = set(rank_genders.get(bid, ()))
    for ol in (b.get('officialListings') or []):
        if isinstance(ol, dict):
            g = str(ol.get('gender', ''))
            if g in ('0', '1'):
                gset.add(g)
    if gset == {'0'}:
        return '女频'
    if gset == {'1'}:
        return '男频'
    if gset == {'0', '1'}:
        return '共用'
    ts = set(b.get('tags') or [])
    fh = bool(ts & fem_strong_tags)
    mh = bool(ts & male_strong_tags)
    if fh and not mh:
        return '女频'
    if mh and not fh:
        return '男频'
    return ch0 or '共用'


slim_books = []
seen_slim = set()
slim_valid_covers = 0
slim_expiring_6h_covers = 0
slim_expired_covers = 0
for b in cat.get('books', []):
    bid = str(b.get('id') or '')
    if not bid or bid in seen_slim or bid in quarantined_ids:
        continue
    seen_slim.add(bid)
    cover_u, cover_exp = best_cover_across((b, raw_dp_books.get(bid), rank_meta.get(bid)), now_s)
    if cover_u and cover_exp > now_s:
        slim_valid_covers += 1
        if cover_exp <= now_s + 6 * 3600:
            slim_expiring_6h_covers += 1
    else:
        slim_expired_covers += 1
    eff_ch = resolve_effective_channel(b, bid)
    item = {
        'id': bid,
        'title': b.get('title') or '',
        'author': b.get('author') or '',
        'intro': (b.get('intro') or '').strip(),
        'status': b.get('status') or '',
        'words': b.get('words'),
        'readers': b.get('readers'),
        'tags': b.get('tags') or [],
        'primary': b.get('primary') or [],
        'channel': eff_ch,
        'coverUrl': cover_u,
    }
    if b.get('readersText'):
        item['readersText'] = b['readersText']
    if b.get('officialTags'):
        item['officialTags'] = b['officialTags']
    if b.get('lastUpdate'):
        item['lastUpdate'] = b['lastUpdate']
    if b.get('events'):
        item['events'] = b['events']
    if eff_ch == '共用' and (b.get('channelEvidence') or {}).get('kind') == 'official-detail':
        item['sharedOfficial'] = 1
    sc_val, sc_cnt = resolve_score(bid, b)
    if sc_val is not None:
        item['score'] = sc_val
        if sc_cnt > 0:
            item['scoreCount'] = sc_cnt
    slim_books.append(item)

valid_covers = slim_valid_covers
cover_health = {
    'total': len(slim_books),
    'valid': slim_valid_covers,
    'expiring6h': slim_expiring_6h_covers,
    'expired': slim_expired_covers,
}
print(
    f"[prepare] cover_health total={cover_health['total']} valid={cover_health['valid']} "
    f"expiring_6h={cover_health['expiring6h']} expired={cover_health['expired']}",
    file=sys.stderr,
)
slim_cat_bytes = 0
if out.resolve() != cwd and catalog_src.exists():
    fallback_books = []
    for b in slim_books:
        fb = {k: v for k, v in b.items() if k != 'events'}
        if fb.get('intro'):
            fb['intro'] = intro_preview(fb['intro'])
        fallback_books.append(fb)
    slim_payload = {
        'updated': cat.get('updated'),
        'coverage': cat.get('coverage'),
        'refresh': cat.get('refresh'),
        'books': fallback_books,
    }
    slim_gz = gzip.compress(
        json.dumps(slim_payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
        compresslevel=6,
        mtime=0,
    )
    (out / 'catalog.gz').write_bytes(slim_gz)
    slim_cat_bytes = len(slim_gz)
    assert slim_cat_bytes < 25 * 1024 * 1024, f'_site/catalog.gz exceeds 25 MiB: {slim_cat_bytes}'
elif (out / 'catalog.gz').exists():
    slim_cat_bytes = (out / 'catalog.gz').stat().st_size

hot_ids = []
hot_observed = ''
hot_path = Path('data/hot.json')
if hot_path.exists():
    try:
        hot_doc = json.loads(hot_path.read_text(encoding='utf-8'))
        hot_ids = hot_doc.get('ids') or []
        hot_observed = hot_doc.get('observed') or ''
    except Exception:
        hot_ids = []
hot_idx = {str(bid): idx for idx, bid in enumerate(hot_ids)}
hot_ver = sha10(json.dumps(hot_ids, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))

latest_rank_observed = ''
if latest_rank_date and latest_rank_date in rank_snaps:
    lr_snap = rank_snaps[latest_rank_date]
    obs_candidates = [g.get('observed') for g in lr_snap.get('scopes', []) if isinstance(g.get('observed'), str)]
    obs_candidates.extend(
        b.get('observed') for b in (lr_snap.get('boards') or {}).values() if isinstance(b.get('observed'), str)
    )
    if obs_candidates:
        latest_rank_observed = max(obs_candidates)

boot_updated = max(
    [x for x in (cat.get('updated'), hot_observed, latest_rank_observed) if isinstance(x, str) and x],
    default='',
)


def eff_readers(book_item):
    tr = trends_books.get(book_item['id'])
    if tr and isinstance(tr[0], (int, float)):
        return tr[0]
    return book_item.get('readers')


INTRO_CHUNKS = 4
BOOK_BUCKETS = 100
ver_sig = f"reader-delta-2|{boot_updated}|{latest_date or ''}|{latest_rank_date or ''}|{latest_rank_observed}|{hot_observed}|{len(slim_books)}|{valid_covers}|{len(trends_books)}|{len(sweep_books)}|{len(debut_books)}"
# A same-day correction can leave every catalog count and timestamp unchanged.
ver_sig += '|' + trend_signature
data_ver = f"{(latest_date or latest_rank_date or '0')}_{hashlib.sha1(ver_sig.encode('utf-8')).hexdigest()[:8]}"

ordered_slim = sorted(
    slim_books,
    key=lambda b: (hot_idx.get(b['id'], 10**9), -(eff_readers(b) or 0), b['id']),
)
core_books = [{k: v for k, v in b.items() if k not in ('intro', 'coverUrl')} for b in ordered_slim]
# Ship the same reader count used for sorting and the search cutoff. Otherwise
# loading trends later moves books between pages during reading.
# All card lists must have their first two lines even when the media CDN stalls.
# A preview is not a complete introduction and must never enter the full-text index.
for core_book, source_book in zip(core_books, ordered_slim):
    if source_book.get('intro'):
        core_book['introPreview'] = intro_preview(source_book['intro'], 46)
    readers_now = eff_readers(core_book)
    if readers_now != core_book.get('readers'):
        core_book['readers'] = readers_now
        core_book.pop('readersText', None)
core_sig_bytes = json.dumps(
    {'coverage': cat.get('coverage'), 'books': sorted(core_books, key=lambda b: b['id'])},
    ensure_ascii=False,
    separators=(',', ':'),
).encode('utf-8')
core_ver = sha10(core_sig_bytes)

cover_index = {
    b['id']: b['coverUrl']
    for b in sorted(slim_books, key=lambda b: b['id'])
    if b.get('coverUrl')
}
covers_gz = gzip.compress(
    json.dumps(cover_index, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
    compresslevel=6,
    mtime=0,
)
(out / 'data' / 'catalog-covers.json.gz').write_bytes(covers_gz)
covers_ver = sha10(covers_gz)
cover_backups = {}
for bid, primary_url in cover_index.items():
    alternative = backup_url((catalog_map.get(bid), raw_dp_books.get(bid), rank_meta.get(bid)), primary_url, now_s)
    if alternative:
        cover_backups[bid] = alternative
assert cover_backups.keys() <= catalog_ids
backup_gz = gzip.compress(json.dumps(cover_backups, separators=(',', ':')).encode(), compresslevel=6, mtime=0)
(out / 'data' / 'cover-backups.json.gz').write_bytes(backup_gz)
cover_health.update(missing=len(slim_books)-len(cover_index), withBackup=len(cover_backups),
                    noBackup=len(cover_index)-len(cover_backups))

core_payload = {
    'dataVer': data_ver,
    'coreVersion': core_ver,
    'introChunks': INTRO_CHUNKS,
    'bookBuckets': BOOK_BUCKETS,
    'separateCovers': True,
    'updated': boot_updated,
    'coverage': cat.get('coverage'),
    'refresh': cat.get('refresh'),
    'books': core_books,
}
core_gz = gzip.compress(
    json.dumps(core_payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
    compresslevel=6,
    mtime=0,
)
(out / 'data' / 'catalog-core.json.gz').write_bytes(core_gz)

# Nearby cards can share one small response. Keep the ID buckets below for
# older clients, non-catalog books and cached cores with a different order.
page_dir = out / 'data' / 'intro-pages'
page_dir.mkdir(exist_ok=True)
page_hasher = hashlib.sha1()
for offset in range(0, len(ordered_slim), 90):
    page_intros = {b['id']: b['intro'] for b in ordered_slim[offset:offset + 90] if b.get('intro')}
    page_gz = gzip.compress(json.dumps(page_intros, ensure_ascii=False, separators=(',', ':')).encode(),
                            compresslevel=6, mtime=0)
    (page_dir / f'b{offset // 90}.json.gz').write_bytes(page_gz)
    page_hasher.update(page_gz)

# WebView can stall after 200 headers on both binary gzip endpoints. Provide
# independent, browser-decoded JSON pages small enough for a single screen jump.
text_dir = out / 'data' / 'intro-text'
text_dir.mkdir(exist_ok=True)
text_versions = []
for offset in range(0, len(ordered_slim), 30):
    texts = {b['id']: b['intro'] for b in ordered_slim[offset:offset + 30] if b.get('intro')}
    raw = json.dumps(texts, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    (text_dir / f'b{offset // 30}.json').write_bytes(raw)
    text_versions.append(sha10(raw))

intro_pairs = [
    (b['id'], b['intro'])
    for b in sorted(slim_books, key=lambda b: (-(eff_readers(b) or 0), b['id']))
    if b.get('intro')
]
chunk_size = max(1, (len(intro_pairs) + INTRO_CHUNKS - 1) // INTRO_CHUNKS)
intro_bytes = []
intro_vers = []
for chunk_i in range(INTRO_CHUNKS):
    part = dict(intro_pairs[chunk_i * chunk_size : (chunk_i + 1) * chunk_size])
    part_gz = gzip.compress(
        json.dumps(part, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
        compresslevel=6,
        mtime=0,
    )
    (out / 'data' / f'intros-{chunk_i}.json.gz').write_bytes(part_gz)
    intro_bytes.append(len(part_gz))
    intro_vers.append(sha10(part_gz))


def book_bucket_id(bid: str) -> str:
    s = str(bid or '').strip()
    if s.isdigit():
        return f'{int(s) % BOOK_BUCKETS:02d}'
    return f'{int(hashlib.sha1(s.encode("utf-8")).hexdigest()[:8], 16) % BOOK_BUCKETS:02d}'


def build_shard_book(item):
    bid = str(item['id'])
    entry = {
        'id': bid,
        'title': item.get('title') or '',
        'author': item.get('author') or '',
        'intro': (item.get('intro') or '').strip(),
        'status': item.get('status') or '',
        'words': item.get('words'),
        'readers': eff_readers(item),
        'tags': item.get('tags') or [],
        'primary': item.get('primary') or [],
        'channel': item.get('channel') or '',
        'coverUrl': item.get('coverUrl') or '',
    }
    for opt_k in ('readersText', 'officialTags', 'lastUpdate', 'sharedOfficial', 'score', 'scoreCount'):
        val = item.get(opt_k)
        if val is not None and val != '' and val != {}:
            entry[opt_k] = val
    st = (book_dates.get(bid) or {}).get('start')
    if st:
        entry['start'] = st
    tr = trends_books.get(bid)
    if tr:
        entry['t'] = tr
    ws = word_series_map.get(bid)
    if ws:
        entry['w'] = ws
    bg = badges.get(bid)
    if bg:
        entry['badges'] = bg
    ms = milestones_map.get(bid)
    if ms:
        entry['ms'] = ms
    return entry


books_dir = out / 'data' / 'books'
if books_dir.exists():
    shutil.rmtree(books_dir)
books_dir.mkdir(parents=True, exist_ok=True)

bucket_maps = {f'{i:02d}': {} for i in range(BOOK_BUCKETS)}
core_preview_ids = set()
sharded_ids = set()
for b in ordered_slim:
    bid = str(b['id'])
    sharded_ids.add(bid)
    core_preview_ids.add(bid)
    bucket_maps[book_bucket_id(bid)][bid] = build_shard_book(b)

for bid, m in extra_books.items():
    bid_s = str(bid)
    if bid_s in sharded_ids:
        continue
    sharded_ids.add(bid_s)
    core_preview_ids.add(bid_s)
    ex_item = dict(m)
    ex_item['id'] = bid_s
    ex_cov, _ = best_cover_across((m, raw_dp_books.get(bid_s)), now_s)
    if ex_cov:
        ex_item['coverUrl'] = ex_cov
    bucket_maps[book_bucket_id(bid_s)][bid_s] = build_shard_book(ex_item)

# 4b. Compile Independent Debut Pool (debut-pool.json.gz + debut-pre.json.gz)
dp_candidates = [ref_today] if ref_today else []
if isinstance(raw_debut_pool.get('lastRunDay'), str) and len(raw_debut_pool['lastRunDay']) == 10:
    dp_candidates.append(raw_debut_pool['lastRunDay'])
for _entry in raw_dp_books.values():
    if isinstance(_entry, dict) and _entry.get('state') == 'debut':
        dd = _entry.get('debutDate')
        if isinstance(dd, str) and len(dd) == 10:
            dp_candidates.append(dd)
debut_latest_date = max(dp_candidates) if dp_candidates else CATALOG_BASE_DATE
debut_ref_d = date.fromisoformat(debut_latest_date)

DP_TRIGGER_NAMES = ['w100k', 'w80k_r1k', 'newrank', 'hotrank', 'broke10k']
DP_TRIGGER_IDX = {k: i for i, k in enumerate(DP_TRIGGER_NAMES)}


def percentile_val(sorted_vals, pct):
    n = len(sorted_vals)
    if n == 0:
        return None
    if n == 1:
        return sorted_vals[0]
    pos = (n - 1) * pct
    lo = int(pos)
    hi = min(n - 1, lo + 1)
    frac = pos - lo
    return round(sorted_vals[lo] * (1 - frac) + sorted_vals[hi] * frac)


def compute_debut_metrics(bid, debut_date, obs_map, rad_row, fallback_tr):
    d_debut = date.fromisoformat(debut_date)
    day_num = (debut_ref_d - d_debut).days + 1
    end_cap = str(min(debut_ref_d, d_debut + timedelta(days=13)))
    start_win_end = str(d_debut + timedelta(days=3))
    sorted_days = sorted(d for d in obs_map.keys() if d <= debut_latest_date)

    r_start, d_start = None, None
    for d_s in sorted_days:
        if debut_date <= d_s <= start_win_end:
            val = obs_map[d_s][0]
            if val is not None:
                r_start, d_start = val, d_s
                break
    r_end, d_end = None, None
    for d_e in reversed(sorted_days):
        if debut_date <= d_e <= end_cap:
            val = obs_map[d_e][0]
            if val is not None:
                r_end, d_end = val, d_e
                break

    if d_start and d_end and d_end > d_start and r_start is not None and r_end is not None:
        period_gain = r_end - r_start
        span_days = max(1, (date.fromisoformat(d_end) - date.fromisoformat(d_start)).days)
        daily_avg = round(period_gain / span_days)
    elif rad_row and rad_row[4] is not None:
        period_gain = rad_row[4]
        daily_avg = rad_row[5]
    elif fallback_tr and fallback_tr[1] is not None:
        period_gain = fallback_tr[1]
        daily_avg = fallback_tr[1]
    else:
        period_gain = None
        daily_avg = None

    d7, dw1 = None, None
    if sorted_days:
        last_d = sorted_days[-1]
        last_rc, last_wn = obs_map[last_d]
        if len(sorted_days) >= 2:
            prev_d = sorted_days[-2]
            _, prev_wn = obs_map[prev_d]
            if (date.fromisoformat(last_d) - date.fromisoformat(prev_d)).days <= 3:
                if last_wn is not None and prev_wn is not None:
                    dw1 = max(0, last_wn - prev_wn)
        min_7d = str(date.fromisoformat(last_d) - timedelta(days=7))
        cands7 = [d for d in sorted_days if min_7d <= d < last_d and obs_map[d][0] is not None]
        if cands7 and last_rc is not None:
            d7 = last_rc - obs_map[cands7[0]][0]

    return day_num, period_gain, daily_avg, d7, dw1, sorted_days


unified_debut_ids = (
    {bid for bid, e in raw_dp_books.items() if isinstance(e, dict) and e.get('state') == 'debut'}
    | set(debut_books)
)
debut_items = []
debut_date_set = set()
debut_cat_set = set()
debut_tag_set = set()
debut_shard_extra = {}
benchmark_samples = {'男频': {d: [] for d in range(1, 15)}, '女频': {d: [] for d in range(1, 15)}}
debut_today_male = 0
debut_today_female = 0
debut_today_count = 0

# Index the rank history once so each debut only reads its own snapshots.
debut_rank_readers = {}
for (rank_bid, rank_day), readers in rank_readers_by_day.items():
    if rank_bid in unified_debut_ids:
        debut_rank_readers.setdefault(rank_bid, {})[rank_day] = readers

for bid in sorted(unified_debut_ids):
    if bid in quarantined_ids:
        continue
    dp_e = raw_dp_books.get(bid)
    if dp_e and dp_e.get('state') == 'baseline':
        continue
    cat_b = catalog_map.get(bid)
    meta_b = rank_meta.get(bid)
    rad_r = debut_books.get(bid)
    if not dp_e and not rad_r:
        continue

    status = (dp_e or {}).get('status') or (cat_b or {}).get('status') or (meta_b or {}).get('status') or ''
    if status == '已完结':
        continue
    words = (dp_e or {}).get('words')
    if not isinstance(words, int) or words <= 0:
        words = (cat_b or {}).get('words') or (meta_b or {}).get('words')
    if isinstance(words, int) and words > 600000:
        continue

    cand_dates = []
    if dp_e and isinstance(dp_e.get('debutDate'), str) and len(dp_e['debutDate']) == 10:
        cand_dates.append(dp_e['debutDate'])
    if rad_r and isinstance(rad_r[0], str) and len(rad_r[0]) == 10:
        cand_dates.append(rad_r[0])
    if not cand_dates:
        continue
    debut_date = min(cand_dates)
    day_num_chk = (debut_ref_d - date.fromisoformat(debut_date)).days + 1
    if day_num_chk < 1 or day_num_chk > 30:
        continue

    title = (dp_e or {}).get('title') or (cat_b or {}).get('title') or (meta_b or {}).get('title') or ''
    if not title:
        continue
    author = (dp_e or {}).get('author') or (cat_b or {}).get('author') or (meta_b or {}).get('author') or ''
    ch = (dp_e or {}).get('ch') or ''
    if ch not in ('男频', '女频'):
        if cat_b:
            ch = resolve_effective_channel(cat_b, bid)
        elif meta_b:
            ch = meta_b.get('channel') or ''
    primary_list = []
    if dp_e and dp_e.get('cat'):
        primary_list = [dp_e['cat']]
    elif cat_b and cat_b.get('primary'):
        primary_list = list(cat_b['primary'])
    elif meta_b and meta_b.get('primary'):
        primary_list = list(meta_b['primary'])
    cat_name = primary_list[0] if primary_list else ''

    merged_tags = []
    seen_t = set()
    for t_src in ((dp_e or {}).get('tags') or [], (cat_b or {}).get('tags') or [], (meta_b or {}).get('tags') or []):
        for t in t_src:
            ts = str(t or '').strip()
            if ts and ts != '全部分类' and ts != cat_name and ts not in seen_t:
                seen_t.add(ts)
                merged_tags.append(ts)
                if len(merged_tags) >= 12:
                    break

    start_str = (dp_e or {}).get('start') or (book_dates.get(bid) or {}).get('start') or ''
    lpt = (dp_e or {}).get('lpt') or (cat_b or {}).get('lastUpdate') or (meta_b or {}).get('lastUpdate')
    sc_val, sc_cnt = resolve_score(bid, cat_b or meta_b)

    # Guarantee >1h durable Web CDN cover URL (filters out 0.2h library URLs & fanqiesdkpic.com)
    cover_u, _ = best_cover_across((cat_b, dp_e, meta_b), now_s, min_ttl_s=3600)

    full_intro = ((cat_b or {}).get('intro') or (dp_e or {}).get('intro') or (meta_b or {}).get('intro') or '').strip()
    intro_prev = intro_preview(full_intro)

    obs_map = {}
    obs_sources = {}
    pending_days = set()
    for d_s in all_obs_dates:
        if bid in daily_obs[d_s]:
            obs_map[d_s] = daily_obs[d_s][bid]
            main_sources, main_pending = reader_meta[d_s]
            obs_sources[d_s] = main_sources.get(bid)
            if bid in main_pending:
                pending_days.add(d_s)
    for r_d, r_rc in debut_rank_readers.get(bid, {}).items():
        if r_d not in obs_map:
            obs_map[r_d] = (r_rc, None)
    hist_sources = (dp_e or {}).get('histSource')
    if not isinstance(hist_sources, dict):
        hist_sources = {}
    if dp_e and isinstance(dp_e.get('hist'), dict):
        for h_d, h_arr in dp_e['hist'].items():
            if isinstance(h_arr, list) and h_arr and is_reader_count(h_arr[0]):
                h_wn = h_arr[1] if len(h_arr) >= 2 and isinstance(h_arr[1], int) and h_arr[1] > 0 else None
                obs_map[h_d] = (h_arr[0], h_wn)
                obs_sources[h_d] = hist_sources.get(h_d)

    tr = trends_books.get(bid)
    day_num, period_gain, daily_avg, d7, dw1, sorted_obs_days = compute_debut_metrics(
        bid, debut_date, obs_map, rad_r, tr
    )
    d1, p1, day_state = debut_daily_delta(obs_map, obs_sources, pending_days, debut_latest_date)
    if tr:
        if d7 is None and tr[3] is not None:
            d7 = tr[3]
        if dw1 is None and tr[7] is not None:
            dw1 = tr[7]

    cur_readers = None
    if sorted_obs_days:
        cur_readers = obs_map[sorted_obs_days[-1]][0]
    if cur_readers is None:
        cur_readers = (tr[0] if tr else None) or (dp_e or {}).get('readers') or (cat_b or {}).get('readers') or (meta_b or {}).get('readers')

    trigs = []
    seen_tr = set()
    for t_list in ((dp_e or {}).get('triggers') or [], (rad_r[1] if rad_r else [])):
        for tk in t_list:
            if tk in DP_TRIGGER_IDX and tk not in seen_tr:
                seen_tr.add(tk)
                trigs.append(tk)
    trig_mask = 0
    for tk in trigs:
        trig_mask |= 1 << DP_TRIGGER_IDX[tk]

    best_pos = (dp_e or {}).get('bestNewPos')
    if rad_r and rad_r[6] is not None:
        best_pos = min(best_pos, rad_r[6]) if best_pos is not None else rad_r[6]
    if rad_r and rad_r[2] and ('newrank' in seen_tr or 'hotrank' in seen_tr):
        label = rad_r[2]
    elif dp_e and dp_e.get('bestNewCat') and best_pos is not None:
        label = f"{dp_e['bestNewCat']}新书榜 · 最高第{best_pos}名"
    elif 'w80k_r1k' in seen_tr and 'w100k' not in seen_tr:
        label = '8 万字起量破千'
    elif 'w100k' in seen_tr:
        label = '连载突破 10 万字'
    elif rad_r and rad_r[2]:
        label = rad_r[2]
    else:
        label = '首秀达标'

    if debut_date == debut_latest_date:
        debut_today_count += 1
        if ch == '男频':
            debut_today_male += 1
        elif ch == '女频':
            debut_today_female += 1

    # Record 14-day benchmark samples by cohort day
    if ch in benchmark_samples:
        d_deb_obj = date.fromisoformat(debut_date)
        for d_s in sorted_obs_days:
            n_day = (date.fromisoformat(d_s) - d_deb_obj).days + 1
            if 1 <= n_day <= 14 and obs_map[d_s][0] is not None:
                benchmark_samples[ch][n_day].append(obs_map[d_s][0])

    # Keep up to 30 days of observations for series
    recent_obs_days = sorted_obs_days[-30:]
    for d_s in recent_obs_days:
        debut_date_set.add(d_s)
    if cat_name:
        debut_cat_set.add(cat_name)
    for tn in merged_tags:
        debut_tag_set.add(tn)

    debut_items.append({
        'id': bid,
        'title': title,
        'author': author,
        'ch': ch,
        'cat': cat_name,
        'tags': merged_tags,
        'words': words,
        'readers': cur_readers,
        'status': status or '连载中',
        'lpt': lpt if isinstance(lpt, int) and lpt > 946684800 else None,
        'start': start_str,
        'coverUrl': cover_u,
        'introPreview': intro_prev,
        'fullIntro': full_intro,
        'debutDate': debut_date,
        'dayNum': day_num,
        'trigMask': trig_mask,
        'label': label,
        'periodGain': period_gain,
        'dailyAvg': daily_avg,
        'bestPos': best_pos,
        'score': sc_val,
        'scoreCount': sc_cnt if sc_cnt > 0 else None,
        'd1': d1,
        'dayState': day_state,
        'd7': d7,
        'dw1': dw1,
        'obsDays': recent_obs_days,
        'obsMap': obs_map,
    })

    if bid not in catalog_ids:
        debut_shard_extra[bid] = {
            'id': bid,
            'title': title,
            'author': author,
            'intro': full_intro,
            'status': status or '连载中',
            'words': words,
            'readers': cur_readers,
            'tags': merged_tags,
            'primary': primary_list,
            'channel': ch or '共用',
            'coverUrl': cover_u,
            'lastUpdate': lpt if isinstance(lpt, int) and lpt > 946684800 else None,
            'start': start_str,
            'score': sc_val,
            'scoreCount': sc_cnt if sc_cnt > 0 else None,
            'obsDays': recent_obs_days,
            'obsMap': obs_map,
            'd1': d1,
            'p1': p1,
            'dayState': day_state,
            'trendDate': debut_latest_date,
            'd7': d7,
            'dw1': dw1,
        }

dp_dates = sorted(debut_date_set)
dp_date_idx = {d: i for i, d in enumerate(dp_dates)}
dp_cats = sorted(debut_cat_set)
dp_cat_idx = {c: i for i, c in enumerate(dp_cats)}
dp_tags = sorted(debut_tag_set)
dp_tag_idx = {t: i for i, t in enumerate(dp_tags)}


def encode_ch(ch_val):
    return 1 if ch_val == '男频' else (0 if ch_val == '女频' else (2 if ch_val == '共用' else -1))


def encode_dp_rows(items_list):
    rows_out = []
    for idx, it in enumerate(sorted(items_list, key=lambda x: (-(x['readers'] or 0), x['id']))):
        s_pts = [[dp_date_idx[d], it['obsMap'][d][0]] for d in it['obsDays'] if it['obsMap'][d][0] is not None]
        rows_out.append([
            it['id'],
            it['title'],
            it['author'],
            encode_ch(it['ch']),
            dp_cat_idx.get(it['cat'], -1),
            [dp_tag_idx[t] for t in it['tags'] if t in dp_tag_idx],
            it['words'],
            it['readers'],
            1 if it['status'] != '已完结' else 0,
            it['lpt'],
            it['start'] or None,
            it['coverUrl'] or '',
            it['introPreview'] if idx < 300 else intro_preview(it['fullIntro'], 46),
            it['debutDate'],
            it['dayNum'],
            it['trigMask'],
            it['label'],
            it['periodGain'],
            it['dailyAvg'],
            it['bestPos'],
            it['score'],
            it['scoreCount'],
            it['d1'],
            it['d7'],
            it['dw1'],
            s_pts,
            [],
            it['dayState'],
        ])
    return rows_out


def build_cat_stats(items_list, ref_date=debut_latest_date):
    win7_cut = str(date.fromisoformat(ref_date) - timedelta(days=6))
    out_stats = {'latest': {'男频': [], '女频': []}, 'win7': {'男频': [], '女频': []}}
    for ch_name in ('男频', '女频'):
        for scope_k, fn in (('latest', lambda x: x['debutDate'] == ref_date), ('win7', lambda x: x['debutDate'] >= win7_cut)):
            grp = {}
            for it in items_list:
                if it['ch'] == ch_name and it['cat'] and fn(it):
                    grp.setdefault(it['cat'], []).append(it['readers'])
            rows_s = []
            for cname in sorted(grp.keys()):
                vals = sorted(v for v in grp[cname] if isinstance(v, int))
                med = percentile_val(vals, 0.5) if vals else None
                rows_s.append([cname, len(grp[cname]), med])
            rows_s.sort(key=lambda r: (-r[1], r[0]))
            out_stats[scope_k][ch_name] = rows_s
    return out_stats


dp_benchmarks = {}
for ch_name in ('男频', '女频'):
    b_rows = []
    for n_day in range(1, 15):
        vals = sorted(benchmark_samples[ch_name][n_day])
        if vals:
            b_rows.append([
                n_day,
                len(vals),
                percentile_val(vals, 0.25),
                percentile_val(vals, 0.50),
                percentile_val(vals, 0.75),
                percentile_val(vals, 0.90),
            ])
        else:
            b_rows.append([n_day, 0, None, None, None, None])
    dp_benchmarks[ch_name] = b_rows

# The business day advances before its evening collection is published.
cohort_dates = {item['debutDate'] for item in debut_items}
main_days = []
for day, health in raw_debut_pool.get('healthV1', {}).items():
    if day not in cohort_dates or day > debut_latest_date:
        continue
    primary = health.get('slots', {}).get(f'{day}/debut/19:23', {})
    status = [health.get(phase, {}).get('status') for phase in ('debutA', 'debutB', 'debutD')]
    if all(phase == 'complete' for phase in status) or (
        primary.get('status') in ('complete', 'partial') and primary.get('finishedAt')
        and any(phase == 'complete' for phase in status[:2])
    ):
        main_days.append(day)
main_date = max(main_days, default=max(
    (day for day in cohort_dates if day < build_day_cn), default=debut_latest_date))
main_cohort = [item for item in debut_items if item['debutDate'] == main_date]
main_debut = {
    'day': main_date,
    'counts': {
        'today': len(main_cohort),
        'todayMale': sum(item['ch'] == '男频' for item in main_cohort),
        'todayFemale': sum(item['ch'] == '女频' for item in main_cohort),
    },
    'catStats': build_cat_stats(main_cohort, main_date)['latest'],
}

debut_pool_payload = {
    'latestDate': debut_latest_date,
    'main': main_debut,
    'dates': dp_dates,
    'cats': dp_cats,
    'tags': dp_tags,
    'triggers': DP_TRIGGER_NAMES,
    'counts': {
        'total': len(debut_items),
        'today': debut_today_count,
        'todayMale': debut_today_male,
        'todayFemale': debut_today_female,
    },
    'catStats': build_cat_stats(debut_items),
    'benchmarks': dp_benchmarks,
    'books': encode_dp_rows(debut_items),
}
debut_pool_gz = gzip.compress(
    json.dumps(debut_pool_payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
    compresslevel=6,
    mtime=0,
)
assert len(debut_pool_gz) < 15 * 1024 * 1024, f'debut-pool.json.gz exceeds 15 MiB: {len(debut_pool_gz)}'
(out / 'data' / 'debut-pool.json.gz').write_bytes(debut_pool_gz)
debut_pool_ver = sha10(debut_pool_gz)

# Keep both day views usable even when the 30-day download stalls.
today_rows = [row for row in debut_pool_payload['books'] if row[13] == debut_latest_date]
assert len(today_rows) == debut_today_count
main_rows = [row for row in debut_pool_payload['books'] if row[13] == main_date] if main_date != debut_latest_date else []
# Avoid hundreds of independent ID lookups for the two most-read cohorts.
day_intros = {it['id']: it['fullIntro'] for it in debut_items
              if it['debutDate'] in (debut_latest_date, main_date) and it['fullIntro']}
today_payload = {**debut_pool_payload, 'books': today_rows, 'mainBooks': main_rows, 'intros': day_intros}
today_gz = gzip.compress(
    json.dumps(today_payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
    compresslevel=6, mtime=0,
)
(out / 'data' / 'debut-today.json.gz').write_bytes(today_gz)

# Encode pre-debut (50k..99.9k) books into separate lazy payload debut-pre.json.gz
debut_item_ids = {it['id'] for it in debut_items}
pre_items = []
pre_cat_set = set()
pre_tag_set = set()
for bid in sorted(raw_dp_books.keys()):
    if bid in debut_item_ids or bid in quarantined_ids:
        continue
    dp_e = raw_dp_books[bid]
    if not isinstance(dp_e, dict) or dp_e.get('state') != 'pre':
        continue
    last_seen = dp_e.get('lastSeen') or dp_e.get('firstSeen') or ''
    if not last_seen or len(last_seen) != 10 or (debut_ref_d - date.fromisoformat(last_seen)).days > 14:
        continue
    status = dp_e.get('status') or '连载中'
    if status == '已完结':
        continue
    words = dp_e.get('words')
    if not isinstance(words, int) or words < 50000 or words >= 100000:
        continue
    title = dp_e.get('title') or ''
    if not title:
        continue
    ch = dp_e.get('ch') or ''
    cat_name = dp_e.get('cat') or ''
    tags_list = [str(t).strip() for t in (dp_e.get('tags') or []) if t and t != cat_name][:12]
    if cat_name:
        pre_cat_set.add(cat_name)
    for tn in tags_list:
        pre_tag_set.add(tn)
    cover_u, _ = best_cover_across((dp_e, catalog_map.get(bid), rank_meta.get(bid)), now_s, min_ttl_s=3600)
    full_intro = (dp_e.get('intro') or (catalog_map.get(bid) or {}).get('intro')
                  or (rank_meta.get(bid) or {}).get('intro') or '').strip()
    intro_prev = intro_preview(full_intro)
    pre_items.append({
        'id': bid,
        'title': title,
        'author': dp_e.get('author') or '',
        'ch': ch,
        'cat': cat_name,
        'tags': tags_list,
        'words': words,
        'readers': dp_e.get('readers'),
        'status': status,
        'lpt': dp_e.get('lpt'),
        'start': dp_e.get('start') or (book_dates.get(bid) or {}).get('start') or '',
        'coverUrl': cover_u,
        'introPreview': intro_prev,
        'fullIntro': full_intro,
        'firstSeen': dp_e.get('firstSeen') or last_seen,
        'lastSeen': last_seen,
    })
    if bid not in sharded_ids and bid not in debut_shard_extra:
        debut_shard_extra[bid] = {
            'id': bid,
            'title': title,
            'author': dp_e.get('author') or '',
            'intro': full_intro,
            'status': status,
            'words': words,
            'readers': dp_e.get('readers'),
            'tags': tags_list,
            'primary': [cat_name] if cat_name else [],
            'channel': ch or '共用',
            'coverUrl': cover_u,
            'lastUpdate': dp_e.get('lpt'),
            'start': dp_e.get('start') or (book_dates.get(bid) or {}).get('start') or '',
        }

pre_cats = sorted(pre_cat_set)
pre_cat_idx = {c: i for i, c in enumerate(pre_cats)}
pre_tags = sorted(pre_tag_set)
pre_tag_idx = {t: i for i, t in enumerate(pre_tags)}
pre_rows = []
for idx, it in enumerate(sorted(pre_items, key=lambda x: (-(x['readers'] or 0), -(x['words'] or 0), x['id']))):
    pre_rows.append([
        it['id'],
        it['title'],
        it['author'],
        encode_ch(it['ch']),
        pre_cat_idx.get(it['cat'], -1),
        [pre_tag_idx[t] for t in it['tags'] if t in pre_tag_idx],
        it['words'],
        it['readers'],
        1,
        it['lpt'],
        it['start'] or None,
        it['coverUrl'] or '',
        it['introPreview'] if idx < 200 else intro_preview(it['fullIntro'], 46),
        it['firstSeen'],
        it['lastSeen'],
    ])

debut_pre_payload = {
    'latestDate': debut_latest_date,
    'cats': pre_cats,
    'tags': pre_tags,
    'count': len(pre_rows),
    'books': pre_rows,
}
debut_pre_gz = gzip.compress(
    json.dumps(debut_pre_payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
    compresslevel=6,
    mtime=0,
)
(out / 'data' / 'debut-pre.json.gz').write_bytes(debut_pre_gz)
debut_pre_ver = sha10(debut_pre_gz)

# Build card-intros BEFORE overlaying debut_shard_extra so subVers.cardIntros stays 100% invariant
card_intros_dir = out / 'data' / 'card-intros'
card_intros_dir.mkdir(exist_ok=True)
card_intro_hasher = hashlib.sha1()
for bkey in sorted(bucket_maps.keys()):
    bmap = bucket_maps[bkey]
    full_intros = {
        bid: book['intro']
        for bid, book in sorted(bmap.items())
        if book.get('intro')
    }
    card_intro_gz = gzip.compress(
        json.dumps(full_intros, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
        compresslevel=6,
        mtime=0,
    )
    (card_intros_dir / f'b{bkey}.json.gz').write_bytes(card_intro_gz)
    card_intro_hasher.update(f'{bkey}:'.encode('utf-8') + card_intro_gz)
card_intro_ver = card_intro_hasher.hexdigest()[:10]

# Build dedicated debut-intros buckets for full-intro lazy preload on deeper debut pages
debut_intro_buckets = {f'{i:02d}': {} for i in range(BOOK_BUCKETS)}
for it in debut_items:
    d_txt = it.get('fullIntro') or it.get('introPreview')
    if d_txt:
        debut_intro_buckets[book_bucket_id(it['id'])][it['id']] = d_txt
for it in pre_items:
    d_txt = it.get('fullIntro') or it.get('introPreview')
    if d_txt:
        debut_intro_buckets[book_bucket_id(it['id'])].setdefault(it['id'], d_txt)

debut_intros_dir = out / 'data' / 'debut-intros'
debut_intros_dir.mkdir(exist_ok=True)
debut_intro_hasher = hashlib.sha1()
for bkey in sorted(debut_intro_buckets.keys()):
    d_intros = {bid: txt for bid, txt in sorted(debut_intro_buckets[bkey].items())}
    d_intro_gz = gzip.compress(
        json.dumps(d_intros, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
        compresslevel=6,
        mtime=0,
    )
    (debut_intros_dir / f'b{bkey}.json.gz').write_bytes(d_intro_gz)
    debut_intro_hasher.update(f'{bkey}:'.encode('utf-8') + d_intro_gz)
debut_intros_ver = debut_intro_hasher.hexdigest()[:10]

# Add non-main-catalog debut & pre books into books/b00..b99.json.gz for full-intro expansion & detail pages
d_idxs = {d: idx for idx, d in enumerate(series_dates)}
for bid_s, dex in sorted(debut_shard_extra.items()):
    if bid_s in catalog_ids:
        continue
    sharded_ids.add(bid_s)
    s_entry = build_shard_book(dex)
    if dex.get('start'):
        s_entry['start'] = dex['start']
    if dex.get('obsDays'):
        obs_days = dex['obsDays']
        if all(d in d_idxs for d in obs_days):
            o_pts = [[d_idxs[d], dex['obsMap'][d][0]] for d in obs_days if dex['obsMap'][d][0] is not None]
            w_pts = [[d_idxs[d], dex['obsMap'][d][1]] for d in obs_days if dex['obsMap'][d][1] is not None]
        else:
            local_idxs = {d: idx for idx, d in enumerate(obs_days)}
            o_pts = [[local_idxs[d], dex['obsMap'][d][0]] for d in obs_days if dex['obsMap'][d][0] is not None]
            w_pts = [[local_idxs[d], dex['obsMap'][d][1]] for d in obs_days if dex['obsMap'][d][1] is not None]
            s_entry['td'] = obs_days
        if o_pts:
            s_entry['t'] = [
                dex.get('readers'), dex.get('d1'), dex.get('p1'), dex.get('d7'), None,
                None, None, dex.get('dw1'), o_pts, dex.get('dayState'),
            ]
            s_entry['tDate'] = dex.get('trendDate')
        if w_pts:
            s_entry['w'] = w_pts
    b_bucket = bucket_maps[book_bucket_id(bid_s)]
    if bid_s in b_bucket and b_bucket[bid_s].get('badges') and not s_entry.get('badges'):
        s_entry['badges'] = b_bucket[bid_s]['badges']
    if bid_s in b_bucket and b_bucket[bid_s].get('ms') and not s_entry.get('ms'):
        s_entry['ms'] = b_bucket[bid_s]['ms']
    b_bucket[bid_s] = s_entry

bucket_bytes_total = 0
bucket_max_bytes = 0
shard_ref_date = latest_date or latest_rank_date
for bkey in sorted(bucket_maps.keys()):
    bmap = bucket_maps[bkey]
    b_payload = {
        'v': data_ver,
        'd': shard_ref_date,
        'dates': series_dates,
        'books': bmap,
    }
    b_gz = gzip.compress(
        json.dumps(b_payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
        compresslevel=6,
        mtime=0,
    )
    (books_dir / f'b{bkey}.json.gz').write_bytes(b_gz)
    bucket_bytes_total += len(b_gz)
    if len(b_gz) > bucket_max_bytes:
        bucket_max_bytes = len(b_gz)


ge8k_books = [
    b for b in slim_books
    if isinstance(eff_readers(b), (int, float)) and eff_readers(b) >= 8000
]
ge8k_books.sort(
    key=lambda b: (hot_idx.get(b['id'], 10**9), -(eff_readers(b) or 0), b['id'])
)

boot_books = []
for b in ge8k_books[:240]:
    item = dict(b)
    bid = item['id']
    st = (book_dates.get(bid) or {}).get('start')
    if st:
        item['start'] = st
    tr = trends_books.get(bid)
    if tr:
        item['_tRaw'] = tr
    bg = badges.get(bid)
    if bg:
        item['_badges'] = bg
    boot_books.append(item)

def build_discovery_preview():
    by_id = {b['id']: b for b in slim_books}
    by_id.update(extra_books)

    def preview_order(bid, gain):
        book = by_id[bid]
        return (-(gain if gain is not None else float('-inf')), -(eff_readers(book) or 0), bid)

    sweep_preview, debut_preview = {}, {}
    if win_dates and latest_rank_date:
        cutoff = str(date.fromisoformat(latest_rank_date) - timedelta(days=6))
        mask = sum(1 << i for i, day in enumerate(win_dates) if day >= cutoff)
        sweep_ids = [bid for bid, row in sweep_books.items()
                     if bid in by_id and any(lane[3] & mask for lane in row[0])]
        sweep_ids.sort(key=lambda bid: preview_order(bid, sweep_books[bid][4]
                                                    if sweep_books[bid][4] is not None else sweep_books[bid][3]))
        debut_ids = [bid for bid, row in debut_books.items() if bid in by_id and row[0] >= cutoff]
        debut_ids.sort(key=lambda bid: preview_order(bid, debut_books[bid][4]))
        sweep_preview = {bid: sweep_books[bid] for bid in sweep_ids[:90]}
        debut_preview = {bid: debut_books[bid] for bid in debut_ids[:90]}

    rank_rows = []
    if latest_rank_preview:
        rank_rows = [row for group in [*latest_rank_preview['scopes'], *latest_rank_preview['boards'].values()]
                     for row in group['rows']]
    preview_ids = sorted(set(sweep_preview) | set(debut_preview) | {row['id'] for row in rank_rows})
    preview_books = {}
    preview_fields = ('title', 'author', 'status', 'words', 'readers', 'readersText', 'tags', 'primary',
                      'channel', 'coverUrl', 'lastUpdate', 'score', 'scoreCount', 'officialTags', 'sharedOfficial')
    for bid in preview_ids:
        book = by_id.get(bid) or rank_meta.get(bid) or {}
        if book.get('title'):
            preview_books[bid] = {field: book[field] for field in preview_fields if book.get(field) is not None}
            if book.get('intro'):
                preview_books[bid]['introPreview'] = intro_preview(book['intro'])
    return {
        'radar': {**radar_payload, 'sweep': sweep_preview, 'debut': debut_preview, 'badges': {}, 'extraBooks': {}},
        'rank': latest_rank_preview,
        'books': preview_books,
    }

category_channels = {}
main_names = set()
for r in cat.get('coverage') or []:
    cname = r.get('category')
    if not cname:
        continue
    category_channels.setdefault(cname, set()).add(r.get('channel'))
    if r.get('kind') == '主分类':
        main_names.add(cname)


def matches_channel(b, ch):
    if not ch:
        return True
    bch = b.get('channel') or ''
    if ch == '女频':
        return bch == '女频'
    return bch == ch or bch == '共用'


def primary_for(b):
    if b.get('primary'):
        return b['primary']
    return [t for t in (b.get('tags') or []) if t in main_names]


def tags_for(b, ch=''):
    names = set()
    for t in list(b.get('tags') or []) + list(primary_for(b)):
        routes = category_channels.get(t)
        if t != '全部分类' and (not ch or not routes or ch in routes):
            names.add(t)
    for c, lst in (b.get('officialTags') or {}).items():
        if not ch or not c or c == ch:
            for t in lst:
                names.add(t)
    return names


cat_counts = {}
tag_counts = {}
for ch_key, ch_val in (('all', ''), ('男频', '男频'), ('女频', '女频')):
    cm = {}
    tm = {}
    for b in ge8k_books:
        if not matches_channel(b, ch_val):
            continue
        for cname in primary_for(b):
            cm[cname] = cm.get(cname, 0) + 1
        for tname in tags_for(b, ch_val):
            tm[tname] = tm.get(tname, 0) + 1
    cat_counts[ch_key] = [[k, v] for k, v in sorted(cm.items(), key=lambda kv: (-kv[1], kv[0]))]
    tag_counts[ch_key] = [[k, v] for k, v in sorted(tm.items(), key=lambda kv: (-kv[1], kv[0]))[:150]]

ge10k_count = sum(1 for b in ge8k_books if (eff_readers(b) or 0) >= 10000)
intro_total_count = sum(1 for b in ge8k_books if b.get('intro'))
scored_count = sum(1 for b in ge8k_books if isinstance(b.get('score'), (int, float)) and b['score'] > 0)
updated_count = sum(1 for b in ge8k_books if isinstance(b.get('lastUpdate'), int) and b['lastUpdate'] > 946684800)
trends_payload['stats']['validCovers'] = slim_valid_covers
trends_payload['stats']['scoredBooks'] = scored_count
trends_payload['stats']['updatedBooks'] = updated_count
trends_gz = gzip.compress(
    json.dumps(trends_payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
    compresslevel=6,
    mtime=0,
)
(out / 'data' / 'trends.json.gz').write_bytes(trends_gz)
trends_ver = sha10(trends_gz)

discovery_preview = build_discovery_preview()
full_intro_by_id = {}
for bmap in bucket_maps.values():
    for bid, item in bmap.items():
        txt = (item.get('intro') or '').strip()
        if txt:
            full_intro_by_id[bid] = txt

INTROS_HOT_CAP = 3500
hot_intro_ids = []
hot_intro_seen = set()


def add_hot_intro(bid):
    bid_s = str(bid or '').strip()
    if not bid_s or bid_s in hot_intro_seen or bid_s not in full_intro_by_id:
        return False
    if len(hot_intro_ids) >= INTROS_HOT_CAP:
        return False
    hot_intro_seen.add(bid_s)
    hot_intro_ids.append(bid_s)
    return True


for b in boot_books:
    add_hot_intro(b['id'])
for bid in sorted(discovery_preview.get('books', {}).keys()):
    add_hot_intro(bid)

if win_dates and latest_rank_date in win_dates:
    today_bit = 1 << win_dates.index(latest_rank_date)
    on_rank_ids = [
        bid
        for bid, row in sweep_books.items()
        if any(lane[3] & today_bit for lane in row[0])
    ]
    on_rank_ids.sort(
        key=lambda bid: (-(eff_readers(catalog_map.get(bid) or extra_books.get(bid) or {}) or 0), bid)
    )
    for bid in on_rank_ids[:1500]:
        if not add_hot_intro(bid) and len(hot_intro_ids) >= INTROS_HOT_CAP:
            break

recent_debut_items = sorted(
    debut_items,
    key=lambda x: (
        -(int(x['debutDate'].replace('-', '')) if x.get('debutDate') else 0),
        -(x.get('readers') or 0),
        x['id'],
    ),
)
for it in recent_debut_items[:800]:
    if not add_hot_intro(it['id']) and len(hot_intro_ids) >= INTROS_HOT_CAP:
        break

for b in ordered_slim:
    if len(hot_intro_ids) >= INTROS_HOT_CAP:
        break
    add_hot_intro(b['id'])

intros_hot_payload = {bid: full_intro_by_id[bid] for bid in sorted(hot_intro_ids)}
intros_hot_gz = gzip.compress(
    json.dumps(intros_hot_payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
    compresslevel=6,
    mtime=0,
)
(out / 'data' / 'intros-hot.json.gz').write_bytes(intros_hot_gz)
intros_hot_ver = sha10(intros_hot_gz)

sub_vers = {
    'core': core_ver,
    'covers': covers_ver,
    'coverBackups': sha10(backup_gz),
    'trends': trends_ver,
    'radar': radar_ver,
    'dates': dates_ver,
    'hot': hot_ver,
    'intros': intro_vers,
    'introsHot': intros_hot_ver,
    'cardIntros': card_intro_ver,
    'introPages': page_hasher.hexdigest()[:10],
    'introText': text_versions,
    'debutPool': debut_pool_ver,
    'debutToday': sha10(today_gz),
    'debutPre': debut_pre_ver,
    'debutIntros': debut_intros_ver,
}

debut_scan = raw_debut_pool.get('healthV1', {}).get(build_day_cn, {})
def debut_scan_status(keys):
    phases = [debut_scan.get(key, {}).get('status') for key in keys]
    if all(phase == 'complete' for phase in phases):
        return 'complete'
    return 'partial' if any(phase in ('partial', 'complete', 'failed') for phase in phases) else 'pending'


recent_scan = debut_scan_status(('debutC',))
if recent_scan == 'pending' and debut_scan_status(('earlyC',)) != 'pending':
    recent_scan = 'partial'
debut_publication = {
    'publishedAt': datetime.now(timezone.utc).isoformat(),
    'scan': {
        'day': build_day_cn,
        'primary': debut_scan_status(('debutA', 'debutB', 'debutD')),
        'recent': recent_scan,
    },
    'latestDate': debut_latest_date,
    'todayCount': debut_today_count,
    'mainDate': main_date,
    'mainCount': len(main_cohort),
    'versions': {key: sub_vers[key] for key in ('debutPool', 'debutToday', 'debutPre', 'debutIntros')},
}

boot_payload = {
    'dataVer': data_ver,
    'coreBookCount': len(core_books),
    'debutPublication': debut_publication,
    'subVers': sub_vers,
    'introChunks': INTRO_CHUNKS,
    'bookBuckets': BOOK_BUCKETS,
    'updated': boot_updated,
    'coverage': cat.get('coverage'),
    'latestDate': latest_date,
    'prevDate': prev_date_str,
    'dates': series_dates,
    'latestRankDate': latest_rank_date,
    'stats': {
        'totalBooks': len(ge8k_books),
        'ge10k': ge10k_count,
        'introTotal': intro_total_count,
        'validCovers': valid_covers,
        'observed': trends_payload['stats']['observed'],
        'paired1': paired1,
        'readerDeltaVisible': sum(
            1 for book in ge8k_books
            if book['id'] in trends_books and trends_books[book['id']][9] == 'detail_pair'
        ) if latest_date == build_day_cn else 0,
        'paired7': paired7,
        'paired30': paired30,
        'wordsPaired1': words_paired1,
        'rankDays': len(win_dates),
        'sweepCount': len(sweep_books),
        'debutCount': len(debut_books),
        'debutPoolCount': len(debut_items),
        'debutPreCount': len(pre_rows),
        'debutTodayCount': debut_today_count,
        'debutScan': debut_publication['scan'],
        'debutTodayMale': debut_today_male,
        'debutTodayFemale': debut_today_female,
        'debutLatestDate': debut_latest_date,
        'datedBooks': len(slim_book_dates),
        'scoredBooks': scored_count,
        'updatedBooks': updated_count,
    },
    'catCounts': cat_counts,
    'tagCounts': tag_counts,
    'books': boot_books,
    'discovery': discovery_preview,
}

(out / 'data' / 'boot.json.gz').write_bytes(
    gzip.compress(
        json.dumps(boot_payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
        compresslevel=6,
        mtime=0,
    )
)

if out.resolve() != cwd:
    write_startup(out, boot_payload)
    reader_status = {
        'day': latest_date,
        'publishedBuild': debut_publication['publishedAt'],
        'debutPublication': debut_publication,
        'revision': boot_payload['dataVer'],
        'trendVersion': boot_payload['subVers']['trends'],
        'books': len(ge8k_books),
        'observed': boot_payload['stats']['observed'],
        'comparable': boot_payload['stats']['readerDeltaVisible'],
    }
    if latest_date == build_day_cn:
        summaries, checked_ids = flat_reviews.get(latest_date, ({}, set()))
        if checked_ids:
            verify_reviewed_counts(checked_ids, trends_books, obs_now, obs_1)
        reader_status.update(summaries)
        reader_status.update(visible_flats(ge8k_books, trends_books, checked_ids))
    reasons = reason_counts((book['id'] for book in ge8k_books), trends_books,
                            latest_date == build_day_cn)
    if reasons:
        assert sum(reasons.values()) == reader_status['books']
        assert reasons['detail_pair'] == reader_status['comparable']
        reader_status['reasons'] = reasons
    (out / 'data' / 'reader-status.json').write_text(json.dumps(reader_status), encoding='utf-8')

if os.environ.get('GITHUB_ACTIONS') == 'true':
    data_dir = out / 'data'
    assets = ['catalog-core.json.gz', 'catalog-covers.json.gz', 'trends.json.gz',
              'cover-backups.json.gz', 'boot.json.gz', 'debut-today.json.gz', 'debut-pool.json.gz']
    assets.extend(file.relative_to(data_dir).as_posix() for file in sorted((data_dir / 'intro-text').glob('b*.json')))
    for directory in ('intro-pages', 'card-intros', 'books'):
        assets.extend(file.relative_to(data_dir).as_posix()
                      for file in sorted((data_dir / directory).glob('b*.json.gz')))
    publication = {
        'runId': os.environ['GITHUB_RUN_ID'],
        'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'],
        'sha256': {name: hashlib.sha256((data_dir / name).read_bytes()).hexdigest()
                   for name in assets},
    }
    (data_dir / 'publication.json').write_text(json.dumps(publication) + '\n', encoding='utf-8')

print(
    json.dumps(
        {
            'latestDate': latest_date,
            'latestRankDate': latest_rank_date,
            'debutLatestDate': debut_latest_date,
            'seriesDays': len(series_dates),
            'rankDays': len(all_rank_dates),
            'rankArchiveWeeks': len(kept_rank_dates),
            'trendsBooks': len(trends_books),
            'sweepBooks': len(sweep_books),
            'debutBooks': len(debut_books),
            'debutPoolBooks': len(debut_items),
            'debutPreBooks': len(pre_rows),
            'badgesBooks': len(badges),
            'extraBooks': len(extra_books),
            'quarantinedCount': len(quarantined_ids),
            'stats': trends_payload['stats'],
            'coverHealth': cover_health,
            'dataVer': data_ver,
            'subVers': sub_vers,
            'trendsBytes': (out / 'data' / 'trends.json.gz').stat().st_size,
            'radarBytes': (out / 'data' / 'radar.json.gz').stat().st_size,
            'debutPoolBytes': len(debut_pool_gz),
            'debutPreBytes': len(debut_pre_gz),
            'bootBytes': (out / 'data' / 'boot.json.gz').stat().st_size,
            'coreBytes': len(core_gz),
            'introBytes': intro_bytes,
            'introsHotBytes': len(intros_hot_gz),
            'introsHotCount': len(hot_intro_ids),
            'bookBucketBytesTotal': bucket_bytes_total,
            'bookBucketMaxBytes': bucket_max_bytes,
            'slimCatalogBytes': slim_cat_bytes,
        },
        ensure_ascii=False,
    )
)

# Publish diagnostic evidence separately from the public site.
if os.environ.get('GITHUB_STEP_SUMMARY') and Path('scripts/collection-report.mjs').exists():
    import subprocess
    try:
        subprocess.run(['node', 'scripts/collection-report.mjs', f'--site-dir={out}'], check=True, timeout=60)
    except (OSError, subprocess.SubprocessError) as exc:
        print(f'::warning::Collection summary failed ({type(exc).__name__})')
