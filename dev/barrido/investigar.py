"""Carga una URL con ShieldX (headless) y explica por qué se ocultó un elemento.

Uso: python dev/barrido/investigar.py URL "selector CSS del contenedor"
Dice, para el contenedor y sus antepasados: atributos data-sx*, qué selectores
STRONG/WEAK de content.js casan, y el texto/enlaces que contiene.
"""
import asyncio, glob, os, re, sys, tempfile
from playwright.async_api import async_playwright

AQUI = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(AQUI))
UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36')


def selectores():
    s = open(os.path.join(REPO, 'content.js'), encoding='utf-8').read()
    out = {}
    for nombre in ('STRONG_SELECTORS', 'WEAK_SELECTORS'):
        i = s.index('const ' + nombre)
        j = s.index('];', i)
        out[nombre] = re.findall(r"'((?:[^'\\]|\\.)*)'", s[i:j])
    return out


JS = r"""
([sel, sels]) => {
  const res = [];
  const nodos = [...document.querySelectorAll(sel)];
  for (const n of nodos.slice(0, 3)) {
    let x = n;
    const cadena = [];
    for (let i = 0; x && x !== document.body && i < 8; i++, x = x.parentElement) {
      const casa = [];
      for (const [grupo, lista] of Object.entries(sels)) for (const s of lista) { try { if (x.matches(s)) casa.push(grupo[0] + ':' + s); } catch (_) {} }
      const attrs = [...x.attributes].filter(a => /^data-sx|^aria-label$|^data-(ad|testid|component)/.test(a.name)).map(a => a.name + '=' + a.value.slice(0, 30));
      cadena.push(x.tagName.toLowerCase() + (x.id ? '#' + x.id : '') + '.' + String(x.className).slice(0, 60) +
        ' disp=' + getComputedStyle(x).display + ' ' + attrs.join(' ') + (casa.length ? ' CASA ' + casa.join(' | ') : ''));
    }
    res.push(cadena);
  }
  return { n: nodos.length, res };
}
"""


async def main(url, sel):
    ext = r'C:\Users\escri\ShieldX\extension'
    chrome = sorted(glob.glob(os.path.join(os.environ['LOCALAPPDATA'], 'ms-playwright', 'chromium-*', 'chrome-win64', 'chrome.exe')))[-1]
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context(tempfile.mkdtemp(prefix='sxI'), executable_path=chrome,
            headless=True, user_agent=UA, viewport={'width': 1366, 'height': 900}, locale='es-ES',
            args=['--headless=new', f'--disable-extensions-except={ext}', f'--load-extension={ext}'])
        await asyncio.sleep(2)
        pg = await ctx.new_page()
        await pg.goto(url, wait_until='domcontentloaded', timeout=40000)
        try: await pg.wait_for_load_state('load', timeout=20000)
        except Exception: pass
        for _ in range(6):
            await pg.evaluate('window.scrollBy(0, innerHeight)'); await asyncio.sleep(0.8)
        await asyncio.sleep(8)
        r = await pg.evaluate(JS, [sel, selectores()])
        print('nodos:', r['n'])
        for cadena in r['res']:
            print('---')
            for l in cadena: print('  ', l[:300])
        await ctx.close()

asyncio.run(main(sys.argv[1], sys.argv[2]))
