import json
import re
import unittest
from pathlib import Path

from scripts.startup_html import startup_html


class StartupPage(unittest.TestCase):
    def test_safe_first_page_and_module_urls(self):
        root = Path(__file__).resolve().parents[2]
        boot = dict.fromkeys(('updated', 'dataVer', 'subVers', 'introChunks',
                              'coverage', 'latestDate', 'prevDate', 'dates', 'stats'))
        boot['books'] = [{'id': str(10**18+i), 'title': '</script><img onerror="x">'}
                         for i in range(35)]
        html = startup_html((root / 'index.html').read_text('utf-8'), boot, root / 'assets')
        data = re.search(r'id="firstPage">(.*?)</script>', html, re.DOTALL).group(1)
        self.assertNotIn('<', data)
        self.assertEqual(json.loads(data)['books'], boot['books'][:30])
        urls = re.findall(r'rel="modulepreload" href="([^"]+)"', html)
        self.assertEqual(len(set(urls)), len(urls))
        self.assertIn('./assets/shelf-sync.js', urls)
        self.assertIn(re.search(r"import\('(\./assets/reader\.js[^']*)'\)", html).group(1), urls)
        self.assertTrue(all(url.startswith('./assets/') for url in urls))
