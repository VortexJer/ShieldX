"""Graba docs/img/: el antes y después (extensión real) y el panel. Necesita dev/serve.mjs.
Uso: python dev/marca/gif.py"""
import asyncio, glob, io, json, os, sys, tempfile
from PIL import Image, ImageDraw, ImageFont
from playwright.async_api import async_playwright
AQUI = os.path.dirname(os.path.abspath(__file__)); RAIZ = os.path.dirname(os.path.dirname(AQUI)); OUT = os.path.join(RAIZ, 'docs', 'img')
sys.path.insert(0, AQUI)
from capturas import STATS, STUB
CHROME = sorted(glob.glob(os.path.join(os.environ['LOCALAPPDATA'], 'ms-playwright', 'chromium-*', 'chrome-win64', 'chrome.exe')))[-1]
FUENTE = ImageFont.truetype('C:/Windows/Fonts/seguisb.ttf', 17)

async def pagina(p, ext):
    a = [f'--disable-extensions-except={RAIZ}', f'--load-extension={RAIZ}'] if ext else ['--disable-extensions']
    c = await p.chromium.launch_persistent_context(tempfile.mkdtemp(prefix='sxG'), executable_path=CHROME, headless=True, viewport={'width': 1160, 'height': 680},
                                                   args=['--headless=new', *a])
    await asyncio.sleep(1.5)
    pg = await c.new_page(); await pg.goto('http://localhost:8099/demo.html'); await asyncio.sleep(3.5)
    # El auxiliar de descargas es común: un aviso pendiente saldría en la imagen.
    await pg.add_style_tag(content='html>*:not(head):not(body){display:none!important}')
    im = Image.open(io.BytesIO(await pg.screenshot())).convert('RGB'); await c.close()
    return im

async def panel(p):
    b = await p.chromium.launch(executable_path=CHROME, headless=True, args=['--headless=new', '--allow-file-access-from-files'])
    v = json.load(open(os.path.join(RAIZ, 'manifest.json'), encoding='utf8'))['version']
    async def abrir(tema, alto=600):
        pg = await b.new_page(viewport={'width': 368, 'height': alto}, device_scale_factor=2, color_scheme=tema)
        await pg.add_init_script(f"({STUB})({json.dumps({'v': v, 'url': 'https://periodico.example/', 's': dict(STATS)})})")
        await pg.goto('file:///' + os.path.join(RAIZ, 'popup.html').replace(os.sep, '/')); await pg.wait_for_timeout(900)
        return pg
    ims = []
    for t in ('light', 'dark'):
        pg = await abrir(t); ims.append(Image.open(io.BytesIO(await pg.screenshot(full_page=True))).convert('RGBA'))
    # Los dos temas, uno al lado del otro, con esquinas redondas y fondo transparente
    w, h = ims[0].size; W = Image.new('RGBA', (w * 2 + 72, h), (0, 0, 0, 0)); m = Image.new('L', (w, h), 0); ImageDraw.Draw(m).rounded_rectangle((0, 0, w - 1, h - 1), 36, fill=255)
    for i, im in enumerate(ims): W.paste(im, (i * (w + 72), 0), m)
    W.save(os.path.join(OUT, 'panel.webp'), quality=88)
    pg = await abrir('light'); cuadros, dur = [], []
    async def foto(n, ms):
        for _ in range(n):
            im = Image.open(io.BytesIO(await pg.screenshot(clip={'x': 0, 'y': 0, 'width': 368, 'height': 560}))).convert('RGB')
            cuadros.append(im.resize((552, 840), Image.LANCZOS)); dur.append(ms)
    await foto(1, 1200)
    for id_, on in (('dlToggle', 0), ('guardToggle', 0), ('dlToggle', 1), ('guardToggle', 1), ('masterToggle', 0), ('masterToggle', 1)):
        await pg.evaluate("i=>document.getElementById(i).click()", id_); await foto(6, 60); await pg.wait_for_timeout(400); await foto(1, 900)
    guardar(cuadros, dur, 'panel.gif', 96); await b.close()

def guardar(cuadros, dur, nombre, colores=128):
    pal = cuadros[0].quantize(colores)
    q = [c.quantize(palette=pal if nombre == 'panel.gif' else c.quantize(colores), dither=0) for c in cuadros]
    q[0].save(os.path.join(OUT, nombre), save_all=True, append_images=q[1:], duration=dur, loop=0, optimize=True, disposal=1)
    print(nombre, len(q), os.path.getsize(os.path.join(OUT, nombre)) // 1024, 'KB')

def cortina(a, b):
    a, b = (i.resize((928, 544), Image.LANCZOS) for i in (a, b)); w, h = a.size
    def cuadro(x):
        im = a.copy(); im.paste(b.crop((0, 0, x, h)), (0, 0)); d = ImageDraw.Draw(im)
        if 0 < x < w: d.rectangle((x - 2, 0, x + 1, h), fill='#17ae74')
        for txt, der, ver in (('Con ShieldX', False, x > 150), ('Sin ShieldX', True, x < w - 150)):
            if ver:
                tw = d.textlength(txt, font=FUENTE); X = w - tw - 40 if der else 12
                d.rounded_rectangle((X, h - 46, X + tw + 28, h - 12), 17, fill='#5b6a62' if der else '#0b7650'); d.text((X + 14, h - 41), txt, font=FUENTE, fill='#fff')
        return im
    n = 16; suave = [round(w * (k/n)**2 * (3 - 2*k/n)) for k in range(1, n)]
    xs = [0] + suave + [w] + suave[::-1]
    a.save(os.path.join(tempfile.gettempdir(), 'sx-antes.png')); b.save(os.path.join(tempfile.gettempdir(), 'sx-despues.png'))
    guardar([cuadro(x) for x in xs], [1600] + [50] * len(suave) + [2600] + [50] * len(suave), 'antes-despues.gif', 128)

async def main():
    async with async_playwright() as p:
        a, b, _ = await asyncio.gather(pagina(p, False), pagina(p, True), panel(p))
    cortina(a, b)
asyncio.run(main())
