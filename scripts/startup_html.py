"""Embed one page of the public catalog and preload the exact module URLs."""
import json
import re
from pathlib import Path


def startup_html(template, boot, assets):
    # Only follow our local, static ES module imports. Keep query strings because
    # the browser keys its module map by the whole URL, including the version.
    urls = {}

    def visit(source):
        for path in re.findall(r"""^import\s+[^;]+?\s+from\s+['"]\./(?:assets/)?([\w-]+\.js(?:\?v=\d+)?)['"]""",
                               source, re.MULTILINE):
            if path in urls:
                continue
            urls[path] = None
            visit((Path(assets) / path.split('?')[0]).read_text(encoding='utf-8'))

    visit(template)
    links = '\n'.join(f'<link rel="modulepreload" href="./assets/{url}">' for url in urls)
    preview = {k: boot[k] for k in (
        'updated', 'dataVer', 'subVers', 'introChunks', 'coverage',
        'latestDate', 'prevDate', 'dates', 'stats',
    )}
    preview['books'] = boot['books'][:30]
    # Titles and blurbs are untrusted even inside a non-executable script tag.
    data = json.dumps(preview, ensure_ascii=False, separators=(',', ':')).replace('<', r'\u003c')
    marker = '<script type="application/json" id="firstPage">null</script>'
    return template.replace('<!-- startup-modules -->', links).replace(marker, marker.replace('null', data))
