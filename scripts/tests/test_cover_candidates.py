import unittest
from scripts.cover_candidates import backup_url

class CoverTests(unittest.TestCase):
    def test_alternate(self):
        main='https://a.byteimg.com/a?x-expires=20'
        alt='https://b.fqnovelpic.com/a?x-expires=13'
        self.assertEqual(backup_url([{'coverUrl':main,'freshCoverUrl':main+'0'}, {'coverUrl':alt}],main,10),alt)
        for u in [main, alt[:-1]+'0', 'https://fanqiesdkpic.com/a', 'https://fakebyteimg.com/a']:
            self.assertEqual(backup_url([{'coverUrl':u}],main,10),'')

    def test_new_alternate_is_same_asset_cross_host_and_unexpired(self):
        main = 'https://a.byteimg.com/a~size?x-expires=20'
        alt = 'https://b.fqnovelpic.com/a~format?x-expires=18'
        self.assertEqual(backup_url([{'alternateCoverUrl': alt}], main, 10), alt)
        for url in (alt.replace('/a~', '/b~'), alt.replace('18', '10'),
                    alt.replace('b.fqnovelpic.com', 'fakebyteimg.com'),
                    alt.replace('://', '://user@'),
                    alt.replace('b.fqnovelpic.com', 'a.byteimg.com')):
            self.assertEqual(backup_url([{'alternateCoverUrl': url}], main, 10), '')
