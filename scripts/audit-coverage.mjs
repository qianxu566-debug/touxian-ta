import fs from 'node:fs';
import { MIN_READERS, readGzJson } from './lib.mjs';

const [samplePath, rawPath, corePath, outputPath] = process.argv.slice(2);
if (!outputPath) throw new Error('Usage: node scripts/audit-coverage.mjs sample.json catalog.gz catalog-core.json.gz report.csv');
const raw = readGzJson(rawPath);
const core = readGzJson(corePath);
const rawIds = new Set(raw.books.map((book) => String(book.id)));
const coreIds = new Set(core.books.map((book) => String(book.id)));
const fields = ['id', 'title', 'source', 'group', 'verifiedAt', 'readers', 'visible', 'raw', 'core', 'result'];
const sample = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
const totals = {};
const seen = new Set();
const quote = (value) => '"' + String(value ?? '').replaceAll('"', '""') + '"';
const lines = [fields.join(',')];
for (const item of sample) {
  const { id, readers, visible, group = 'ungrouped' } = item;
  if (typeof id !== 'string' || !/^\d+$/.test(id) || seen.has(id)) throw new Error(`Invalid or duplicate sample ID: ${id}`);
  seen.add(id);
  const inRaw = rawIds.has(id);
  const inCore = coreIds.has(id);
  let result = 'unverified';
  if (visible === false) result = 'officially-unavailable';
  else if (visible === true && Number.isSafeInteger(readers)) {
    if (readers < MIN_READERS) result = 'below-threshold';
    else if (inCore) result = 'searchable';
    else if (inRaw) result = 'missing-from-search';
    else result = 'missing-from-catalog';
  }
  const buckets = (totals[group] ??= {});
  buckets[result] = (buckets[result] ?? 0) + 1;
  const row = { ...item, group, raw: inRaw, core: inCore, result };
  lines.push(fields.map((field) => quote(row[field])).join(','));
}
fs.writeFileSync(outputPath, '\uFEFF' + lines.join('\r\n') + '\r\n');
console.log(JSON.stringify({ raw: raw.updated, core: core.updated, sample: seen.size, totals }, null, 2));
