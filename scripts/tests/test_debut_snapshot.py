import gzip
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts.debut_snapshot import load_debut_snapshot, RELEASE_URL


class SnapshotTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'debut-pool.json.gz'
        self.pool = {'books': {'123': {'state': 'debut'}}, 'healthV1': {'2027-01-01': {}}}
        self.blob = gzip.compress(json.dumps(self.pool).encode())

    @patch('scripts.debut_snapshot.urlopen')
    def test_local_and_actions_never_download(self, fetch):
        self.assertEqual(load_debut_snapshot(self.path), {})
        with self.assertRaises(ValueError):
            load_debut_snapshot(self.path, actions=True)
        self.path.write_bytes(self.blob)
        self.assertEqual(load_debut_snapshot(self.path, actions=True), self.pool)
        self.assertEqual(load_debut_snapshot(self.path, pages=True), self.pool)
        fetch.assert_not_called()

    @patch('scripts.debut_snapshot.time.sleep')
    @patch('scripts.debut_snapshot.urlopen')
    def test_pages_recovers_without_writing_raw_data(self, fetch, sleep):
        fetch.side_effect = [TimeoutError(), io.BytesIO(self.blob)]
        self.assertEqual(load_debut_snapshot(self.path, pages=True), self.pool)
        self.assertEqual(fetch.call_args.args[0].full_url, RELEASE_URL)
        self.assertFalse(self.path.exists())
        sleep.assert_called_once()

    @patch('scripts.debut_snapshot.time.sleep')
    @patch('scripts.debut_snapshot.urlopen')
    def test_pages_cannot_deploy_empty_or_preview_pool(self, fetch, sleep):
        fetch.side_effect = [io.BytesIO(b'<html>'), io.BytesIO(gzip.compress(b'{"books":{}}')),
                             io.BytesIO(gzip.compress(b'{"books":[[1,2]]}'))]
        with self.assertRaises(RuntimeError):
            load_debut_snapshot(self.path, pages=True)
        self.assertEqual(fetch.call_count, 3)
        self.path.write_bytes(self.blob[:12])
        with self.assertRaises(ValueError):
            load_debut_snapshot(self.path, pages=True)
