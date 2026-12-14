from datetime import date


def daily_delta(current, previous, today, yesterday, current_source, previous_source, provisional):
    if current is None:
        return None, None, 'no_today'
    if previous is None or not yesterday or (date.fromisoformat(today) - date.fromisoformat(yesterday)).days != 1:
        return None, None, 'no_yesterday'
    if provisional:
        return None, None, 'pending'
    if current_source != 'detail' or previous_source != 'detail':
        return None, None, 'unverified_source'
    delta = current - previous
    return delta, round(100 * delta / previous, 2) if previous else None, 'detail_pair'
