"""Recarga ShieldX en Chrome sin tocar chrome://extensions.

    python dev/recargar.py            copia el repo a la carpeta cargada y recarga
    python dev/recargar.py --solo     solo recarga (sin copiar)

Cómo: el programa auxiliar (guard/host.py) está conectado a la extensión por
native messaging. Este script deja guard/recargar.pedido; el auxiliar lo ve y
le dice a la extensión que se recargue (chrome.runtime.reload). La extensión
nueva arranca, vuelve a conectar (con un auxiliar nuevo, que también se copia)
y saluda con su versión en guard/extension-viva.json: cuando esa versión es la
del manifest y el saludo es posterior a la petición, la recarga está hecha.
"""
import json
import os
import shutil
import sys
import time

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DESTINO = r'C:\Users\escri\ShieldX'
EXT = os.path.join(DESTINO, 'extension')
GUARD = os.path.join(DESTINO, 'guard')

# Lo que forma la extensión cargada. tests/, dev/ y guard/ del repo no van.
ARCHIVOS = ['manifest.json', 'background.js', 'content.js', 'guard.js', 'youtube.js',
            'popup.html', 'popup.css', 'popup.js', 'README.md']
CARPETAS = ['rules', 'icons', 'fonts']
AUXILIAR = ['host.py', 'vfs.py']


def copiar():
    for a in ARCHIVOS:
        o = os.path.join(REPO, a)
        if os.path.exists(o):
            shutil.copy2(o, os.path.join(EXT, a))
    for c in CARPETAS:
        o = os.path.join(REPO, c)
        if os.path.isdir(o):
            shutil.copytree(o, os.path.join(EXT, c), dirs_exist_ok=True)
    for a in AUXILIAR:
        o = os.path.join(REPO, 'guard', a)
        if os.path.exists(o):
            shutil.copy2(o, os.path.join(GUARD, a))


def main():
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    solo = '--solo' in sys.argv
    with open(os.path.join(REPO, 'manifest.json'), encoding='utf8') as f:
        version = json.load(f)['version']
    if not solo:
        copiar()
        print('copiado a', EXT)

    inicio = time.time()
    with open(os.path.join(GUARD, 'recargar.pedido'), 'w') as f:
        f.write(str(inicio))

    viva = os.path.join(GUARD, 'extension-viva.json')
    while time.time() - inicio < 25:
        time.sleep(0.3)
        try:
            with open(viva, encoding='utf8') as f:
                d = json.load(f)
        except Exception:
            continue
        if d.get('t', 0) > inicio and d.get('version') == version:
            print('ShieldX %s recargado en %.1f s' % (version, time.time() - inicio))
            return 0

    pedido = os.path.join(GUARD, 'recargar.pedido')
    if os.path.exists(pedido):
        os.remove(pedido)
        print('ERROR: el auxiliar no recogió la petición (¿Chrome cerrado o ShieldX sin auxiliar?)')
    else:
        print('ERROR: se pidió la recarga pero la versión %s no saludó en 25 s' % version)
    return 1


if __name__ == '__main__':
    sys.exit(main())
