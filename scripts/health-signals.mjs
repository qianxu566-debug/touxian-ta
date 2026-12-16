const validCount = n => Number.isSafeInteger(n) && n >= 0;

export function readerSample(day, row) {
  if (row?.day !== day || !validCount(row.books) || row.books === 0 ||
      !validCount(row.comparable) || row.comparable > row.books) return null;
  return {day, books: row.books, comparable: row.comparable};
}

export function trend(rows, endDay) {
  const end = Date.parse(endDay);
  if (!Number.isFinite(end)) return 'unknown';
  const byDay = new Map(rows.map(row => [row?.day,row]));
  const recent = [];
  for (let offset = 6; offset >= 0; offset--) {
    const day = new Date(end - offset * 86400000).toISOString().slice(0,10);
    const row = readerSample(day, byDay.get(day));
    if (!row) return 'unknown';
    recent.push(row.comparable / row.books);
  }
  const last = recent.slice(-4);
  return last[0] - last[3] >= 0.1 - Number.EPSILON &&
    last.slice(1).every((rate, index) => rate < last[index]) ? 'falling' : 'steady';
}

export function dailyDelivery(runs, day) {
  const primary = runs.filter(run => run.key === day + '/daily/05:23' || run.key === day + '/daily/10:23');
  const confirmed = runs.filter(run => run.publish === 'success' && readerSample(day,run.readerSample));
  const saved = primary.filter(run => run.dailySaved === true);
  if (confirmed.some(run => run.dailyReplay === 'rebuild') ||
      saved.some(run => (run.publish !== 'success') &&
        confirmed.some(next => next.completedAt >= run.completedAt))) return 'recovered';
  if (confirmed.length) return 'published';
  return saved.length ? 'collected-only' : 'unconfirmed';
}
