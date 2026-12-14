import unittest
from scripts.cover_candidates import backup_url

class CoverTests(unittest.TestCase):
    def test_alternate(self):
        main='https://a.byteimg.com/a?x-expires=20'
        alt='https://b.fqnovelpic.com/a?x-expires=13'
        self.assertEqual(backup_url([{'coverUrl':main,'freshCoverUrl':main+'0'}, {'coverUrl':alt}],main,10),alt)
        for u in [main, alt[:-1]+'0', 'https://fanqiesdkpic.com/a', 'https://fakebyteimg.com/a']:
            self.assertEqual(backup_url([{'coverUrl':u}],main,10),'')

