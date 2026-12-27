"""Build a self-contained public home page. Only catalog data changes at runtime."""
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

FRONTEND = Path(__file__).resolve().parent / 'frontend'


def esbuild_path():
    override = os.environ.get('ESBUILD_BINARY_PATH')
    if override:
        return Path(override)
    if os.getenv('GITHUB_ACTIONS') == 'true':
        subprocess.run(['npm', 'ci', '--ignore-scripts', '--include=optional', '--no-fund', '--no-audit'],
                       cwd=FRONTEND, check=True, timeout=120)
    binary = 'esbuild.exe' if os.name == 'nt' else 'bin/esbuild'
    return next((FRONTEND / 'node_modules' / '@esbuild').glob('*/' + binary), None)


def bundle_page(template, assets, binary):
    def compile_source(source, *flags):
        return subprocess.run(
            [str(binary), '--minify', '--charset=utf8', '--target=chrome89', *flags],
            cwd=Path(assets).resolve().parent, input=source, encoding='utf-8',
            check=True, stdout=subprocess.PIPE, timeout=45,
        ).stdout

    css = (Path(assets) / 'site.css').read_text(encoding='utf-8')
    css = re.sub(r'url\(([\w-]+\.webp)\)', r'url(./assets/\1)', css)
    css = compile_source(css, '--loader=css')
    main = re.search(r'<script type="module">(.+?)</script>', template, re.DOTALL)
    js = compile_source(main[1], '--loader=js', '--bundle', '--format=esm')
    if '</script' in js.lower() or '</style' in css.lower():
        raise ValueError('Unsafe inline content')
    template = template[:main.start(1)] + js + template[main.end(1):]
    styles = '<meta name="touxian-shell" content="1">\n<style>' + css + '</style>'
    template, count = re.subn(r'<link rel="stylesheet" href="\./assets/site\.css[^>]*>',
                              lambda _: styles, template)
    if count != 1:
        raise ValueError('Expected a single site stylesheet')
    return template.replace('<html lang="zh-CN">', '<html lang="zh-CN" class="styled">')


def startup_html(template, boot):
    preview = {k: boot[k] for k in (
        'updated', 'dataVer', 'subVers', 'introChunks', 'coverage',
        'latestDate', 'prevDate', 'dates', 'stats',
    )}
    for key in ('debutPublication', 'coreBookCount'):
        if key in boot:
            preview[key] = boot[key]
    preview['books'] = boot['books'][:30]
    # Titles and blurbs are untrusted even inside a non-executable script tag.
    data = json.dumps(preview, ensure_ascii=False, separators=(',', ':')).replace('<', r'\u003c')
    marker = '<script type="application/json" id="firstPage">null</script>'
    if template.count(marker) != 1:
        raise ValueError('Missing first page placeholder')
    return template.replace(marker, marker.replace('null', data))


def write_startup(out, boot):
    template = Path('index.html').read_text(encoding='utf-8')
    binary = esbuild_path()
    if binary:
        template = bundle_page(template, 'assets', binary)
        shutil.copyfile(FRONTEND / 'sw.js', out / 'sw.js')
    elif os.getenv('GITHUB_ACTIONS') == 'true':
        raise RuntimeError('Missing esbuild binary in production')
    # Local fixtures can still exercise the unbundled source without npm.
    (out / 'index.html').write_text(startup_html(template, boot), encoding='utf-8')
