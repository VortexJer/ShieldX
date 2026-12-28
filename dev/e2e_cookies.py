"""El aviso de cookies se va entero y la página queda usable (Chromium limpio).
Necesita `node dev/serve.mjs`. Uso: python dev/e2e_cookies.py"""
import asyncio, glob, os, tempfile
from playwright.async_api import async_playwright
EXT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'
ARRIBA = """(s)=>{const e=document.querySelector(s);if(!e)return 'no existe';const r=e.getBoundingClientRect();const x=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return x===e||e.contains(x)?'pulsable':'TAPADO por '+(x&&(x.id||x.className))}"""

async def main():
    chrome = sorted(glob.glob(os.path.join(os.environ['LOCALAPPDATA'], 'ms-playwright', 'chromium-*', 'chrome-win64', 'chrome.exe')))[-1]
    async with async_playwright() as p:
        c = await p.chromium.launch_persistent_context(tempfile.mkdtemp(prefix='sxC'), executable_path=chrome, headless=True, user_agent=UA,
            viewport={'width': 1100, 'height': 700}, locale='es-ES', args=['--headless=new', f'--disable-extensions-except={EXT}', f'--load-extension={EXT}'])
        if not c.service_workers: await c.wait_for_event('serviceworker')   # con el PC cargado tarda más de 2 s
        await asyncio.sleep(1.5)
        async def fixture():
            pg = await c.new_page(); await pg.goto('http://localhost:8099/cookies-capa.html'); await asyncio.sleep(3)
            print('fixture  iniciar sesión:', await pg.evaluate(ARRIBA, '#entrar'))
            f = await c.new_page(); await f.goto('http://localhost:8099/cebos.html'); await asyncio.sleep(5)
            print('fixture  cebos y diálogos:', await f.evaluate('resultado()'))
            await pg.evaluate('otroDialogo()'); await asyncio.sleep(1)
            print('fixture  otro diálogo en la misma capa:', await pg.evaluate(ARRIBA, '#otro button'))
        async def web(u, s):
            pg = await c.new_page()
            await pg.goto(u, wait_until='domcontentloaded'); await asyncio.sleep(8)
            print(u, s, await pg.evaluate(ARRIBA, s))
            await pg.screenshot(path=os.path.join(tempfile.gettempdir(), 'sx-' + u.split('//')[1][:4] + '.jpg'), type='jpeg', quality=45)
        await asyncio.gather(fixture(), web('https://www.facebook.com/', 'input[name=email]'), web('https://business.facebook.com/', 'a[href*=login],[role=button]'),
                             web('https://www.instagram.com/', 'input'))
        await c.close()
asyncio.run(main())
