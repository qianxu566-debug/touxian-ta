import test from 'node:test';
import assert from 'node:assert/strict';
import {STUDY_SLOTS} from '../reader-study.mjs';
import {summarizeStudyWindows} from '../study-report.mjs';

test('seven-day report requires five days with fifty books common to all four slots', () => {
  const start = '2026-12-16';
  const rows = Array.from({length: 6}, (_, offset) => {
    const day = '2026-12-' + (16 + offset);
    return STUDY_SLOTS.map((slot, index) => ({
      start, day, slot, baselineSha256: 'a'.repeat(64),
      samples: Array.from({length: 50}, (_, id) => ({
        id: String(id + (offset === 5 ? index : 0)), day, slot, detail: id,
        at: Date.parse(day + 'T' + slot + ':00+08:00'),
      })),
    }));
  }).flat();
  const [result] = summarizeStudyWindows(rows);
  assert.equal(result.days.length, 7);
  assert.equal(result.qualifiedDays, 5);
  assert.equal(result.days[5].matched, 47);
  assert.equal(result.days[6].matched, null);
  assert.equal(result.enoughEvidence, true);
  rows[0].baselineSha256 = 'b'.repeat(64);
  const [mixed] = summarizeStudyWindows(rows);
  assert.equal(mixed.mixedBaseline, true);
  assert.equal(mixed.enoughEvidence, false);
});
