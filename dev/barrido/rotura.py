"""¿ShieldX rompe esta página? Carga la URL sin y con ShieldX (headless) y
compara enlaces internos y texto visibles; lista las peticiones que ShieldX
bloqueó (net::ERR_BLOCKED_BY_CLIENT) agrupadas por host.

Uso: python dev/barrido/rotura.py URL
"""
import asyncio, glob, os, sys, tempfile
from collections import Counter
from urllib.parse import urlparse
from playwright.async_api import async_playwright

UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36')
MEDIR = """() => { const S = location.hostname.split('.').slice(-2).join('.');
  const vis = e => e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true});
  const enl = [...document.querySelectorAll('a[href]')].filter(a => { try { return new URL(a.href).hostname.endsWith(S) && vis(a); } catch (_) { return false; } });
  return { enlaces: enl.length, texto: document.body.innerText.length, titulo: document.title.slice(0, 80),
           ov: getComputedStyle(document.documentElement).overflowY + '/' + getComputedStyle(document.body).overflowY }; }"""


async def cargar(p, chrome, url, ext):
    args = ['--headless=new'] + ([f'--disable-extensions-except={ext}', f'--load-extension={ext}'] if ext else ['--disable-extensions'])
    ctx = await p.chromium.launch_persistent_context(tempfile.mkdtemp(prefix='sxR'), executable_path=chrome, headless=True,
        user_agent=UA, viewport={'width': 1366, 'height': 900}, locale='es-ES', args=args)
    await asyncio.sleep(2)
    bloq = Counter()
    pg = await ctx.new_page()
    pg.on('requestfailed', lambda r: bloq.update([urlparse(r.url).hostname + ' ' + r.resource_type])
          if 'BLOCKED_BY_CLIENT' in (r.failure or '') else None)
    await pg.goto(url, wait_until='domcontentloaded', timeout=40000)
    try: await pg.wait_for_load_state('load', timeout=20000)
    except Exception: pass
    for _ in range(6):
        await pg.evaluate('window.scrollBy(0, innerHeight)'); await asyncio.sleep(0.8)
    await asyncio.sleep(6)
    m = await pg.evaluate(MEDIR)
    await ctx.close()
    return m, bloq


async def main(url, ext=r'C:\Users\escri\ShieldX\extension'):
    chrome = sorted(glob.glob(os.path.join(os.environ['LOCALAPPDATA'], 'ms-playwright', 'chromium-*', 'chrome-win64', 'chrome.exe')))[-1]
    async with async_playwright() as p:
        a, _ = await cargar(p, chrome, url, None)
        b, bloq = await cargar(p, chrome, url, ext)
    print('sin ShieldX:', a)
    print('con ShieldX:', b)
    print('bloqueado por ShieldX:')
    for h, n in bloq.most_common(40):
        print(f'  {n:3} {h}')

asyncio.run(main(*sys.argv[1:3]))
