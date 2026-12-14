from datetime import date


def daily_delta(current, previous, today, yesterday, current_source, previous_source, provisional):
    if current is None:
        return None, None, 'no_today'
    if previous is None or not yesterday or (date.fromisoformat(today) - date.fromisoformat(yesterday)).days != 1:
        return None, None, 'no_yesterday'
    if provisional:
        return None, None, 'pending'
    legacy = 'unknown' in (current_source, previous_source)
    if not legacy and current_source != previous_source:
        return None, None, 'mixed'
    delta = current - previous
    state = 'legacy' if legacy else ('up' if delta > 0 else 'down' if delta < 0 else 'flat')
    return delta, round(100 * delta / previous, 2) if previous else None, state
