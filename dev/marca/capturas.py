"""Capturas del panel con datos de ejemplo. Uso: python dev/marca/capturas.py CARPETA"""
import glob, json, os, sys
from playwright.sync_api import sync_playwright
RAIZ = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
STATS = dict(blockedTotal=48210, cookiesBlocked=1312, redirectsBlocked=170, pageCount=23, enabled=True, ytAdBlock=True, ytCalidad=True,
             guardEnabled=True, downloadGuard=True, antiAdblockWalls=True, siteExcluded=[])
STUB = """(o)=>{const S=o.s;const f=(m,cb)=>{const r={GET_STATS:S,DL_LIST:{lista:o.dl||[]}}[m.type]||{ok:true};cb&&setTimeout(()=>cb(r),0)};
window.chrome={runtime:{getManifest:()=>({version:o.v}),sendMessage:f},tabs:{query:(_,cb)=>cb([{id:1,url:o.url}]),sendMessage:(a,b,cb)=>cb&&cb({}),reload(){}},
storage:{local:{get:(k,cb)=>cb({customHidden:o.ch||{}}),set:(x,cb)=>{Object.assign(S,x);cb&&cb()}}},downloads:{}}}"""
ESTADOS = {
    'normal': {}, 'huecos': {'s': {'downloadGuard': False, 'antiAdblockWalls': False}}, 'pausa': {'s': {'enabled': False}},
    'excluido': {'s': {'siteExcluded': ['periodico.example', 'aula.universidad.example', 'un-dominio-larguisimo-de-verdad.empresa.example']}, 'abre': True},
    'chrome': {'url': 'chrome://extensions'}, 'correo': {'url': 'https://mail.google.com/'},
    'descargas': {'dl': [{'id': 'a', 'nombre': 'instalador-gratis-definitivo_v2.exe', 'detalle': 'instalador.exe · 4.2 MB\nDesde: descargas.example', 'estado': 'x'},
                         {'id': 'b', 'nombre': 'factura.zip', 'detalle': 'factura.zip · 1.1 MB\nDesde: otra.example', 'estado': 'bajando'}]},
}

def abrir(b, e, tema='light', escala=1.5):
    pg = b.new_page(viewport={'width': 368, 'height': 600}, device_scale_factor=escala, color_scheme=tema)
    v = json.load(open(os.path.join(RAIZ, 'manifest.json'), encoding='utf8'))['version']
    datos = {'v': v, 'url': e.get('url', 'https://periodico.example/portada'), 's': {**STATS, **e.get('s', {})}, 'dl': e.get('dl')}
    pg.add_init_script(f'({STUB})({json.dumps(datos)})')
    pg.goto('file:///' + os.path.join(RAIZ, 'popup.html').replace(os.sep, '/'))
    pg.wait_for_timeout(1100)
    if e.get('abre'): pg.evaluate("document.querySelectorAll('details').forEach(d=>d.open=true)")
    return pg

def navegador(p):
    chrome = sorted(glob.glob(os.path.join(os.environ['LOCALAPPDATA'], 'ms-playwright', 'chromium-*', 'chrome-win64', 'chrome.exe')))[-1]
    return p.chromium.launch(executable_path=chrome, headless=True, args=['--headless=new', '--allow-file-access-from-files'])

if __name__ == '__main__':
    out = sys.argv[1]; os.makedirs(out, exist_ok=True)
    with sync_playwright() as p:
        b = navegador(p)
        for n, e in ESTADOS.items():
            for tema in ('light', 'dark'):
                pg = abrir(b, e, tema); pg.screenshot(path=f'{out}/{n}-{tema}.png', full_page=True)
                if n == 'normal': print(tema, pg.evaluate('[document.documentElement.scrollHeight,document.documentElement.scrollWidth]'))
                pg.close()
        b.close()
