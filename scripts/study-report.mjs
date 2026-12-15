import {comparePanel, STUDY_SLOTS} from './reader-study.mjs';

const requiredDays = 5;
const requiredBooks = 50;

export function summarizeStudyWindows(reports) {
  const windows = new Map();
  for (const report of reports) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(report.start || '') ||
        !/^\d{4}-\d{2}-\d{2}$/.test(report.day || '') ||
        !/^[0-9a-f]{64}$/.test(report.baselineSha256 || '') ||
        !Array.isArray(report.samples) || !STUDY_SLOTS.includes(report.slot) ||
        ['baseline-missing','baseline-unconfirmed'].includes(report.reason)) continue;
    const offset = (Date.parse(report.day) - Date.parse(report.start)) / 86400000;
    if (!Number.isInteger(offset) || offset < 0 || offset >= 7) continue;
    if (!windows.has(report.start)) windows.set(report.start, []);
    windows.get(report.start).push(report);
  }

  return [...windows].sort(([a], [b]) => a.localeCompare(b)).map(([start, rows]) => {
    const mixedBaseline = new Set(rows.map(row => row.baselineSha256)).size !== 1;
    const comparableSamples = [];
    const days = Array.from({length: 7}, (_, offset) => {
      const day = new Date(Date.parse(start) + offset * 86400000).toISOString().slice(0, 10);
      const slots = new Map();
      for (const row of rows) {
        if (row.day !== day || slots.has(row.slot)) continue;
        slots.set(row.slot, row.samples.filter(sample => sample.day === day && sample.slot === row.slot));
      }
      const missingSlots = STUDY_SLOTS.filter(slot => !slots.has(slot));
      const samples = [...slots.values()].flat();
      const matched = mixedBaseline || missingSlots.length ? null : comparePanel(samples).matched;
      if (matched !== null && matched >= requiredBooks) comparableSamples.push(...samples);
      return {day, missingSlots, matched, qualified: matched !== null && matched >= requiredBooks};
    });
    const qualifiedDays = days.filter(day => day.qualified).length;
    return {
      start, mixedBaseline, days, qualifiedDays, enoughEvidence: qualifiedDays >= requiredDays,
      statistics: {
        all:comparePanel(comparableSamples),
        hot:comparePanel(comparableSamples.filter(sample => sample.group === 'hot')),
        other:comparePanel(comparableSamples.filter(sample => sample.group === 'other')),
      },
    };
  });
}
