import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {cnDay, readGzJson} from './lib.mjs';
import {dailyDelivery, readerSample} from './health-signals.mjs';
import {reconcileExits, summarizeExitAudit} from './audit-exits.mjs';
import {comparePanel, STUDY_SLOTS} from './reader-study.mjs';
import {summarizeStudyWindows} from './study-report.mjs';
import {plannedSlots, safePlanRejectionReason} from './run-health.mjs';

const workflows = ['pages.yml', 'refresh-12h.yml', 'debut-radar.yml'];
const failedRun = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale']);
const knownCoverFailure = /^[a-z0-9.-]+$/i;
const DAY_MS = 86400000;
const phaseKeys = ['ranks', 'watermark', 'sdk', 'midrange', 'rotation', 'deep', 'debutA', 'debutB', 'debutC', 'debutD'];
const phaseReasons = new Set([
  'budget', 'budget-exhausted', 'page-budget', 'max-pages', 'time-budget', 'rate-limited',
  'empty-taxonomy', 'empty-streak', 'page-error', 'partial', 'complete', 'pending', 'pause',
  'limited', 'deadline', 'not-started', 'incomplete', 'request-budget', 'check-budget',
  'rank-incomplete', 'quota-backlog', 'budget-or-pause', 'missing-scopes', 'unfinished-slices', 'observations-incomplete',
]);
const numericPhaseKeys = ['okPages', 'attemptedPages', 'duePages', 'remaining', 'oldestDays', 'newDuePages', 'unknownPages', 'visitedScopes', 'totalScopes', 'headScopes'];
const phaseStatuses = new Set(['pending', 'partial', 'complete', 'failed', 'skipped']);
const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
const yesterday = day => new Date(Date.parse(day) - DAY_MS).toISOString().slice(0, 10);

function rejectedRunCounts(runs) {
  const rejected = {};
  for (const run of runs) {
    if (run.planStatus !== 'invalid') continue;
    const reason = safePlanRejectionReason(run.planReason);
    rejected[reason] = (rejected[reason] || 0) + 1;
  }
  return rejected;
}

// Distinguish daily coverage from optional depth. Missing categories, explicit
// throttling, overdue pages and missing evidence still require attention.
export function rollingProgress(key, phase) {
  if (phase?.status !== 'partial') return false;
  if (key === 'midrange') return phase.reason === 'quota-backlog' &&
    phase.unknownPages === 0 && phase.oldestDays === 7 && phase.duePages > 0 &&
    phase.okPages > 0 && phase.okPages === phase.attemptedPages;
  if (key === 'debutC') return ['time-budget','page-budget','pause'].includes(phase.reason) &&
    phase.totalScopes === 40 && phase.visitedScopes === 40 && phase.headScopes === 40 &&
    nonnegativeInteger(phase.remaining) && phase.remaining > 0 && phase.remaining <= 40;
  return false;
}

export function summarizeDay({day, expected = [], runs = [], phases = {}, metrics = {}}) {
  const reasons = [];
  if (!runs.length) return {status: 'missing', reasons: ['no-runs']};
  const statuses = [];
  const attributedRuns = runs.filter(run => !['invalid', 'manual'].includes(run.planStatus));
  for (const target of expected) {
    const key = typeof target === 'string' ? target : target.key;
    const matches = attributedRuns.filter(run => run.key === key);
    if (matches.some(run => run.publish === 'success')) continue;
    // A guarded skip only proves a task was unnecessary when earlier work
    // meets the same purpose; old unknown or cancelled attempts stay visible.
    if (matches.some(run => run.guarded && run.conclusion === 'success')
      && typeof target !== 'string' && target.fallbackFor
      && attributedRuns.some(run => run.key === target.fallbackFor && run.publish === 'success')) continue;
    const failed = matches.some(run => failedRun.has(run.conclusion) || failedRun.has(run.publish));
    statuses.push(failed ? 'failed' : 'partial');
    reasons.push((failed ? 'run-failed:' : matches.length ? 'publish-unconfirmed:' : 'slot-missing:') + key);
  }
  if (attributedRuns.some(run => !run.key)) {
    reasons.push('unattributed-runs');
    statuses.push('partial');
  }
  // A late duplicate cannot invalidate a verified publication of that very slot.
  // Keep every rejection in rejectedRuns for diagnosis.
  const publishedKeys = new Set(attributedRuns.filter(run => run.key && run.publish === 'success').map(run => run.key));
  const rejected = rejectedRunCounts(runs.filter(run =>
    run.planReason !== 'past-business-day' || (!publishedKeys.has(run.key) && !run.key?.includes('/debut-recovery/'))));
  if (Object.keys(rejected).length) {
    statuses.push('partial');
    reasons.push(...Object.keys(rejected).sort().map(reason => 'plan-rejected:' + reason));
  }
  for (const key of phaseKeys) {
    const required = ['ranks', 'watermark', 'sdk', 'midrange', 'rotation', 'debutA', 'debutB', 'debutC', 'debutD'].includes(key)
      || expected.some(slot => slot.task === 'deep');
    if (!required && key === 'deep') continue;
    if (phases[key]?.status !== 'complete' && !rollingProgress(key,phases[key])) {
      statuses.push('partial');
      reasons.push((phases[key] ? 'phase-incomplete:' : 'phase-unreported:') + key);
    }
  }
  if (metrics.requireEvening && metrics.review?.status !== 'complete') {
    statuses.push('partial');
    reasons.push(metrics.review?.status === 'partial' ? 'reader-review-partial' : 'reader-review-missing');
  }
  if (metrics.coverProbe?.status !== 'passed') {
    statuses.push('partial');
    reasons.push(metrics.coverProbe?.status === 'failed' ? 'cover-probe-below-target' : 'cover-probe-missing');
  }
  if (metrics.delivery && !['published','recovered'].includes(metrics.delivery)) {
    statuses.push('partial');
    reasons.push('reader-delivery-unconfirmed');
  }
  if (!metrics.searchable || (Array.isArray(metrics.searchable) && !metrics.searchable.length)) {
    statuses.push('partial');
    reasons.push('searchable-ids-missing');
  }
  return {status: statuses.includes('failed') ? 'failed' : statuses.length ? 'partial' : 'complete', reasons};
}

function readGz(file) {
  return fs.existsSync(file) ? readGzJson(file) : null;
}

export function projectedPhases(source = {}) {
  return Object.fromEntries(phaseKeys.filter(key => source[key] && typeof source[key] === 'object').map(key => {
    const row = source[key];
    const phase = Object.fromEntries(numericPhaseKeys.filter(field => nonnegativeInteger(row[field])).map(field => [field, row[field]]));
    if (phaseStatuses.has(row.status)) phase.status = row.status;
    if (row.reason) phase.reason = phaseReasons.has(row.reason) ? row.reason : 'other';
    const {completed, total} = row.cursor || {};
    if (nonnegativeInteger(completed) && nonnegativeInteger(total) && completed <= total) {
      phase.cursor = {completed, total};
    }
    return [key, phase];
  }));
}

function normalizedProbe(probe) {
  if (Array.isArray(probe?.results)) {
    probe = {
      tested: probe.results.length,
      firstPassDecoded: probe.results.filter(row => row.status === 'ok').length,
      decoded: probe.results.filter(row => row.status === 'ok' || row.recovered === true).length,
      failedDomains: probe.results.reduce((totals, row) => {
        if (row.status !== 'ok' && row.recovered !== true && knownCoverFailure.test(row.host || '')) {
          totals[row.host] = (totals[row.host] || 0) + 1;
        }
        return totals;
      }, Object.create(null)),
    };
  }
  if (!Number.isInteger(probe?.tested) || probe.tested <= 0 ||
    !Number.isInteger(probe.decoded) || probe.decoded < 0 || probe.decoded > probe.tested) return null;
  const failedDomains = Object.entries(probe.failedDomains || {})
    .filter(([host, count]) => knownCoverFailure.test(host) && Number.isInteger(count) && count > 0);
  const first = probe.firstPassDecoded;
  const firstPassDecoded = Number.isInteger(first) && first >= 0 && first <= probe.decoded ? first : null;
  return {tested: probe.tested, firstPassDecoded, decoded: probe.decoded, failedDomains: Object.fromEntries(failedDomains)};
}

export function publishedReview(day, sample) {
  if (!readerSample(day, sample)) return null;
  const {flatVisible, flatVerifiedVisible, eveningReview, fallbackReview} = sample;
  const last = fallbackReview ?? eveningReview;
  if (!last || last.day !== day || ![flatVisible, flatVerifiedVisible, last.checked, last.eligible,
      last.changed, last.remaining, last.failed].every(nonnegativeInteger) ||
      flatVerifiedVisible > flatVisible || flatVisible > sample.comparable ||
      last.checked + last.remaining !== last.eligible || last.changed > last.checked ||
      last.failed > last.remaining) return null;
  const complete = last.reason === 'complete' && last.remaining === 0 && flatVerifiedVisible === flatVisible;
  return {status:complete ? 'complete' : 'partial', visible:flatVisible, verified:flatVerifiedVisible,
    remaining:last.remaining, fallback:Boolean(fallbackReview)};
}

export function captureRun({plan, catalog, pool, searchable, probe, guarded = false, guardReason, exitReasons, sample, daily = {}}) {
  const day = plan.day;
  if (plan.status === 'invalid') {
    return {day, key: plan.key || null, planStatus: 'invalid', planReason: safePlanRejectionReason(plan.reason)};
  }
  const sampleInfo = readerSample(day,sample);
  const review = publishedReview(day,sample);
  const built = Date.parse(sample?.publishedBuild);
  const afterMidnight = Number.isFinite(built) && cnDay(built) !== day;
  return {
    day,
    key: plan.key || null,
    ...(['scheduled', 'manual'].includes(plan.status) ? {planStatus: plan.status} : {}),
    guarded,
    ...(guarded && guardReason ? {guardReason} : {}),
    slotStatus: pool?.healthV1?.[day]?.slots?.[plan.key]?.status ?? catalog?.healthV1?.[day]?.slots?.[plan.key]?.status ?? null,
    phases: projectedPhases({...catalog?.healthV1?.[day], ...pool?.healthV1?.[day]}),
    // Valueless IDs make the set diff possible without exposing response data.
    searchable: Array.isArray(searchable) ? [...new Set(searchable.map(String).filter(id => /^\d+$/.test(id)))] : null,
    coverProbe: normalizedProbe(probe),
    ...(sampleInfo ? {readerSample:sampleInfo} : {}),
    ...(review ? {review} : {}),
    ...(afterMidnight ? {outsideDay:true} : {}),
    ...(daily.saved ? {dailySaved:true} : {}),
    ...(daily.replay === 'rebuild' ? {dailyReplay:'rebuild'} : {}),
    ...(['observe','restore-observe','stop'].includes(daily.action) ? {discoveryAction:daily.action} : {}),
    ...(['ok','source-error','limited','unknown'].includes(daily.outcome) ? {discoveryOutcome:daily.outcome} : {}),
    ...(catalog?.exitAudit?.byId ? {exitReconciled:reconcileExits(catalog.exitAudit,searchable,day)} : {}),
    exitAudit: catalog?.exitAudit?.byId ? summarizeExitAudit(catalog.exitAudit) : null,
    exitAuditEvidence: Boolean(catalog?.exitAudit?.byId),
    exitReasons: catalog ? Object.fromEntries(Object.entries(exitReasons || {}).filter(([id, reason]) =>
      /^\d+$/.test(id) && ['below','unavailable'].includes(reason))) : null,
  };
}

export function catalogMovement(previous, current, exitReasons = {}) {
  if (!Array.isArray(previous) || !Array.isArray(current)) return null;
  const from = new Set(previous);
  const to = new Set(current);
  const entered = [...to].filter(id => !from.has(id)).length;
  const exited = [...from].filter(id => !to.has(id));
  const reasons = {below: 0, unavailable: 0, unknown: 0};
  for (const id of exited) reasons[Object.hasOwn(reasons, exitReasons[id]) ? exitReasons[id] : 'unknown']++;
  return {entered, exited: exited.length, net: to.size - from.size, reasons};
}

function expectedForDay(day) {
  // Optional recovery should not be required on either old or healthy days.
  return workflows.flatMap(workflow => plannedSlots(workflow, day)).filter(slot=>slot.task!=='debut-recovery').map(slot => {
    if (slot.slot === '10:23') return {...slot, fallbackFor: day + '/daily/05:23'};
    if (slot.slot === '23:23') return {...slot, fallbackFor: day + '/debut/19:23'};
    return slot;
  });
}

function jobPublication(jobs) {
  const publish = jobs.filter(job => job.name === 'publish' || job.name === 'deploy');
  return publish.at(-1)?.conclusion || null;
}

export function collectActions({repo, branch, from, dir, gh = execFileSync}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '')) throw Error('Set GITHUB_REPOSITORY to owner/repo');
  const call = args => {
    try {
      return gh('gh', args, {encoding:'utf8', stdio:['ignore','pipe','pipe'], maxBuffer:8 * 1024 * 1024});
    } catch (err) {
      // Child-process errors attach API response bodies. Keep failures diagnostic without logging those bodies.
      const status = typeof err.code === 'string' ? err.code : 'exit ' + (err.status ?? 'unknown');
      const http = /HTTP (\d{3})/.exec(err.stderr || '');
      throw Error('GitHub ' + args[0] + ' failed (' + (http ? 'HTTP ' + http[1] : status) + ')');
    }
  };
  const fields = {
    workflow_runs:'{id,event,run_attempt,created_at,conclusion,updated_at}',
    artifacts:'{id,name,expired,workflow_run:{id:.workflow_run.id}}',
    jobs:'{name,conclusion}',
  };
  const api = (endpoint, collection) => {
    const result = call(['api',endpoint,'--paginate','--jq','.'+collection+'[] | '+fields[collection]]);
    return result.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  };
  const latestAudit = api('repos/' + repo + '/actions/artifacts?name=health-audit-latest&per_page=100', 'artifacts')
    .filter(asset => !asset.expired).sort((a,b) => b.id-a.id)[0];
  let history = {};
  if (latestAudit) {
    call(['run', 'download', String(latestAudit.workflow_run.id), '--repo', repo, '--name', 'health-audit-latest', '--dir', dir]);
    history = JSON.parse(fs.readFileSync(path.join(dir, 'audit.json'), 'utf8'));
  }
  const reports = {};
  for (const workflow of workflows) {
    const filters = new URLSearchParams({branch, created: '>=' + from + 'T00:00:00+08:00', per_page: '100'});
    for (const run of api('repos/' + repo + '/actions/workflows/' + workflow + '/runs?' + filters, 'workflow_runs')) {
      const codeRelease = workflow === 'pages.yml' && run.event === 'push';
      if (!codeRelease && !['schedule','workflow_dispatch'].includes(run.event)) continue;
      const expectedName = 'health-run-' + run.id + '-' + run.run_attempt;
      const endpoint = 'repos/' + repo + '/actions/runs/' + run.id;
      const artifacts = api(endpoint + '/artifacts?per_page=100', 'artifacts');
      let captured = null;
      if (artifacts.some(asset => asset.name === expectedName && !asset.expired)) {
        const dest = path.join(dir, expectedName);
        call(['run', 'download', String(run.id), '--repo', repo, '--name', expectedName, '--dir', dest]);
        captured = JSON.parse(fs.readFileSync(path.join(dest, 'health.json'), 'utf8'));
      }
      // A push may publish a verified correction, but cannot replace a scheduled run.
      if (codeRelease && (captured?.planStatus !== 'manual' || !captured.review)) continue;
      const readerStudies = [];
      for (const asset of artifacts.filter(asset => !asset.expired && /^reader-study-\d{4}-\d\d-\d\d-\d{4}-\d+$/.test(asset.name))) {
        const dest = path.join(dir, asset.name);
        call(['run', 'download', String(run.id), '--repo', repo, '--name', asset.name, '--dir', dest]);
        const report = JSON.parse(fs.readFileSync(path.join(dest, 'reader-study.json'), 'utf8'));
        if (Array.isArray(report.samples)) readerStudies.push({
          day: report.day, slot: report.slot, start: report.start, baselineSha256: report.baselineSha256,
          attempts: report.attempts, elapsedMs: report.elapsedMs, reason: report.reason, samples: report.samples,
        });
      }
      const createdDay = cnDay(Date.parse(run.created_at));
      const day = captured?.day ?? createdDay;
      (reports[day] ??= []).push({
        ...captured, key: captured?.key || null, conclusion: run.conclusion,
        publish: jobPublication(api(endpoint + '/attempts/' + run.run_attempt + '/jobs?per_page=100', 'jobs')),
        completedAt: run.updated_at, readerStudies,
      });
    }
  }
  const probes = {};
  try {
    const filters = new URLSearchParams({branch, created: '>=' + from + 'T00:00:00+08:00', per_page: '100'});
    const endpoint = 'repos/' + repo + '/actions/';
    for (const run of api(endpoint + 'workflows/health-audit.yml/runs?' + filters, 'workflow_runs')) {
      if (!run.conclusion || run.id === Number(process.env.GITHUB_RUN_ID)) continue;
      try {
        const name = 'cover-probe-' + run.id + '-' + run.run_attempt;
        if (!api(endpoint + 'runs/' + run.id + '/artifacts?per_page=100', 'artifacts')
          .some(asset => asset.name === name && !asset.expired)) continue;
        const dest = path.join(dir, name);
        call(['run', 'download', String(run.id), '--repo', repo, '--name', name, '--dir', dest]);
        const probe = verifiedCoverProbe(JSON.parse(fs.readFileSync(path.join(dest, 'cover-probe.json'), 'utf8')));
        if (probe && (!probes[probe.day] || probe.measuredAt > probes[probe.day].measuredAt)) probes[probe.day] = probe;
      } catch {
        console.warn('独立封面制品暂不可读。');
      }
    }
  } catch {
    console.warn('独立封面运行记录暂不可读。');
  }
  return {history, reports, probes};
}

export function verifiedCoverProbe(probe) {
  const at = Date.parse(probe?.measuredAt);
  const published = Date.parse(probe?.publication?.publishedAt);
  if (!Number.isFinite(at) || !Number.isFinite(published) || published > at ||
      cnDay(at) !== probe.day || !/^\d+$/.test(String(probe.publication.runId)) ||
      !/^\d+$/.test(String(probe.publication.runAttempt)) || !Array.isArray(probe.cohorts) ||
      probe.cohorts.length !== 2 || !['passed','failed'].includes(probe.status)) return null;
  const cohorts = probe.cohorts.map(row => normalizedProbe({
    tested:row.tested, decoded:row.decoded, firstPassDecoded:row.firstPass,
    failedDomains:Object.fromEntries(Object.entries(row.hosts || {}).map(([host, count]) => [host, count?.failed])),
  }));
  if (cohorts.some(row => !row || row.tested !== 150 || row.firstPassDecoded == null)) return null;
  const categories = ['tls','network','http','timeout','decode','unknown','missing'];
  const diagnostic = probe.backupVerified === true && probe.cohorts.every((row,index) =>
    nonnegativeInteger(row.alternateRecovered) && nonnegativeInteger(row.retryRecovered) &&
    row.alternateRecovered + row.retryRecovered === cohorts[index].decoded - cohorts[index].firstPassDecoded &&
    categories.every(key => nonnegativeInteger(row.firstErrors?.[key])) &&
    categories.reduce((sum,key) => sum + row.firstErrors[key],0) === 150 - cohorts[index].firstPassDecoded);
  const sums = Object.fromEntries(categories.map(key => [key,
    diagnostic ? probe.cohorts.reduce((sum,row) => sum + row.firstErrors[key],0) : null]));
  if (probe.backupVerified === true && !diagnostic) return null;
  if (diagnostic) for (let i = 0; i < cohorts.length; i++) {
    const row = probe.cohorts[i];
    Object.assign(cohorts[i], {
      alternateRecovered:row.alternateRecovered, retryRecovered:row.retryRecovered,
      firstErrors:Object.fromEntries(categories.map(key => [key,row.firstErrors[key]])),
    });
  }
  return {
    day:probe.day, measuredAt:probe.measuredAt, publication:probe.publication, cohorts,
    backupVerified:diagnostic,
    alternateRecovered:diagnostic ? cohorts.reduce((sum,row) => sum + row.alternateRecovered,0) : null,
    retryRecovered:diagnostic ? cohorts.reduce((sum,row) => sum + row.retryRecovered,0) : null,
    ...(diagnostic ? {firstErrors:sums} : {}),
    tested:300, decoded:cohorts[0].decoded + cohorts[1].decoded,
    firstPassDecoded:cohorts[0].firstPassDecoded + cohorts[1].firstPassDecoded,
    status:cohorts.every(row => row.decoded >= 149) ? 'passed' : 'failed',
  };
}

export function auditDays({reports, probes = {}, history = {}, lastDay, limit}) {
  const results = {};
  const metricsForDay = day => {
    const runs = (reports[day] || []).sort((a,b) => a.completedAt.localeCompare(b.completedAt));
    const usable = runs.filter(run => run.planStatus !== 'invalid');
    const phases = Object.assign({}, ...usable.map(run => run.phases));
    const published = usable.filter(run => run.publish === 'success');
    const lastReader = published.findLast(run => run.readerSample?.day === day && !run.outsideDay);
    return {
      runs, phases,
      coverProbe: probes[day] || usable.findLast(run => run.coverProbe)?.coverProbe,
      exitAudit: usable.findLast(run => run.exitAudit &&
        (run.exitAuditEvidence === true || Number(run.exitAudit.verified) > 0))?.exitAudit,
      review: lastReader?.review ?? null,
      readerSample: lastReader?.readerSample,
      exitReconciled: published.findLast(run => run.exitReconciled)?.exitReconciled,
      delivery: dailyDelivery(usable, day),
      discoveryRecovered: usable.some(run => run.discoveryAction === 'restore-observe' &&
        run.publish === 'success' && readerSample(day,run.readerSample)),
      exitReasons: Object.assign({}, ...published.map(run => run.exitReasons)),
      searchable: published.findLast(run => run.searchable)?.searchable,
      readerStudies: usable.flatMap(run => run.readerStudies || []),
    };
  };
  for (let delta = limit - 1; delta >= 0; delta--) {
    const day = new Date(Date.parse(lastDay) - delta * DAY_MS).toISOString().slice(0,10);
    if (history[day]?.status === 'complete' && day !== lastDay) {
      results[day] = history[day];
      continue;
    }
    const {runs, phases, searchable, coverProbe, review, exitAudit, exitReasons, readerStudies, readerSample, exitReconciled, delivery, discoveryRecovered} = metricsForDay(day);
    const movement = catalogMovement(metricsForDay(yesterday(day)).searchable, searchable, exitReasons);
    results[day] = {
      ...summarizeDay({day, expected: expectedForDay(day), runs, phases, metrics: {searchable, coverProbe, review, delivery, requireEvening:day >= '2026-12-19'}}),
      review,
      phases, rejectedRuns: rejectedRunCounts(runs), coverProbe: coverProbe || null, exitAudit: exitAudit || null, movement,
      readerStudy: summarizeStudy(day, readerStudies),
      readerSample, exitReconciled, delivery, discoveryRecovered,
    };
  }
  return results;
}

export function summarizeStudy(day, reports) {
  const validBaseline = row => /^[0-9a-f]{64}$/.test(row.baselineSha256 || '') &&
    !['baseline-missing','baseline-unconfirmed'].includes(row.reason);
  const bySlot = new Map();
  for (const report of reports) {
    if (report.day !== day || !STUDY_SLOTS.includes(report.slot)) continue;
    const prior = bySlot.get(report.slot);
    if (!prior || (!validBaseline(prior) && validBaseline(report))) bySlot.set(report.slot, report);
  }
  if (!bySlot.size) return null;
  const slots = STUDY_SLOTS.filter(slot => bySlot.has(slot)).map(slot => bySlot.get(slot));
  const confirmed = slots.filter(validBaseline);
  const mixedBaseline = new Set(confirmed.map(row => row.baselineSha256)).size > 1;
  const samples = mixedBaseline ? [] : confirmed.flatMap(slot => slot.samples);
  return {
    mixedBaseline,
    missingSlots: STUDY_SLOTS.filter(slot => !bySlot.has(slot)),
    coverage: comparePanel(samples),
    hot: comparePanel(samples.filter(sample => sample.group === 'hot')),
    other: comparePanel(samples.filter(sample => sample.group === 'other')),
    slots: slots.map(({slot, reason, samples, attempts, elapsedMs}) => ({
      slot, valid: samples.filter(sample => Number.isSafeInteger(sample.detail)).length, reason, attempts, elapsedMs,
    })),
  };
}

function snapshot(file, args) {
  const plan = {day: process.env.TX_PLAN_DAY || cnDay(), key: process.env.TX_PLAN_KEY,
    status: process.env.TX_PLAN_STATUS, reason: process.env.TX_PLAN_REASON};
  if (plan.status === 'invalid') {
    fs.writeFileSync(file, JSON.stringify(captureRun({plan})) + '\n');
    return;
  }
  const catalog = readGz(args.catalog || 'catalog.gz');
  const pool = readGz(args.pool || 'debut-pool.json.gz');
  const rawExits = catalog?.exitsV1?.[plan.day] || {};
  const exits = Object.fromEntries(Object.entries(rawExits).map(([id, record]) => [
    id, record?.reason ?? (Number.isFinite(record?.readers) && record.readers < 8000 ? 'below' : null),
  ]));
  const core = readGz(path.join(args['site-dir'] || '_site', 'data', 'catalog-core.json.gz'));
  const trends = readGz(path.join(args['site-dir'] || '_site', 'data', 'trends.json.gz'));
  const searchable = core && trends
    ? core.books.filter(book => (trends.books[book.id]?.[0] ?? book.readers) >= 8000).map(book => book.id)
    : null;
  const optionalJson = name => args[name] && fs.existsSync(args[name]) ? JSON.parse(fs.readFileSync(args[name], 'utf8')) : null;
  fs.writeFileSync(file, JSON.stringify(captureRun({
    plan, catalog, pool, exitReasons: exits, searchable: optionalJson('searchable') ?? searchable, probe: optionalJson('probe'),
    sample: optionalJson('reader-status') ?? (() => {
      try { return JSON.parse(fs.readFileSync(path.join(args['site-dir'] || '_site','data','reader-status.json'),'utf8')); }
      catch { return null; }
    })(),
    daily: {
      saved: process.env.TX_DAILY_SAVED === 'true', replay: process.env.TX_DAILY_REPLAY,
      action: process.env.TX_DISCOVERY_ACTION, outcome: process.env.TX_DISCOVERY_OUTCOME,
    },
    guarded: process.env.TX_GUARDED === 'true',
    guardReason: process.env.TX_GUARD_REASON,
  })) + '\n');
}

export function renderAuditSummary(results) {
  const days = Object.entries(results);
  const lines = ['|业务日|状态|可搜净变化|封面首轮 / 最终解码|历史退出核实 / 补回|原因|', '|---|---|---:|---|---|---|'];
  for (const [day, result] of days) {
    const probe = result.coverProbe;
    const covers = probe ? (probe.firstPassDecoded ?? '未知') + ' / ' + probe.decoded + '（抽测 ' + probe.tested + '）' : '未测';
    const audit = result.exitAudit;
    lines.push('|' + [day, result.status, result.movement?.net ?? '未知', covers,
      audit ? audit.verified + ' / ' + audit.restored : '未知', result.reasons.join(', ')].join('|') + '|');
  }
  const latest = days.at(-1);
  if (!latest) return lines.join('\n') + '\n';
  const [day, result] = latest;
  if (result.coverProbe?.cohorts) {
    const probe = result.coverProbe;
    lines.push('', '### 独立封面抽测', '', '实测时间 ' + probe.measuredAt + '，发布批次 ' + probe.publication.runId + '。');
    for (const [index, batch] of probe.cohorts.entries()) {
      const failed = Object.entries(batch.failedDomains).map(([host, count]) => host + ' ' + count).join('、');
      lines.push('- 第 ' + (index + 1) + ' 组首轮 ' + batch.firstPassDecoded + ' / ' + batch.tested +
        '，最终 ' + batch.decoded + ' / ' + batch.tested + '。' + (failed ? '失败域名 ' + failed + '。' : ''));
    }
  }
  lines.push('', '### ' + day + ' 采集分项', '',
    '|分项|状态|成功页|已用页配额|到期页|剩余页|最老已知（天）|完成分区|停止原因|', '|---|---|---:|---:|---:|---:|---:|---|---|');
  for (const key of phaseKeys) {
    const row = result.phases?.[key];
    if (!row && key === 'deep' && !result.reasons.includes('phase-unreported:deep')) continue;
    const cursor = row?.cursor ? row.cursor.completed + ' / ' + row.cursor.total : '未知';
    lines.push('|' + [key, row?.status ?? '未报告', row?.okPages ?? '未知', row?.attemptedPages ?? '未知',
      row?.duePages ?? '未知', row?.remaining ?? '未知', row?.oldestDays ?? '未知', cursor, row?.reason ?? '未知'].join('|') + '|');
  }
  const rejected = Object.entries(result.rejectedRuns || {}).sort(([a], [b]) => a.localeCompare(b));
  if (rejected.length) lines.push('', '被拒绝的调度记录 ' + rejected.map(([reason, count]) => reason + ' × ' + count).join('、') + '。');
  const exits = result.exitAudit;
  if (exits) lines.push('', '历史退出核验已入队 ' + exits.queued + ' 本，待核实 ' + exits.pending + ' 本，待重试 ' + exits.retry + ' 本。');
  const movement = result.movement;
  if (movement) lines.push('', '新增 ' + movement.entered + ' 本，退出 ' + movement.exited + ' 本。退出原因按低于水线、已确认不可用、未知分别为 ' +
    [movement.reasons.below, movement.reasons.unavailable, movement.reasons.unknown].join(' / ') + ' 本。');
  lines.push('', '### 七天实验当日记录', '');
  if (!result.readerStudy?.slots?.length) lines.push('没有采样制品。实验是否开启须以配置和运行记录为准。');
  else {
    if (result.readerStudy.mixedBaseline) lines.push('当日制品使用了不同基线，停止汇总跨时段比较。', '');
    if (result.readerStudy.missingSlots?.length) lines.push('无制品的时段为 ' + result.readerStudy.missingSlots.join('、') + '。', '');
    lines.push('|计划时段|有效读数|额外尝试|耗时（毫秒）|结果|', '|---|---:|---:|---:|---|');
    for (const {slot, valid, attempts, elapsedMs, reason} of result.readerStudy.slots) {
      lines.push('|' + [slot, valid, attempts ?? '未知', elapsedMs ?? '未知', reason ?? '未知'].join('|') + '|');
    }
  }
  return lines.join('\n') + '\n';
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const args = Object.fromEntries(process.argv.slice(2).map(arg => arg.slice(2).split(/=(.*)/s).slice(0,2)));
  if (args.snapshot) snapshot(args.snapshot, args);
  else {
    const limit = 14;
    const day = args.day || yesterday(cnDay());
    const from = new Date(Date.parse(day) - limit * DAY_MS).toISOString().slice(0, 10);
    let data;
    if (args.input) data = JSON.parse(fs.readFileSync(args.input, 'utf8'));
    else {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'touxian-health-'));
      try {
        data = collectActions({repo: process.env.GITHUB_REPOSITORY, branch: args.branch || 'main', from, dir});
      } finally {
        if (path.dirname(path.resolve(dir)) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith('touxian-health-')) {
          fs.rmSync(dir, {recursive: true, force: true});
        }
      }
    }
    const results = auditDays({...data, lastDay: day, limit});
    fs.writeFileSync(args.out || 'audit.json', JSON.stringify(results, null, 2) + '\n');
    const windows = summarizeStudyWindows(Object.values(data.reports || {}).flat()
      .flatMap(run => run.readerStudies || []));
    const studyLines = windows.flatMap(window => [
      '', '### 七天实验汇总 · ' + window.start,
      window.mixedBaseline ? '实验制品的基线不一致，暂停汇总。' : '达标日 ' + window.qualifiedDays + ' / 7。',
      '|业务日|四时段同书交集|缺制品时段|', '|---|---:|---|',
      ...window.days.map(day => '|' + [day.day, day.matched ?? '未知', day.missingSlots.join('、') || '无'].join('|') + '|'),
      ...(window.enoughEvidence ? [
        '', '|样本|可比书次|在读有变化|榜单与详情可比|两者不同|', '|---|---:|---:|---:|---:|',
        ...Object.entries(window.statistics).map(([group, row]) =>
          '|' + [{all:'全部',hot:'热门',other:'其余'}[group],row.matched,row.changed,row.rankPairs,row.rankDifferent].join('|') + '|'),
      ] : ['', '样本未达到评价时段的条件。']),
    ]);
    const summary = renderAuditSummary(results) + studyLines.join('\n') + '\n';
    if (windows.length) fs.writeFileSync('study-summary.json', JSON.stringify(windows, null, 2) + '\n');
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    console.log(summary);
  }
}
