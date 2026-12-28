"""Descargas de verdad en un Chromium limpio, con y sin ShieldX.

Pulsa cada caso de dev/fixture/descargas.html y mira qué archivos llegan a la
carpeta. Necesita `node dev/serve.mjs` en marcha.
Uso: python dev/e2e_descargas.py [--sin]
"""
import asyncio, glob, json, os, sys, tempfile
from playwright.async_api import async_playwright

EXT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

async def main(sin):
    chrome = sorted(glob.glob(os.path.join(os.environ['LOCALAPPDATA'], 'ms-playwright', 'chromium-*', 'chrome-win64', 'chrome.exe')))[-1]
    perfil, baja = tempfile.mkdtemp(prefix='sxD'), tempfile.mkdtemp(prefix='sxDl')
    os.makedirs(os.path.join(perfil, 'Default'))
    with open(os.path.join(perfil, 'Default', 'Preferences'), 'w') as f:
        json.dump({'download': {'default_directory': baja, 'prompt_for_download': False},
                   'profile': {'default_content_setting_values': {'automatic_downloads': 1}}}, f)
    args = ['--headless=new'] + (['--disable-extensions'] if sin else [f'--disable-extensions-except={EXT}', f'--load-extension={EXT}'])
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context(perfil, executable_path=chrome, headless=True, args=args, accept_downloads=False,
                                                         ignore_default_args=['--disable-extensions'])
        # Playwright intercepta las descargas; se devuelven a Chrome.
        cdp = await ctx.browser.new_browser_cdp_session() if ctx.browser else await ctx.new_cdp_session(ctx.pages[0])
        await cdp.send('Browser.setDownloadBehavior', {'behavior': 'default'})
        await asyncio.sleep(2)
        def lista(): return sorted(os.path.relpath(os.path.join(d, f), baja) for d, _, fs in os.walk(baja) for f in fs)
        async def caso(nombre, id_, espera=1.5, hash_=''):
            antes = set(lista())
            pg = await ctx.new_page()
            await pg.goto('http://localhost:8099/descargas.html' + hash_)
            if id_: await pg.click('#' + id_)
            await asyncio.sleep(espera)
            print(f'{nombre:38}', sorted(set(lista()) - antes) or 'NADA')
            await pg.close()
        await caso('AUTO (sin clic: debe ir a cuarentena)', None, 3, '#auto')
        lento = await ctx.new_page()          # tarda 25 s: va en paralelo
        await lento.goto('http://localhost:8099/descargas.html')
        await lento.click('#d2'); t = asyncio.get_event_loop().time()
        for n, i, e in (('1 enlace', 'd1', 1), ('3 csv blob', 'd3', 1), ('4 iframe', 'd4', 1), ('5 pestaña nueva', 'd5', 1.5),
                        ('6 dos a la vez', 'd6', 1.5), ('7 formulario', 'd7', 1)):
            await caso(n, i, e)
        antes = set(lista())
        await asyncio.sleep(max(0, 27 - (asyncio.get_event_loop().time() - t)))
        print(f"{'2 tarda 25 s':38}", sorted(set(lista()) - antes) or 'NADA')
        await ctx.close()

asyncio.run(main('--sin' in sys.argv))
