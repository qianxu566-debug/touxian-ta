import { compressed, fetchCached, dayString } from './reader.js?v=34';

const nf = new Intl.NumberFormat('zh-CN');

export function loadTrends(opts = {}) {
  const fallback = {
    latestDate: null,
    prevDate: null,
    dates: [],
    stats: {},
    books: {},
  };
  const p = fetchCached('./data/trends.json.gz', {
    gz: true,
    timeoutMs: opts.timeoutMs ?? 20000,
    stallMs: opts.stallMs ?? 18000,
    maxTotalMs: opts.maxTotalMs ?? 60000,
    retries: opts.retries ?? 2,
    ver: opts.ver || '',
    forceNetwork: Boolean(opts.forceNetwork),
    validate: opts.validate,
  }).then((r) => r.data);
  return opts.strict ? p : p.catch(() => fallback);
}

export function loadRadar(opts = {}) {
  const fallback = {
    rankDates: [],
    latestRankDate: null,
    top30BaseDate: '',
    top100BaseDate: '',
    catalogBaseDate: '',
    cats: [],
    sweep: {},
    debut: {},
    badges: {},
    extraBooks: {},
  };
  const p = fetchCached('./data/radar.json.gz', {
    gz: true,
    timeoutMs: opts.timeoutMs ?? 20000,
    stallMs: opts.stallMs ?? 18000,
    maxTotalMs: opts.maxTotalMs ?? 60000,
    retries: opts.retries ?? 2,
    ver: opts.ver || '',
    forceNetwork: Boolean(opts.forceNetwork),
  }).then((r) => r.data);
  return opts.strict ? p : p.catch(() => fallback);
}

export function getTrend(trends, id) {
  const row = trends?.books?.[String(id)];
  if (!Array.isArray(row)) return null;
  return {
    readers: row[0],
    state: row[9],
    d1: row[1],
    p1: row[2],
    d7: row[3],
    p7: row[4],
    d30: row[5],
    p30: row[6],
    dw1: row[7],
    series: Array.isArray(row[8]) ? row[8] : [],
  };
}

function hasDailyDetailPair(trend) {
  return trend?.state === 'detail_pair' && Number.isFinite(trend.d1);
}

export function visibleDailyTrend(trend, { date, readers }) {
  if (!hasDailyDetailPair(trend) || !Number.isSafeInteger(readers) || trend.readers !== readers) return null;
  const today = dayString();
  if (date === today) return trend;
  // Only the immediately preceding dated snapshot may bridge the morning update.
  return date === shiftDate(today, -1) ? { ...trend, comparisonDay: date } : null;
}

export function dailyLabel(trend) {
  if (!hasDailyDetailPair(trend)) return { kind: 'flat', text: '' };
  const kind = deltaClass(trend.d1);
  const label = { kind };
  if (trend.comparisonDay) label.comparison = dayLabel(trend.comparisonDay);
  if (trend.d1 === 0) return { ...label, text: label.comparison ? '持平' : '与昨日持平' };
  const arrow = kind === 'up' ? '▲ ' : '▼ ';
  const pct = Number.isFinite(trend.p1) ? ' · ' + formatPct(trend.p1) : '';
  return { ...label, text: arrow + shortDelta(Math.abs(trend.d1)).slice(1) + pct };
}

// A total may be a historical fallback, even when the current catalog contains the book.
export function readerNote(trend, dates, latestDate) {
  if (!latestDate) return '';
  if (trend?.state === 'no_today') {
    const points = trend.series;
    const last = points?.[points.length - 1];
    const date = dates?.[last?.[0]];
    return date && last[1] === trend.readers ? date.slice(5) + ' 实测' : '历史在读';
  }
  if (trend?.state === 'no_yesterday') {
    return latestDate === dayString() ? '缺昨日数据' : latestDate.slice(5) + ' 单日数据';
  }
  if (!trend || trend.state === 'unknown') return '暂无日记录';
  return '';
}

export function shortDelta(delta) {
  if (!Number.isFinite(delta)) return '';
  const sign = delta > 0 ? '+' : delta < 0 ? '-' : '';
  const abs = Math.abs(delta);
  if (abs >= 10000) return `${sign}${(abs / 10000).toFixed(1).replace(/\.0$/, '')} 万`;
  return `${sign}${nf.format(abs)}`;
}

export function deltaClass(delta) {
  if (!Number.isFinite(delta) || delta === 0) return 'flat';
  return delta > 0 ? 'up' : 'down';
}

export function formatPct(pct) {
  if (!Number.isFinite(pct)) return '';
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(Math.abs(pct) >= 10 ? 1 : 2)}%`;
}

export function dayLabel(latestDate) {
  const today = dayString();
  if (latestDate === today) return '较昨日';
  if (latestDate !== shiftDate(today, -1)) return '日变化';
  return `${latestDate.slice(5)} 较 ${shiftDate(latestDate, -1).slice(5)}`;
}

export function formatWordStatus(book, trend, nowSec = Math.floor(Date.now() / 1000)) {
  if (book?.status === '连载中' && Number.isFinite(book.lastUpdate)) {
    const idleDays = Math.floor((nowSec - book.lastUpdate) / 86400);
    if (idleDays > 7) {
      return `<span class="wordDiff stale" title="距离最新章节发布已超过 ${idleDays} 天">停更 ${idleDays} 天</span>`;
    }
  }
  if (trend && Number.isFinite(trend.dw1)) {
    if (trend.dw1 > 0) return `<span class="wordDiff">日更 +${nf.format(trend.dw1)} 字</span>`;
    if (trend.dw1 === 0 && book?.status === '连载中') return '<span class="wordDiff idle">昨日未更</span>';
  }
  return '';
}

function shiftDate(dateStr, deltaDays) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function popcount(n) {
  let c = 0;
  let x = n >>> 0;
  while (x) {
    x &= x - 1;
    c++;
  }
  return c;
}

const TREND_LABELS = {
  rising: '一路在涨',
  rebound: '回升中',
  flat: '走平',
  falling: '回落中',
};

export function trendStateLabel(code) {
  return TREND_LABELS[code] || '';
}

export function classifyTrend(t) {
  const series = t?.series;
  if (!Array.isArray(series) || series.length < 2) return '';
  const pts = series.slice(-8).map((p) => p[1]);
  const net = pts[pts.length - 1] - pts[0];
  const lastStep = pts[pts.length - 1] - pts[pts.length - 2];
  const netPct = net / Math.max(pts[0], 1);
  const stepPct = lastStep / Math.max(pts[pts.length - 2], 1);
  if (Math.abs(netPct) < 0.01 && Math.abs(stepPct) < 0.008) return 'flat';
  let monotonicish = true;
  for (let k = 1; k < pts.length; k++) {
    if (pts[k] < pts[k - 1] * 0.993) {
      monotonicish = false;
      break;
    }
  }
  if (net > 0 && lastStep >= 0 && monotonicish) return 'rising';
  const minBeforeLast = Math.min(...pts.slice(0, -1));
  if (lastStep > 0 && (minBeforeLast < pts[0] * 0.992 || net <= 0)) return 'rebound';
  if (lastStep < 0 || net < 0) return 'falling';
  return 'rising';
}

export function evaluateSweepBook(radar, id, opts = {}) {
  const row = radar?.sweep?.[String(id)];
  const dates = radar?.rankDates || [];
  if (!Array.isArray(row) || !dates.length) return null;

  const [lanes, new30Date, new100Date, g1, g7, g30, trendState] = row;
  const winDays = Number(opts.winDays || 7);
  const depth = Number(opts.depth || 100);
  const scope = opts.scope || 'all';
  const rankKind = opts.rankKind || 'all';
  const channel = opts.channel || '';
  const category = opts.category || '';

  const latestRankDate = radar.latestRankDate || dates[dates.length - 1];
  const cutoff = shiftDate(latestRankDate, -(winDays - 1));
  let winMask = 0;
  for (let i = 0; i < dates.length; i++) {
    if (dates[i] >= cutoff) winMask |= 1 << i;
  }
  const latestBit = 1 << (dates.length - 1);

  const isNew = depth === 30
    ? Boolean(new30Date && new30Date >= cutoff)
    : Boolean(new100Date && new100Date >= cutoff);
  if (scope === 'new' && !isNew) return null;

  let unionMask = 0;
  let bestPos = 999;
  let primaryLane = null;

  for (const lane of lanes) {
    const [mold, cidx, mask30, mask100, best30, best100, latestPos] = lane;
    if (rankKind === 'reading' && mold !== 2) continue;
    if (rankKind === 'new' && mold !== 1) continue;
    if (rankKind === 'board' && mold < 3) continue;

    const cat = radar.cats?.[cidx] || ['', ''];
    const [gender, catName] = cat;
    if (channel && gender) {
      const catCh = gender === '1' ? '男频' : '女频';
      if (catCh !== channel) continue;
    }
    if (category && catName !== category) continue;

    const m = (depth === 30 ? mask30 : mask100) & winMask;
    if (!m) continue;

    unionMask |= m;
    const laneBest = winDays === 1
      ? latestPos
      : (depth === 30 ? best30 : best100);
    const effectiveBest = Number.isFinite(laneBest) && laneBest < 999 ? laneBest : best100;
    if (!primaryLane || effectiveBest < bestPos) {
      bestPos = effectiveBest;
      primaryLane = { mold, catName };
    }
  }

  if (!unionMask || !primaryLane) return null;

  const daysOnRank = popcount(unionMask);
  const onRankToday = (unionMask & latestBit) !== 0;
  const moldText = primaryLane.mold === 2 ? '阅读榜' : primaryLane.mold === 1 ? '新书榜' : '';
  const gain = winDays === 1 ? g1 : winDays === 30 ? (g30 ?? g7 ?? g1) : (g7 ?? g1);

  return {
    matched: true,
    daysOnRank,
    bestPos,
    onRankToday,
    isNew,
    laneLabel: `${primaryLane.catName}${moldText}`,
    gain,
    trendState: trendState || '',
  };
}

export async function loadDebutPool(opts = {}) {
  try {
    const res = await fetchCached('./data/debut-pool.json.gz', {
      validate: opts.validate,
      gz: true,
      timeoutMs: opts.timeoutMs ?? 24000,
      stallMs: opts.stallMs ?? 20000,
      maxTotalMs: opts.maxTotalMs ?? 60000,
      retries: opts.retries ?? 2,
      ver: opts.ver || '',
      forceNetwork: Boolean(opts.forceNetwork),
    });
    return res.data;
  } catch (err) {
    if (err?.status === 404 && !opts.requireExists) return null;
    throw err;
  }
}

export async function loadDebutPre(opts = {}) {
  try {
    const res = await fetchCached('./data/debut-pre.json.gz', {
      validate: opts.validate,
      gz: true,
      timeoutMs: opts.timeoutMs ?? 20000,
      stallMs: opts.stallMs ?? 18000,
      maxTotalMs: opts.maxTotalMs ?? 45000,
      retries: opts.retries ?? 2,
      ver: opts.ver || '',
      forceNetwork: Boolean(opts.forceNetwork),
    });
    return res.data;
  } catch (err) {
    if (err?.status === 404 && !opts.requireExists) return null;
    throw err;
  }
}

function decodeChannelCode(code) {
  if (code === 1) return '男频';
  if (code === 0) return '女频';
  if (code === 2) return '共用';
  return '';
}

export function decodeDebutPool(raw) {
  if (!raw || !Array.isArray(raw.books)) return null;
  const dates = Array.isArray(raw.dates) ? raw.dates : [];
  const cats = Array.isArray(raw.cats) ? raw.cats : [];
  const tags = Array.isArray(raw.tags) ? raw.tags : [];
  const triggers = Array.isArray(raw.triggers)
    ? raw.triggers
    : ['w100k', 'w80k_r1k', 'newrank', 'hotrank', 'broke10k'];

  const books = [];
  const byId = new Map();
  for (const r of raw.books) {
    if (!Array.isArray(r) || !r[0]) continue;
    const id = String(r[0]);
    const cat = r[4] >= 0 && cats[r[4]] ? cats[r[4]] : '';
    const bookTags = Array.isArray(r[5]) ? r[5].map((i) => tags[i]).filter(Boolean) : [];
    const readers = Number.isFinite(r[7]) ? r[7] : null;
    const trigMask = Number(r[15] || 0);
    const kinds = [];
    for (let i = 0; i < triggers.length; i++) {
      if ((trigMask & (1 << i)) !== 0) kinds.push(triggers[i]);
    }
    const state = r[27];
    const d1 = state === 'detail_pair' && Number.isFinite(r[22]) ? r[22] : null;
    const d7 = Number.isFinite(r[23]) ? r[23] : null;
    const dw1 = Number.isFinite(r[24]) ? r[24] : null;
    const series = Array.isArray(r[25]) ? r[25] : [];
    const wordSeries = Array.isArray(r[26]) ? r[26] : [];
    const base1 = readers !== null && d1 !== null ? readers - d1 : null;
    const base7 = readers !== null && d7 !== null ? readers - d7 : null;

    const book = {
      id,
      title: r[1] || '',
      author: r[2] || '',
      channel: decodeChannelCode(r[3]),
      primary: cat ? [cat] : [],
      tags: bookTags,
      words: Number.isFinite(r[6]) ? r[6] : null,
      readers,
      status: r[8] === 0 ? '已完结' : '连载中',
      lastUpdate: Number.isFinite(r[9]) ? r[9] : null,
      start: r[10] || '',
      coverUrl: r[11] || '',
      introPreview: r[12] || '',
      score: Number.isFinite(r[20]) ? r[20] : null,
      scoreCount: Number.isFinite(r[21]) ? r[21] : 0,
      _debutDates: dates,
      _debutLatestDate: raw.latestDate || '',
      _wSeries: wordSeries,
      _t: (readers !== null || series.length) ? {
        readers,
        state,
        d1,
        p1: base1 && base1 > 0 ? (100 * d1) / base1 : null,
        d7,
        p7: base7 && base7 > 0 ? (100 * d7) / base7 : null,
        d30: null,
        p30: null,
        dw1,
        series,
      } : null,
      _debut: {
        matched: true,
        debutDate: r[13] || '',
        dayNum: Number(r[14] || 1),
        kinds,
        label: r[16] || '首秀达标',
        periodGain: Number.isFinite(r[17]) ? r[17] : null,
        dailyAvg: Number.isFinite(r[18]) ? r[18] : null,
        bestPos: Number.isFinite(r[19]) ? r[19] : null,
        isPre: false,
      },
    };
    books.push(book);
    byId.set(id, book);
  }

  return {
    latestDate: raw.latestDate || '',
    dates,
    counts: raw.counts || {},
    main: raw.main || null,
    catStats: raw.catStats || {},
    benchmarks: raw.benchmarks || {},
    books,
    byId,
  };
}

export function decodeDebutPre(raw) {
  if (!raw || !Array.isArray(raw.books)) return null;
  const cats = Array.isArray(raw.cats) ? raw.cats : [];
  const tags = Array.isArray(raw.tags) ? raw.tags : [];
  const books = [];
  const byId = new Map();
  for (const r of raw.books) {
    if (!Array.isArray(r) || !r[0]) continue;
    const id = String(r[0]);
    const cat = r[4] >= 0 && cats[r[4]] ? cats[r[4]] : '';
    const bookTags = Array.isArray(r[5]) ? r[5].map((i) => tags[i]).filter(Boolean) : [];
    const lastSeen = r[14] || r[13] || raw.latestDate || '';
    const book = {
      id,
      title: r[1] || '',
      author: r[2] || '',
      channel: decodeChannelCode(r[3]),
      primary: cat ? [cat] : [],
      tags: bookTags,
      words: Number.isFinite(r[6]) ? r[6] : null,
      readers: Number.isFinite(r[7]) ? r[7] : null,
      status: r[8] === 0 ? '已完结' : '连载中',
      lastUpdate: Number.isFinite(r[9]) ? r[9] : null,
      start: r[10] || '',
      coverUrl: r[11] || '',
      introPreview: r[12] || '',
      _debut: {
        matched: true,
        debutDate: lastSeen,
        dayNum: 0,
        kinds: ['pre'],
        label: '未满首秀条件（5万～10万字潜伏）',
        periodGain: null,
        dailyAvg: null,
        bestPos: null,
        isPre: true,
      },
    };
    books.push(book);
    byId.set(id, book);
  }
  return { latestDate: raw.latestDate || '', books, byId };
}

export function evaluateDebutBook(radarOrPool, id, opts = {}) {
  let ev = null;
  if (radarOrPool?._debut) {
    ev = radarOrPool._debut;
  } else if (radarOrPool?.byId?.has?.(String(id))) {
    ev = radarOrPool.byId.get(String(id))._debut;
  } else {
    const row = radarOrPool?.debut?.[String(id)];
    if (!Array.isArray(row)) return null;
    const [debutDate, kindOrArr, label, dayNum, periodGain, dailyAvg, bestPos] = row;
    ev = {
      matched: true,
      debutDate,
      kinds: Array.isArray(kindOrArr) ? kindOrArr : [kindOrArr],
      label,
      dayNum,
      periodGain,
      dailyAvg,
      bestPos,
      isPre: false,
    };
  }
  if (!ev) return null;
  if (ev.isPre && opts.scope !== 'with_pre') return null;

  if (opts.kind && opts.kind !== 'all') {
    const targetKind = opts.kind === 'library' ? 'broke10k' : opts.kind;
    if (ev.isPre || !ev.kinds.includes(targetKind)) return null;
  }
  if (opts.day && ev.debutDate !== opts.day) return null;

  const winDays = Number(opts.winDays || 7);
  const refDate = opts.refDate || radarOrPool?.latestDate || radarOrPool?.latestRankDate || radarOrPool?.rankDates?.[radarOrPool.rankDates.length - 1];
  if (!opts.day && refDate && winDays > 0 && ev.debutDate) {
    const cutoff = shiftDate(refDate, -(winDays - 1));
    if (ev.debutDate < cutoff) return null;
  }

  return ev;
}

const BADGE_NAMES = {
  2: '阅读榜',
  1: '新书榜',
  3: '巅峰榜',
  4: '黑马榜',
  5: '热搜榜',
  6: '推荐榜',
};

export function renderRankBadges(radar, id, fallbackList = null) {
  const list = radar?.badges?.[String(id)] || fallbackList;
  if (!Array.isArray(list) || !list.length) return '';
  const items = list
    .map(([grp, totalDays, firstMMDD, exactStart, bestPos, top1Days, top10Days, onToday, dropMMDD]) => {
      const name = BADGE_NAMES[grp] || `榜单${grp}`;
      const pillCls = onToday ? (grp === 2 ? 'rhPill active read' : 'rhPill active') : 'rhPill dropped';
      const parts = [];
      if (exactStart && firstMMDD) parts.push(`${firstMMDD}上榜`);
      if (Number.isFinite(bestPos) && bestPos < 999) parts.push(`最高第${bestPos}名`);
      if (bestPos === 1 && top1Days > 0) parts.push(`榜首${top1Days}天`);
      else if (bestPos <= 10 && top10Days > 0) parts.push(`前10共${top10Days}天`);
      if (!onToday && dropMMDD) parts.push(`${dropMMDD}掉榜`);
      return `<span class="rhItem"><b class="${pillCls}">${name} ${totalDays}天</b><em>${parts.join(' · ')}</em></span>`;
    })
    .join('');
  return `<div class="rankHistory" aria-label="榜单履历">${items}</div>`;
}

function escAttr(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtReadersDetail(v) {
  if (!Number.isFinite(v)) return '暂无';
  if (v >= 10000) return `${(v / 10000).toFixed(2).replace(/\.?0+$/, '')} 万`;
  return `${nf.format(v)} 人`;
}

function fmtAxisVal(v, spanV) {
  if (!Number.isFinite(v)) return '';
  if (v >= 10000) {
    if (spanV < 1000) return nf.format(v);
    if (spanV < 20000) return `${(v / 10000).toFixed(2).replace(/\.?0+$/, '')}万`;
    return `${(v / 10000).toFixed(1).replace(/\.0$/, '')}万`;
  }
  return nf.format(v);
}

export function calendarDayGap(d1, d2, idx1 = 0, idx2 = 1) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(d1 || '') && /^\d{4}-\d{2}-\d{2}$/.test(d2 || '')) {
    return Math.max(1, Math.round((Date.parse(`${d2}T00:00:00Z`) - Date.parse(`${d1}T00:00:00Z`)) / 86400000));
  }
  return Math.max(1, idx2 - idx1);
}

export function matchesDailyPoints(daily, date, current, previousDate, previous) {
  return Boolean(daily && date === (daily.comparisonDay || dayString())
    && previousDate === shiftDate(date, -1)
    && Number.isSafeInteger(previous) && current === daily.readers
    && current - previous === daily.d1);
}

function formatChartDailyDelta(daily) {
  if (!daily) return { text: '', cls: 'flat' };
  const cls = deltaClass(daily.d1);
  const sign = daily.d1 > 0 ? '+' : daily.d1 < 0 ? '-' : '';
  const number = sign + nf.format(Math.abs(daily.d1));
  const pct = Number.isFinite(daily.p1) ? ` (${formatPct(daily.p1)})` : '';
  const label = daily.comparisonDay ? dayLabel(daily.comparisonDay) : '较前日';
  return { text: `${label} ${number}${pct}`, cls };
}

function buildInteractiveChart(series, dates, rangeDays = 7, bookId = '', daily = null) {
  if (!Array.isArray(series) || series.length < 2) {
    return '<div class="trendEmpty">已记录 ' + (series?.length || 0) + ' 天数据，满 2 天自动绘制交互走势图。</div>';
  }
  const lastIdx = series[series.length - 1][0];
  let pts;
  if (rangeDays === 1) {
    pts = series.slice(-2);
  } else if (rangeDays === 7) {
    if (dates[lastIdx]) {
      const cutoff = shiftDate(dates[lastIdx], -6);
      pts = series.filter((p) => dates[p[0]] && dates[p[0]] >= cutoff);
    } else {
      pts = series.filter((p) => p[0] >= lastIdx - 6);
    }
  } else {
    pts = series.slice(-30);
  }
  if (pts.length < 2) {
    return '<div class="trendEmpty">该时间窗暂仅 1 次实测记录，次日更新后即可绘制折线。</div>';
  }

  const startPos = series.indexOf(pts[0]);
  const vals = pts.map((p) => p[1]);
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const spanV = maxV - minV;
  const firstPtDate = dates[pts[0][0]] || '';
  const lastPtDate = dates[pts[pts.length - 1][0]] || '';
  const useCalAxis = /^\d{4}-\d{2}-\d{2}$/.test(firstPtDate) && /^\d{4}-\d{2}-\d{2}$/.test(lastPtDate);
  const minX = 0;
  const maxX = useCalAxis
    ? Math.max(1, calendarDayGap(firstPtDate, lastPtDate, pts[0][0], pts[pts.length - 1][0]))
    : Math.max(1, pts[pts.length - 1][0] - pts[0][0]);
  const padX = 2.6;

  const pointObjs = pts.map(([idx, val], i) => {
    const prevInWin = i > 0 ? pts[i - 1] : null;
    const prevPt = prevInWin || (startPos > 0 ? series[startPos - 1] : null);
    const dateFull = dates[idx] || '';
    const winGap = prevInWin ? calendarDayGap(dates[prevInWin[0]] || '', dateFull, prevInWin[0], idx) : 1;
    const isGapAfterPrev = Boolean(prevInWin && winGap > 1);
    const gapDays = isGapAfterPrev ? winGap - 1 : 0;
    const comparable = prevPt && matchesDailyPoints(daily, dateFull, val, dates[prevPt[0]], prevPt[1]);
    const { text: deltaText, cls: deltaCls } = formatChartDailyDelta(comparable ? daily : null);
    const date = dateFull ? dateFull.slice(5) : `#${i + 1}`;
    const xOffset = useCalAxis
      ? (i === 0 ? 0 : calendarDayGap(firstPtDate, dateFull, pts[0][0], idx))
      : (idx - pts[0][0]);
    const xPct = pts.length === 1 ? 50 : padX + ((xOffset - minX) / maxX) * (100 - 2 * padX);
    const ySvg = spanV === 0 ? 100 : 182 - ((val - minV) / spanV) * 164;
    const yPct = (ySvg / 200) * 100;
    return {
      i,
      date,
      dateFull: dateFull || date,
      val,
      valText: fmtReadersDetail(val),
      isGapAfterPrev,
      gapDays,
      deltaText,
      deltaCls,
      xPct: Number(xPct.toFixed(2)),
      yPct: Number(yPct.toFixed(2)),
      ySvg: Number(ySvg.toFixed(1)),
    };
  });

  const segments = [[]];
  for (let i = 0; i < pointObjs.length; i++) {
    if (i > 0 && pointObjs[i].isGapAfterPrev) {
      segments.push([]);
    }
    segments[segments.length - 1].push(pointObjs[i]);
  }
  const totalGapDays = pointObjs.slice(1).reduce((s, p) => s + p.gapDays, 0);

  const last = pointObjs[pointObjs.length - 1];
  const gradId = `tcg-${String(bookId || 'x').replace(/[^a-zA-Z0-9_-]/g, '')}-${rangeDays}`;
  const segSvgs = segments
    .filter((seg) => seg.length >= 2)
    .map((seg) => {
      const coords = seg.map((p) => `${(p.xPct * 10).toFixed(1)},${p.ySvg}`);
      const firstSegX = (seg[0].xPct * 10).toFixed(1);
      const lastSegX = (seg[seg.length - 1].xPct * 10).toFixed(1);
      const area = `${firstSegX},196 ${coords.join(' ')} ${lastSegX},196`;
      return `<polygon points="${area}" fill="url(#${gradId})"/><polyline class="tcSegLine" points="${coords.join(' ')}" fill="none" stroke="var(--chart-line)" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`;
    })
    .join('');

  const yTicks = spanV === 0
    ? ['', fmtAxisVal(maxV, 0), '']
    : [fmtAxisVal(maxV, spanV), fmtAxisVal(Math.round((maxV + minV) / 2), spanV), fmtAxisVal(minV, spanV)];

  const peakPt = pointObjs.find((p) => p.val === maxV);
  const troughPt = pointObjs.find((p) => p.val === minV);
  const showDotIdx = new Set();
  if (pointObjs.length <= 12) {
    pointObjs.forEach((p) => showDotIdx.add(p.i));
  } else {
    showDotIdx.add(0);
    showDotIdx.add(last.i);
    if (peakPt) showDotIdx.add(peakPt.i);
    if (troughPt) showDotIdx.add(troughPt.i);
  }
  for (const seg of segments) {
    if (seg.length === 1) showDotIdx.add(seg[0].i);
  }
  for (let i = 1; i < pointObjs.length; i++) {
    if (pointObjs[i].isGapAfterPrev) {
      showDotIdx.add(i - 1);
      showDotIdx.add(i);
    }
  }

  const dotsHtml = pointObjs
    .filter((p) => showDotIdx.has(p.i))
    .map((p) => `<span class="tcDot${p.i === last.i ? ' active' : ''}" data-pt-idx="${p.i}" style="left:${p.xPct}%;top:${p.yPct}%"></span>`)
    .join('');

  let extremesHtml = '';
  if (pointObjs.length >= 3 && spanV > 0) {
    const edgeCls = (x) => (x < 14 ? ' edgeL' : x > 86 ? ' edgeR' : '');
    if (peakPt) {
      extremesHtml += `<span class="tcExtreme max${edgeCls(peakPt.xPct)}" data-pt-idx="${peakPt.i}" style="left:${peakPt.xPct}%;top:${peakPt.yPct}%"${peakPt.i === last.i ? ' hidden' : ''}>高 ${fmtAxisVal(peakPt.val, spanV)}</span>`;
    }
    if (troughPt && troughPt.i !== peakPt?.i) {
      extremesHtml += `<span class="tcExtreme min${edgeCls(troughPt.xPct)}" data-pt-idx="${troughPt.i}" style="left:${troughPt.xPct}%;top:${troughPt.yPct}%"${troughPt.i === last.i ? ' hidden' : ''}>低 ${fmtAxisVal(troughPt.val, spanV)}</span>`;
    }
  }

  const xIndices = pointObjs.length <= 7
    ? pointObjs.map((p) => p.i)
    : [...new Set([0, Math.round((pointObjs.length - 1) * 0.25), Math.round((pointObjs.length - 1) * 0.5), Math.round((pointObjs.length - 1) * 0.75), pointObjs.length - 1])];
  const xAxisHtml = xIndices
    .map((idx, pos) => {
      const p = pointObjs[idx];
      const edgeCls = pos === 0 ? ' edgeL' : pos === xIndices.length - 1 ? ' edgeR' : '';
      return `<span class="tcXTick${edgeCls}" style="left:${p.xPct}%">${p.date}</span>`;
    })
    .join('');

  const compactPts = pointObjs.map(({ i, date, valText, deltaText, deltaCls, xPct, yPct }) => ({
    i,
    date,
    valText,
    deltaText,
    deltaCls,
    xPct,
    yPct,
  }));

  const winLabel = (rangeDays === 1 ? '单日对比' : `近 ${rangeDays} 天 · 实测 ${pointObjs.length} 天`)
    + (totalGapDays > 0 ? ` · 缺测 ${totalGapDays} 天断线` : '');

  return (
    `<div class="trendChart" data-pts="${escAttr(JSON.stringify(compactPts))}"${totalGapDays > 0 ? ' data-has-gaps="1"' : ''}>` +
    `<div class="tcReadout" aria-live="polite">` +
    `<div class="tcReadMain"><span class="tcDate">${last.date}</span><span class="tcSep">·</span><b class="tcVal">在读 ${last.valText}</b><span class="tcSep">·</span><span class="tcDelta ${last.deltaCls}">${last.deltaText}</span></div>` +
    `<div class="tcReadMeta"><span class="tcWinTag">${winLabel}</span><span class="tcHint">滑动/点击节点</span></div>` +
    `</div>` +
    `<div class="tcStage">` +
    `<div class="tcYAxis" aria-hidden="true"><span>${yTicks[0]}</span><span>${yTicks[1]}</span><span>${yTicks[2]}</span></div>` +
    `<div class="tcCanvas" tabindex="0" role="slider" aria-label="在读人数走势折线图，左右键或滑动切换日期" aria-valuemin="0" aria-valuemax="${last.i}" aria-valuenow="${last.i}" aria-valuetext="${escAttr(`${last.date} 在读 ${last.valText} ${last.deltaText}`)}">` +
    `<svg class="tcSvg" viewBox="0 0 1000 200" preserveAspectRatio="none" aria-hidden="true">` +
    `<defs><linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="var(--chart-line)" stop-opacity="0.30"/><stop offset="100%" stop-color="var(--chart-line)" stop-opacity="0.01"/></linearGradient></defs>` +
    `<line x1="0" y1="18" x2="1000" y2="18" stroke="var(--line-2)" stroke-dasharray="4 6" vector-effect="non-scaling-stroke"/>` +
    `<line x1="0" y1="100" x2="1000" y2="100" stroke="var(--line-1)" stroke-dasharray="4 6" vector-effect="non-scaling-stroke"/>` +
    `<line x1="0" y1="182" x2="1000" y2="182" stroke="var(--line-2)" stroke-dasharray="4 6" vector-effect="non-scaling-stroke"/>` +
    segSvgs +
    `</svg>` +
    `<div class="tcOverlay" aria-hidden="true">` +
    `<div class="tcGuide" style="left:${last.xPct}%"></div>` +
    dotsHtml +
    extremesHtml +
    `<span class="tcActiveDot" style="left:${last.xPct}%;top:${last.yPct}%"></span>` +
    `</div>` +
    `</div>` +
    `</div>` +
    `<div class="tcXAxis" aria-hidden="true">${xAxisHtml}</div>` +
    `</div>`
  );
}

export function windowMetric(t, rangeDays, dates = null, { requireLatest = false } = {}) {
  if (!t) return { d: null, p: null, base: null, cur: null, spanDays: 0, note: '' };
  if (rangeDays === 1) {
    const cur = Number.isFinite(t.readers) ? t.readers : null;
    if (!hasDailyDetailPair(t)) return { d: null, p: null, base: null, cur, spanDays: 1, note: '' };
    const base = cur !== null ? cur - t.d1 : null;
    return { d: t.d1, p: t.p1, base, cur, spanDays: 1, note: '' };
  }
  if (rangeDays === 7 && Number.isFinite(t.d7)) {
    const cur = Number.isFinite(t.readers) ? t.readers : null;
    const base = cur !== null ? cur - t.d7 : null;
    return { d: t.d7, p: t.p7, base, cur, spanDays: 7, note: '' };
  }
  if (rangeDays === 30 && Number.isFinite(t.d30)) {
    const cur = Number.isFinite(t.readers) ? t.readers : null;
    const base = cur !== null ? cur - t.d30 : null;
    return { d: t.d30, p: t.p30, base, cur, spanDays: 30, note: '' };
  }
  const s = t.series || [];
  if (s.length < 2) return { d: null, p: null, base: null, cur: null, spanDays: 0, note: '' };
  const lastPt = s[s.length - 1];
  const hasDates = Array.isArray(dates) && dates.length > 0;
  if (requireLatest && hasDates && lastPt[0] !== dates.length - 1) {
    return { d: null, p: null, base: null, cur: null, spanDays: 0, note: '' };
  }
  let sub;
  if (hasDates && dates[lastPt[0]]) {
    const cutoff = shiftDate(dates[lastPt[0]], -rangeDays);
    sub = s.filter((p) => dates[p[0]] && dates[p[0]] >= cutoff);
  } else {
    sub = s.filter((p) => p[0] >= lastPt[0] - rangeDays);
  }
  if (sub.length < 2) return { d: null, p: null, base: null, cur: null, spanDays: 0, note: '' };
  const base = sub[0][1];
  const cur = sub[sub.length - 1][1];
  const delta = cur - base;
  const pctVal = base > 0 ? (100 * delta) / base : null;
  let spanDays;
  if (hasDates && dates[sub[0][0]] && dates[sub[sub.length - 1][0]]) {
    spanDays = Math.max(
      1,
      Math.round(
        (Date.parse(`${dates[sub[sub.length - 1][0]]}T00:00:00Z`) -
          Date.parse(`${dates[sub[0][0]]}T00:00:00Z`)) /
          86400000
      )
    );
  } else {
    spanDays = Math.max(1, sub[sub.length - 1][0] - sub[0][0]);
  }
  return { d: delta, p: pctVal, base, cur, spanDays, note: spanDays < rangeDays ? `（近${spanDays}天）` : '' };
}

export function renderTrendPanel(trends, id, rangeDays = 7, { readers } = {}) {
  const t = getTrend(trends, id);
  if (!t) {
    return '<div class="trendEmpty">正在积累该书的每日实测数据，次日采集完成后即可查看变化趋势。</div>';
  }
  const activeRange = [1, 7, 30].includes(Number(rangeDays)) ? Number(rangeDays) : 7;
  const daily = visibleDailyTrend(t, { date: trends.latestDate, readers: readers === undefined ? t.readers : readers });
  const cols = [
    { range: 1, label: dayLabel(trends.latestDate), ...windowMetric(daily, 1, trends.dates) },
    { range: 7, label: '近 7 天', ...windowMetric(t, 7, trends.dates, { requireLatest: true }) },
    { range: 30, label: '近 30 天', ...windowMetric(t, 30, trends.dates, { requireLatest: true }) },
  ];
  const cells = cols
    .map((c) => {
      const isAct = c.range === activeRange;
      const head = c.label;
      const tip = c.note ? `${c.label}${c.note}` : c.label;
      if (!Number.isFinite(c.d)) {
        return `<button type="button" class="tmCell${isAct ? ' active' : ''}" data-range="${c.range}" aria-pressed="${isAct}" title="${tip}"><small>${head}</small><b class="flat">积累中</b><em>点击切图</em></button>`;
      }
      const cls = deltaClass(c.d);
      return `<button type="button" class="tmCell${isAct ? ' active' : ''}" data-range="${c.range}" aria-pressed="${isAct}" title="${tip}"><small>${head}</small><b class="${cls}">${shortDelta(c.d)}</b><em class="${cls}">${formatPct(c.p) || '—'}</em></button>`;
    })
    .join('');

  return `<div class="trendMetrics" role="tablist" aria-label="切换走势时间范围">${cells}</div>${buildInteractiveChart(t.series, trends.dates || [], activeRange, id, daily)}`;
}

export function bindTrendChart(container) {
  const root = container?.querySelector?.('.trendChart[data-pts]');
  if (!root || root.dataset.bound === '1') return;
  let pts;
  try {
    pts = JSON.parse(root.dataset.pts || '[]');
  } catch {
    return;
  }
  if (!Array.isArray(pts) || !pts.length) return;
  root.dataset.bound = '1';

  const canvas = root.querySelector('.tcCanvas');
  const dateEl = root.querySelector('.tcDate');
  const valEl = root.querySelector('.tcVal');
  const deltaEl = root.querySelector('.tcDelta');
  const guideEl = root.querySelector('.tcGuide');
  const activeDotEl = root.querySelector('.tcActiveDot');
  const dotEls = [...root.querySelectorAll('.tcDot[data-pt-idx]')];
  const extremeEls = [...root.querySelectorAll('.tcExtreme[data-pt-idx]')];

  let activeIdx = pts.length - 1;
  let pinned = false;
  let scrubbing = false;
  let downX = 0;
  let downY = 0;

  const setActive = (idx) => {
    const safeIdx = Math.max(0, Math.min(pts.length - 1, idx));
    const p = pts[safeIdx];
    if (!p) return;
    activeIdx = safeIdx;
    if (dateEl) dateEl.textContent = p.date;
    if (valEl) valEl.textContent = `在读 ${p.valText}`;
    if (deltaEl) {
      deltaEl.textContent = p.deltaText;
      deltaEl.className = `tcDelta ${p.deltaCls}`;
    }
    if (guideEl) guideEl.style.left = `${p.xPct}%`;
    if (activeDotEl) {
      activeDotEl.style.left = `${p.xPct}%`;
      activeDotEl.style.top = `${p.yPct}%`;
    }
    for (const d of dotEls) d.classList.toggle('active', Number(d.dataset.ptIdx) === safeIdx);
    for (const ex of extremeEls) ex.hidden = Number(ex.dataset.ptIdx) === safeIdx;
    if (canvas) {
      canvas.setAttribute('aria-valuenow', String(safeIdx));
      canvas.setAttribute('aria-valuetext', `${p.date} 在读 ${p.valText} ${p.deltaText}`);
    }
  };

  const pickByClientX = (clientX) => {
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width) return;
    const relPct = Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
    let best = 0;
    let bestDist = Infinity;
    for (let k = 0; k < pts.length; k++) {
      const dist = Math.abs(pts[k].xPct - relPct);
      if (dist < bestDist) {
        bestDist = dist;
        best = k;
      }
    }
    setActive(best);
  };

  if (canvas) {
    canvas.addEventListener('pointerdown', (e) => {
      downX = e.clientX;
      downY = e.clientY;
      scrubbing = true;
      if (e.pointerType === 'mouse') pinned = true;
      pickByClientX(e.clientX);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'mouse') {
        pickByClientX(e.clientX);
        return;
      }
      if (!scrubbing) return;
      const dx = Math.abs(e.clientX - downX);
      const dy = Math.abs(e.clientY - downY);
      if (dx >= dy * 0.7 || dx > 6) {
        pickByClientX(e.clientX);
      }
    });
    const endScrub = () => { scrubbing = false; };
    canvas.addEventListener('pointerup', endScrub);
    canvas.addEventListener('pointercancel', endScrub);
    canvas.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'mouse' && !pinned) setActive(pts.length - 1);
    });
    canvas.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        pinned = true;
        setActive(activeIdx - 1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        pinned = true;
        setActive(activeIdx + 1);
      } else if (e.key === 'Home') {
        e.preventDefault();
        pinned = true;
        setActive(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        pinned = true;
        setActive(pts.length - 1);
      }
    });
  }
}
