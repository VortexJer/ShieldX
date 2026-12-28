"""Dibuja el logo: un escudo partido en aspa. La X es el hueco entre cuatro piezas.

Escribe docs/img/logo.svg, las piezas para el panel (dev/marca/piezas.json) y los
iconos de icons/. A 16 y 32 px el hueco se ensancha para que la X se lea.
Uso: python dev/marca/logo.py      (necesita shapely y playwright)
"""
import glob, json, os
from shapely.geometry import LineString, Polygon
from shapely.ops import unary_union

RAIZ = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
COLOR = {'arriba': '#35D08F', 'izquierda': '#17AE74', 'derecha': '#0E8F5E', 'abajo': '#0B7650'}
CENTRO = (64, 57)

def bezier(a, b, c, d, n=40):
    return [tuple((1-t)**3*a[i] + 3*(1-t)**2*t*b[i] + 3*(1-t)*t*t*c[i] + t**3*d[i] for i in (0, 1)) for t in (k/n for k in range(n+1))]

def escudo():
    der = bezier((64, 5), (78, 15), (96, 19), (114, 19)) + bezier((114, 19), (117, 66), (103, 104), (64, 123))
    return Polygon(der + [(128 - x, y) for x, y in reversed(der)]).buffer(-5).buffer(5)

def piezas(hueco=9, redondeo=3.2):
    cx, cy = CENTRO
    lejos = 200
    brazos = [LineString([(cx, cy), (cx + dx*lejos, cy + dy*lejos)]) for dx, dy in ((-1, -.74), (1, -.74), (-1, 1.02), (1, 1.02))]
    partes = escudo().difference(unary_union(brazos).buffer(hueco/2)).geoms
    out = {}
    for p in partes:
        p = p.buffer(-redondeo, quad_segs=12).buffer(redondeo, quad_segs=12).simplify(.03)
        x, y = p.centroid.coords[0]
        n = ('izquierda' if x < cx else 'derecha') if abs(x - cx) > 12 else ('arriba' if y < cy else 'abajo')
        out[n] = 'M' + 'L'.join(f'{a:.2f} {b:.2f}'.replace('.00', '') for a, b in p.exterior.coords[:-1]) + 'Z'
    return out

def svg(p, extra=''):
    return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"' + extra + '>' +
            ''.join(f'<path fill="{COLOR[n]}" d="{p[n]}"/>' for n in COLOR) + '</svg>')

if __name__ == '__main__':
    from playwright.sync_api import sync_playwright
    normal = piezas()
    open(os.path.join(RAIZ, 'docs/img/logo.svg'), 'w', encoding='utf8').write(svg(normal, ' role="img" aria-label="ShieldX"'))
    json.dump(normal, open(os.path.join(RAIZ, 'dev/marca/piezas.json'), 'w'), indent=1)
    chrome = sorted(glob.glob(os.path.join(os.environ['LOCALAPPDATA'], 'ms-playwright', 'chromium-*', 'chrome-win64', 'chrome.exe')))[-1]
    with sync_playwright() as pw:
        b = pw.chromium.launch(executable_path=chrome, headless=True, args=['--headless=new'])
        for lado, h in ((16, 17), (32, 13), (48, 11), (128, 9), (512, 9)):
            pg = b.new_page(viewport={'width': lado, 'height': lado})
            pg.set_content('<style>body{margin:0}svg{display:block}html{background:transparent}</style>' + svg(piezas(h, 2 if lado < 48 else 3.2), f' width="{lado}" height="{lado}"'))
            destino = f'icons/icon{lado}.png' if lado <= 128 else 'docs/img/logo.png'
            pg.screenshot(path=os.path.join(RAIZ, destino), omit_background=True)
        b.close()
