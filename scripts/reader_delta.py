from datetime import date, datetime, timedelta


def is_reader_count(value):
    return type(value) is int and 0 <= value < 2 ** 53


# The Dec 15 job predates the atomic count/source write in 117be2b.
FIRST_EXACT_RANK_DAY = '2026-12-16'
EXACT_SOURCES = ('detail', 'verified_rank')


def qualified_sources(snapshot, day):
    """Qualify only dated observations from the main daily collector."""
    if snapshot.get('date') != day:
        return {}
    start = int(datetime.fromisoformat(day + 'T05:23:00+08:00').timestamp())
    end = start + (24 * 60 - 5 * 60 - 23) * 60
    quality = snapshot.get('quality') or {}
    allow_rank = (day >= FIRST_EXACT_RANK_DAY and quality.get('phase') == 'complete'
                  and quality.get('suspect') is False)
    rows = snapshot.get('rows') or {}
    sources = {}
    for bid, source in (snapshot.get('sourceById') or {}).items():
        row = rows.get(bid)
        if not isinstance(row, list) or len(row) < 2 or not is_reader_count(row[1]):
            continue
        if type(row[0]) is not int or not start <= row[0] < end:
            continue
        if source == 'detail':
            sources[bid] = source
        elif allow_rank and source == 'rank':
            sources[bid] = 'verified_rank'
    return sources


def daily_delta(current, previous, today, yesterday, current_source, previous_source, provisional):
    if not is_reader_count(current):
        return None, None, 'no_today'
    if not is_reader_count(previous) or not yesterday or (date.fromisoformat(today) - date.fromisoformat(yesterday)).days != 1:
        return None, None, 'no_yesterday'
    if provisional:
        return None, None, 'pending'
    if current_source not in EXACT_SOURCES or previous_source not in EXACT_SOURCES:
        return None, None, 'unverified_source'
    # Keep the existing client wire value for a qualified pair. Source labels
    # in the original daily observations remain distinct for audit and review.
    delta = current - previous
    return delta, round(100 * delta / previous, 2) if previous else None, 'detail_pair'


def debut_daily_delta(rows, sources, pending_days, today):
    yesterday = (date.fromisoformat(today) - timedelta(days=1)).isoformat()
    current, _ = rows.get(today, (None, None))
    previous, _ = rows.get(yesterday, (None, None))
    return daily_delta(
        current, previous, today, yesterday, sources.get(today), sources.get(yesterday),
        today in pending_days or yesterday in pending_days)


DELTA_REASON_NAMES = ('detail_pair', 'no_today', 'no_yesterday', 'pending',
                      'unverified_source', 'unknown')


def reason_counts(ids, trends, current):
    if not current:
        return {}
    counts = dict.fromkeys(DELTA_REASON_NAMES, 0)
    for book_id in ids:
        row = trends.get(book_id)
        reason = row[9] if row and len(row) > 9 else 'unknown'
        if reason == 'unverified_yesterday':
            reason = 'pending'
        counts[reason if reason in counts else 'unknown'] += 1
    return counts
