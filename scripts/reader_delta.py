from datetime import date, timedelta


def is_reader_count(value):
    return type(value) is int and 0 <= value < 2 ** 53


def daily_delta(current, previous, today, yesterday, current_source, previous_source, provisional):
    if not is_reader_count(current):
        return None, None, 'no_today'
    if not is_reader_count(previous) or not yesterday or (date.fromisoformat(today) - date.fromisoformat(yesterday)).days != 1:
        return None, None, 'no_yesterday'
    if provisional:
        return None, None, 'pending'
    if current_source != 'detail' or previous_source != 'detail':
        return None, None, 'unverified_source'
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
