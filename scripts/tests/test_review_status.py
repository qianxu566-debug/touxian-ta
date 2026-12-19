import ast
import unittest
from pathlib import Path

from scripts.reader_delta import is_reader_count


# prepare.py runs a full site build when imported. Exercise only the pure status helpers.
source = Path(__file__).resolve().parents[1] / 'prepare.py'
tree = ast.parse(source.read_text(encoding='utf8'))
tree.body = [node for node in tree.body if isinstance(node, ast.FunctionDef)
             and node.name in {'public_flat_review', 'review_summary', 'visible_flats', 'verify_reviewed_counts'}]
exec(compile(tree, str(source), 'exec'))


class ReviewStatus(unittest.TestCase):
    def test_only_current_summary_fields_are_public(self):
        day = '2026-12-19'
        def stage(ids):
            return dict(day=day, checked=len(ids), eligible=len(ids), changed=0,
                        failed=0, reason='complete', originals=dict.fromkeys(ids))
        snapshot = dict(flatReview=stage('abcd'), eveningReview=stage('ab'), fallbackReview=stage('c'))
        public, checked = review_summary(snapshot, day)
        self.assertEqual(set(public), set(snapshot))
        self.assertNotIn('originals', str(public))
        self.assertEqual(checked, set('abc'))
        self.assertEqual(review_summary(snapshot, '2026-12-20'), ({}, set()))
        books = [{'id': b} for b in 'abcde']
        trends = {b: [100, 0]+[None]*7+['detail_pair'] for b in 'abcdef'}
        trends['e'][1] = 2
        self.assertEqual(visible_flats(books, trends, checked),
                         {'flatVisible': 4, 'flatVerifiedVisible': 3})

    def test_old_total_or_delta_cannot_replace_a_correction(self):
        today = {'x': (14173, None)}
        yesterday = {'x': (13575, None)}
        rows = {'x': [14173, 598] + [None]*7 + ['detail_pair']}
        verify_reviewed_counts({'x'}, rows, today, yesterday)
        for bad in [(13575, 0), (14173, 0)]:
            rows['x'][:2] = bad
            with self.assertRaises(ValueError):
                verify_reviewed_counts({'x'}, rows, today, yesterday)
