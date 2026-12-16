import unittest
from scripts.reader_delta import reason_counts


class ReasonCountsTests(unittest.TestCase):
    def test_report_uses_one_evidence_category_per_book(self):
        ids = list('abcdefg')
        states = ['detail_pair', 'no_today', 'no_yesterday', 'pending',
                  'unverified_yesterday', 'unverified_source']
        rows = {key: [None] * 9 + [reason] for key, reason in zip(ids, states)}
        self.assertEqual(reason_counts(ids, rows, True), dict(detail_pair=1, no_today=1,
            no_yesterday=1, pending=2, unverified_source=1, unknown=1))
        self.assertEqual(reason_counts(ids, rows, False), {})

from scripts.reader_delta import daily_delta

class ReaderDelta(unittest.TestCase):
    def test_gap(self):
        self.assertEqual(daily_delta(10, 7,'2026-12-03','2026-12-01','rank','rank',False),(None,None,'no_yesterday'))
    def test_precision(self):
        check=lambda n,p,a='detail',b='detail',pending=False: daily_delta(n,p,'2026-12-14','2026-12-13',a,b,pending)
        self.assertEqual(check(3929003,4050000,'detail','rank'),(None,None,'unverified_source'))
        self.assertEqual(check(4050000,4050000),(0,0.0,'detail_pair'))
        self.assertEqual(check(100,0),(100,None,'detail_pair'))
        self.assertEqual(check(110,100,'detail','unknown'),(None,None,'unverified_source'))
        self.assertEqual(check(100,100,'rank','rank'),(None,None,'unverified_source'))
        self.assertEqual(check(100,100,'unknown','unknown'),(None,None,'unverified_source'))
        self.assertEqual(check(100,100,pending=True),(None,None,'pending'))

    def test_debut_current_day_evidence(self):
        from scripts.reader_delta import debut_daily_delta
        rows = {'2026-12-03': (4050000, None), '2026-12-01': (4050000, None)}
        sources = {day: 'detail' for day in rows}
        self.assertEqual(debut_daily_delta(rows, sources, set(), '2026-12-03'), (None, None, 'no_yesterday'))
        self.assertEqual(debut_daily_delta(rows, sources, set(), '2026-12-04'), (None, None, 'no_today'))
        rows['2026-12-02'] = (4050000, None)
        self.assertEqual(debut_daily_delta(rows, sources, set(), '2026-12-03'), (None, None, 'unverified_source'))
        sources['2026-12-02'] = 'detail'
        self.assertEqual(debut_daily_delta(rows, sources, {'2026-12-02'}, '2026-12-03'), (None, None, 'pending'))
        self.assertEqual(debut_daily_delta(rows, sources, set(), '2026-12-03'), (0, 0.0, 'detail_pair'))
        rows['2026-12-02'] = (0, None)
        self.assertEqual(debut_daily_delta(rows, sources, set(), '2026-12-03'), (4050000, None, 'detail_pair'))

    def test_invalid_detail_count(self):
        for invalid in (False, -1, 2 ** 53, '12000'):
            with self.subTest(count=invalid):
                self.assertEqual(daily_delta(invalid, 100, '2026-12-14', '2026-12-13',
                                             'detail', 'detail', False)[0], None)
