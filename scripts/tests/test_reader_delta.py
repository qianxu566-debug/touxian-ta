import unittest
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
