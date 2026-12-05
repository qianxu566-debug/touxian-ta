import assert from 'node:assert/strict';
import test from 'node:test';
import { renderDetailMarkup } from '../../assets/detail.js';

function baseCtx(overrides = {}) {
  return {
    book: {
      id: '7123456789',
      title: '测试长篇小说',
      author: '测试作者',
      channel: '男频',
      primary: ['玄幻'],
      tags: ['系统'],
      words: 240000,
      status: '连载中',
      readers: 12000,
      intro: '',
    },
    id: '7123456789',
    saved: false,
    coverUrl: '',
    trendObj: null,
    trendsPayload: { latestDate: '2026-12-05', dates: [] },
    radarPayload: { badges: {}, cats: [] },
    startDate: '2026-11-20',
    coreReady: true,
    pool: [],
    ...overrides,
  };
}

test('renderDetailMarkup renders full intro when available', () => {
  const html = renderDetailMarkup(baseCtx({
    book: {
      ...baseCtx().book,
      intro: '第一段引子｜爽点\n第二段正文完整简介内容。',
    },
    introPreview: '截断预览…',
    introLoading: true,
  }));
  assert.match(html, /class="dIntroBody"/);
  assert.match(html, /第二段正文完整简介内容。/);
  assert.doesNotMatch(html, /截断预览/);
  assert.doesNotMatch(html, /dIntroStatus/);
  assert.doesNotMatch(html, /dIntroMissing/);
});

test('renderDetailMarkup shows preview plus loading status while full intro loads', () => {
  const html = renderDetailMarkup(baseCtx({
    introPreview: '【钩子】这是前112字预览…',
    introLoading: true,
  }));
  assert.match(html, /class="dIntroBody"/);
  assert.match(html, /【钩子】这是前112字预览…/);
  assert.match(html, /正在加载完整简介…/);
  assert.doesNotMatch(html, /dIntroMissing/);
});

test('renderDetailMarkup shows loading status instead of missing flash when preview is absent', () => {
  const html = renderDetailMarkup(baseCtx({
    introPreview: '',
    introLoading: true,
  }));
  assert.match(html, /dIntroStatusSolo/);
  assert.match(html, /正在加载作品简介…/);
  assert.doesNotMatch(html, /dIntroMissing/);
});

test('renderDetailMarkup shows missing notice only after intro loading completes empty', () => {
  const html = renderDetailMarkup(baseCtx({
    introPreview: '',
    introLoading: false,
  }));
  assert.match(html, /class="dIntroMissing"/);
  assert.doesNotMatch(html, /dIntroStatus/);
});
