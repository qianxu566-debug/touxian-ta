import json
import re
import unittest
from pathlib import Path

from scripts.startup_html import startup_html, bundle_page, esbuild_path


class StartupPage(unittest.TestCase):
    def test_safe_first_page(self):
        root = Path(__file__).resolve().parents[2]
        boot = dict.fromkeys(('updated', 'dataVer', 'subVers', 'introChunks',
                              'coverage', 'latestDate', 'prevDate', 'dates', 'stats'))
        boot['books'] = [{'id': str(10**18+i), 'title': '</script><img onerror="x">'}
                         for i in range(35)]
        html = startup_html((root / 'index.html').read_text('utf-8'), boot)
        data = re.search(r'id="firstPage">(.*?)</script>', html, re.DOTALL).group(1)
        self.assertNotIn('<', data)
        self.assertEqual(json.loads(data)['books'], boot['books'][:30])

    def test_public_page_has_no_external_startup_dependencies(self):
        binary = esbuild_path()
        if not binary:
            self.skipTest('Run npm ci in scripts/frontend or set ESBUILD_BINARY_PATH')
        root = Path(__file__).resolve().parents[2]
        page = bundle_page((root / 'index.html').read_text('utf-8'), root / 'assets', binary)
        self.assertIn('<meta name="touxian-shell" content="1">', page)
        self.assertIn('class="styled"', page)
        self.assertIn('./assets/search-720.webp', page)
        self.assertNotIn('rel="stylesheet"', page)
        self.assertNotIn('modulepreload', page)
        self.assertNotRegex(page, r"""from\s*['"]\./assets/""")
        self.assertNotRegex(page, r"""<script[^>]+src=['"]\./""")
        self.assertIn('serviceWorker.register', page)
