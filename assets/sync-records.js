const bookId = /^[0-9]{1,32}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bookFields = ['fatten', 'fattenMode', 'fattenTargetWords', 'fattenTargetDate', 'addedAt'];
const changeFields = ['opId', 'baseVersion', 'key', 'value'];

export function normalizeRuleKey(text) {
  return text.trim().normalize('NFKC').toLowerCase();
}

function exactObject(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function wordCount(value) {
  return Number.isInteger(value) && value >= 50000 && value <= 10000000;
}

function recordKind(key) {
  if (key === 'pref:defaultFattenWords') return 'pref';
  if (key.startsWith('shelf:') && bookId.test(key.slice(6))) return 'shelf';
  if (key.startsWith('block:book:') && bookId.test(key.slice(11))) return 'block_book';
  for (const [prefix, kind] of [['block:tag:', 'block_tag'], ['block:keyword:', 'block_keyword']]) {
    if (!key.startsWith(prefix)) continue;
    const rule = key.slice(prefix.length);
    if (rule.length > 0 && rule.length <= 220 && normalizeRuleKey(rule) === rule) return kind;
  }
  return null;
}

export function validateSyncChange(change) {
  if (!exactObject(change, changeFields) || typeof change.opId !== 'string' || !uuid.test(change.opId)
      || !Number.isSafeInteger(change.baseVersion) || change.baseVersion < 0 || typeof change.key !== 'string') return null;
  const kind = recordKind(change.key);
  if (!kind) return null;
  const value = change.value;
  if (value === null) return { ...change, kind };
  if (kind === 'pref' && wordCount(value)) return { ...change, kind };
  if (kind === 'block_book' && value === true) return { ...change, kind };
  if ((kind === 'block_tag' || kind === 'block_keyword') && typeof value === 'string' && value.length <= 220
      && change.key === (kind === 'block_tag' ? 'block:tag:' : 'block:keyword:') + normalizeRuleKey(value)) return { ...change, kind };
  if (kind !== 'shelf' || !exactObject(value, bookFields) || typeof value.fatten !== 'boolean'
      || !['words', 'date', 'completed'].includes(value.fattenMode)
      || (value.fattenTargetWords !== null && !wordCount(value.fattenTargetWords))
      || typeof value.fattenTargetDate !== 'string' || !/^(?:\d{4}-\d{2}-\d{2})?$/.test(value.fattenTargetDate)
      || typeof value.addedAt !== 'string' || value.addedAt.length > 35 || !Number.isFinite(Date.parse(value.addedAt))) return null;
  return { ...change, kind, value: Object.fromEntries(bookFields.map(key => [key, value[key]])) };
}

export function projectShelfRecords(shelf) {
  const records = {};
  for (const [id, item] of Object.entries(shelf.items ?? {})) {
    records['shelf:' + id] = Object.fromEntries(bookFields.map(key => [key, item[key]]));
  }
  for (const id of Object.keys(shelf.blocks?.books ?? {})) records['block:book:' + id] = true;
  for (const tag of shelf.blocks?.tags ?? []) records['block:tag:' + normalizeRuleKey(tag)] = tag;
  for (const keyword of shelf.blocks?.keywords ?? []) records['block:keyword:' + normalizeRuleKey(keyword)] = keyword;
  if (shelf.prefs?.defaultFattenWords !== undefined) records['pref:defaultFattenWords'] = shelf.prefs.defaultFattenWords;
  return records;
}
