const {createHash} = require('node:crypto');
const {writeFileSync} = require('node:fs');
const {gunzipSync} = require('node:zlib');
const {probeCovers} = require('./cover-probe.cjs');

const files = ['catalog-core.json.gz', 'catalog-covers.json.gz', 'trends.json.gz'];
const backupFile = 'cover-backups.json.gz';
const failureKinds = ['tls','network','http','timeout','decode','unknown','missing'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const cnDay = time => new Date(time + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
const site = 'https://touxianta.top';
const dayLimit = 150;
const decodeTarget = 149;

function parsePublication(value) {
  const runId = String(value?.runId);
  const runAttempt = Number(value?.runAttempt);
  if (!/^\d+$/.test(runId) || !Number.isInteger(runAttempt) || runAttempt < 1 ||
      !files.every(file => /^[0-9a-f]{64}$/.test(value.sha256?.[file] || ''))) {
    throw Error('invalid-publication');
  }
  const hasBackups = Object.hasOwn(value.sha256, backupFile);
  if (hasBackups && !/^[0-9a-f]{64}$/.test(value.sha256[backupFile])) throw Error('invalid-publication');
  const names = hasBackups ? [...files, backupFile] : files;
  return {runId, runAttempt, sha256: Object.fromEntries(names.map(file => [file, value.sha256[file]]))};
}

async function request(fetcher, url, options = {}) {
  const response = await fetcher(url, {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(20000), ...options,
  });
  if (!response.ok) throw Error('response-unavailable');
  return response;
}

async function confirmPublish(fetcher, release, started, {repository, token}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository || '') || !token) throw Error('missing-gh-config');
  const url = 'https://api.github.com/repos/' + repository + '/actions/runs/' +
    release.runId + '/attempts/' + release.runAttempt + '/jobs?per_page=100';
  const {jobs} = await (await request(fetcher, url, {
    headers: {Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json'},
  })).json();
  const publish = jobs?.find(job => job.name === 'publish' && job.conclusion === 'success');
  const time = Date.parse(publish?.completed_at);
  if (!Number.isFinite(time) || time > started) throw Error('publish-unconfirmed');
  return new Date(time).toISOString();
}

function summarize(rows, backupVerified) {
  const decoded = row => row.status === 'ok' || row.recovered === true;
  const hosts = new Map();
  for (const row of rows) {
    const host = /^[a-z0-9.-]+$/i.test(row.host || '') ? row.host : 'missing';
    if (!hosts.has(host)) hosts.set(host, {checked: 0, failed: 0, recovered: 0});
    const count = hosts.get(host);
    count.checked++;
    if (!decoded(row)) count.failed++;
    if (row.recovered === true) count.recovered++;
  }
  return {
    tested: rows.length,
    firstPass: rows.filter(row => row.status === 'ok').length,
    decoded: rows.filter(decoded).length,
    hosts: Object.fromEntries(hosts),
    alternateRecovered: backupVerified ? rows.filter(row => row.recovered && row.recovery === 'alternate').length : null,
    retryRecovered: backupVerified ? rows.filter(row => row.recovered && row.recovery !== 'alternate').length : null,
    firstErrors: Object.fromEntries(failureKinds.map(kind => [kind, rows.filter(row =>
      row.status !== 'ok' && (failureKinds.includes(row.status) ? row.status : 'unknown') === kind
    ).length])),
  };
}

async function measure({
  fetcher = fetch, probe = probeCovers, now = Date.now, repository, token,
} = {}) {
  const started = now(), day = cnDay(started);
  let reason = 'manifest-unavailable';
  try {
    async function publication(stage) {
      const url = site + '/data/publication.json?cover-audit=' + started + '-' + stage;
      return parsePublication(await (await request(fetcher, url)).json());
    }
    const release = await publication('before');
    reason = 'publish-unconfirmed';
    const publishedAt = await confirmPublish(fetcher, release, started, {repository, token});
    reason = 'snapshot-mismatch';
    const backupVerified = Object.hasOwn(release.sha256, backupFile);
    const [core, rawCovers, trends, rawBackups] = await Promise.all(Object.keys(release.sha256).map(async name => {
      const digest = release.sha256[name];
      const response = await request(fetcher, site + '/data/' + name + '?v=' + digest);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (hash(bytes) !== digest) throw Error('unexpected-data');
      return JSON.parse(gunzipSync(bytes));
    }));
    const unique = new Map(core.books.map(book => {
      const id = String(book.id);
      return [id, {id, readers: trends.books[id]?.[0] ?? book.readers}];
    }));
    const books = [...unique.values()].filter(book => /^\d+$/.test(book.id) && book.readers >= 8000)
      .sort((a, b) => b.readers - a.readers || a.id.localeCompare(b.id));
    reason = 'insufficient-sample';
    if (books.length < dayLimit * 2) throw Error('insufficient-sample');
    if (backupVerified && (!rawBackups || typeof rawBackups !== 'object' || Array.isArray(rawBackups))) {
      reason = 'snapshot-mismatch';
      throw Error('invalid-backup-index');
    }
    const covers = Object.create(null);
    const backups = backupVerified ? Object.create(null) : undefined;
    function addAddress(index, id, raw) {
      try {
        const address = new URL(raw);
        if (address.protocol === 'https:' && !address.username && !address.password) index[id] = address.href;
      } catch {
        // Missing or malformed covers count as decode failures.
      }
    }
    for (const {id} of books) {
      addAddress(covers,id,rawCovers[id]);
      if (backups) addAddress(backups,id,rawBackups[id]);
    }
    reason = 'browser-unavailable';
    const samples = await Promise.all([0, 1].map(offset => probe({
      books: books.filter((_, i) => i % 2 === offset), covers, backups, limit: dayLimit,
      concurrency: 6, retryConcurrency: 6, timeoutMs: 12000, maxDurationMs: 145000,
    })));
    if (samples.some(rows => rows.length !== dayLimit || rows.some(row => row.incomplete || row.status === 'time-budget'))) {
      reason = 'sampling-incomplete';
      throw Error('sampling-incomplete');
    }
    const cohorts = samples.map(rows => summarize(rows, backupVerified));
    reason = 'publication-changed';
    const after = await publication('after');
    if (JSON.stringify(release) !== JSON.stringify(after)) throw Error('publication-changed');
    const finished = now();
    reason = 'crossed-business-day';
    if (cnDay(finished) !== day) throw Error('crossed-business-day');
    const sum = key => cohorts.reduce((value, cohort) => value + cohort[key], 0);
    const passed = cohorts.every(cohort => cohort.tested === dayLimit && cohort.decoded >= decodeTarget);
    return {
      day, measuredAt: new Date(finished).toISOString(), status: passed ? 'passed' : 'failed',
      publication: {runId: release.runId, runAttempt: release.runAttempt, publishedAt},
      backupVerified,
      alternateRecovered: backupVerified ? sum('alternateRecovered') : null,
      retryRecovered: backupVerified ? sum('retryRecovered') : null,
      tested: sum('tested'), decoded: sum('decoded'), firstPass: sum('firstPass'), cohorts,
    };
  } catch {
    // Network and browser errors can include signed image URLs. Emit only a stage.
    return {day, measuredAt: new Date(now()).toISOString(), status: 'unverified', reason};
  }
}

module.exports = {measure};
if (require.main === module) {
  measure({
    repository: process.env.GITHUB_REPOSITORY || 'qianxu566-debug/touxian-ta',
    token: process.env.GH_TOKEN,
  }).then(evidence => {
    writeFileSync(process.argv[2] || 'cover-probe.json', JSON.stringify(evidence, null, 2) + '\n');
    process.exitCode = evidence.status === 'passed' ? 0 : 1;
  }).catch(() => {
    console.error('Unable to write cover evidence');
    process.exitCode = 1;
  });
}
