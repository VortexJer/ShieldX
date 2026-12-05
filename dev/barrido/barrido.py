"""Barrido de falsos positivos de ShieldX en modo headless.

Cada página se carga tres veces: dos SIN ShieldX (A1, A2) y una CON ShieldX
(B), mismo user-agent y mismo tamaño. De cada carga se anota cada "átomo" de
contenido visible: texto propio de un elemento, enlace, imagen, botón/campo,
iframe y vídeo, por pequeño que sea. Lo que está en A1 y en A2 (estable) y
falta en B es lo que ShieldX quitó; para cada átomo que falta, B dice por qué
no se ve: oculto por ShieldX (anuncio, cookies o su CSS), oculto por la propia
web, o no existe (posible rotura por bloqueo de red). analizar.py lo resume.

Uso:  python dev/barrido/barrido.py [--workers 6] [--solo N] [--ext RUTA]
Salida: dev/barrido/salida/*.json (se reanuda: lo ya medido no se repite).
"""
import argparse, asyncio, glob, json, os, re, sys, tempfile, time, hashlib
from playwright.async_api import async_playwright

AQUI = os.path.dirname(os.path.abspath(__file__))
SALIDA = os.path.join(AQUI, 'salida')
UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36')
VIEW = {'width': 1366, 'height': 900}
ESPERA_TRAS_LOAD = 13.0   # ShieldX hace pasadas a los 3, 7 y 11 s de 'load'

EXTRAER = r"""
(modo) => {
  const site = h => { h = (h || '').replace(/^www\./, ''); const p = h.split('.');
    if (p.length >= 3 && p[p.length-1].length === 2 && /^(co|com|org|net|gob|gov|ac|edu)$/.test(p[p.length-2])) return p.slice(-3).join('.');
    return p.slice(-2).join('.'); };
  const S = site(location.hostname);
  const norm = t => (t || '').replace(/\s+/g, ' ').trim();
  const visible = e => {
    try { if (!e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false; }
    catch (_) { if (!e.getClientRects().length) return false; }
    const r = e.getBoundingClientRect(); return r.width >= 2 && r.height >= 2;
  };
  const claves = e => {
    const k = []; const tag = e.tagName;
    let t = ''; for (const n of e.childNodes) if (n.nodeType === 3) t += n.nodeValue;
    t = norm(t);
    if (t.length >= 3 && !/^[\d\s.,:;%€$£+\-\/()]+$/.test(t)) k.push('T|' + t.slice(0, 80));
    if (tag === 'A') {
      const h = e.getAttribute('href') || '';
      if (h && !/^(javascript:|#)/i.test(h)) { try { const u = new URL(h, location.href); const s = site(u.hostname);
        k.push('L|' + (s === S ? 'in' : 'ex:' + s) + '|' + u.pathname.replace(/\/$/, '').slice(0, 80)); } catch (_) {} }
    } else if (tag === 'IMG') {
      const src = (e.currentSrc || e.src || '').split('?')[0].split('/').pop();
      k.push('I|' + (norm(e.alt).slice(0, 40) || src.slice(0, 50)));
    } else if (/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(tag)) {
      if (!(tag === 'INPUT' && e.type === 'hidden'))
        k.push('F|' + tag + ':' + (e.type || '') + ':' + norm(e.getAttribute('name') || e.getAttribute('placeholder') ||
          e.getAttribute('aria-label') || e.innerText || '').slice(0, 40));
    } else if (tag === 'IFRAME') {
      let s = 'blank'; try { const u = new URL(e.getAttribute('src') || 'about:blank', location.href); s = u.hostname ? site(u.hostname) : 'blank'; } catch (_) {}
      k.push('R|' + s);
    } else if (tag === 'VIDEO') k.push('V|video');
    return k;
  };
  // Hoja de ShieldX: para saber si un display:none es cosa suya.
  const reglasSx = [];
  for (const id of ['shieldx-css', 'shieldx-custom-css']) {
    const st = document.getElementById(id);
    try { for (const r of st.sheet.cssRules) if (r.selectorText) reglasSx.push(r.selectorText); } catch (_) {}
  }
  const deSx = x => reglasSx.some(s => { try { return x.matches(s); } catch (_) { return false; } });
  const textoSinScripts = el => { let t = ''; const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: n => n.parentElement && /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(n.parentElement.tagName) ? 2 : 1 });
    while (w.nextNode()) t += w.currentNode.nodeValue + ' '; return norm(t); };

  const vis = {}, ocultos = {}, conts = [], idxCont = new Map(), causaDe = new Map();
  const describir = (c, causa) => {
    if (idxCont.has(c)) return idxCont.get(c);
    const txt = textoSinScripts(c);
    let inL = 0, exL = 0;
    for (const a of c.querySelectorAll('a[href]')) { try { (site(new URL(a.href).hostname) === S ? inL++ : exL++); } catch (_) {} }
    const d = { causa, d: c.tagName.toLowerCase() + (c.id ? '#' + c.id.slice(0, 30) : '') +
        (typeof c.className === 'string' && c.className ? '.' + c.className.trim().split(/\s+/).slice(0, 3).join('.').slice(0, 50) : ''),
      txt: txt.length, inL, exL,
      inp: c.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]),textarea,select').length,
      h: c.querySelectorAll('h1,h2,h3').length, img: c.querySelectorAll('img').length, ifr: c.querySelectorAll('iframe').length,
      muestra: txt.slice(0, 140) };
    conts.push(d); idxCont.set(c, conts.length - 1); return conts.length - 1;
  };
  const causa = e => {
    const m = e.closest('[data-sx="1"],[data-sx-cookie="1"]');
    if (m) return [m.getAttribute('data-sx-cookie') === '1' ? 'cookie' : 'sx', m];
    let x = e;
    while (x && x !== document.body) {
      if (causaDe.has(x)) return causaDe.get(x);
      const cs = getComputedStyle(x);
      if (cs.display === 'none') { const r = [deSx(x) ? 'css' : 'pagina', x]; causaDe.set(x, r); return r; }
      x = x.parentElement;
    }
    return ['pagina', null];
  };
  let n = 0;
  for (const e of document.body ? document.body.querySelectorAll('*') : []) {
    if (++n > 25000) break;
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|LINK|META)$/.test(e.tagName)) continue;
    if (e.closest('svg') && e.tagName.toLowerCase() !== 'svg') continue;
    const k = claves(e); if (!k.length) continue;
    if (visible(e)) { for (const c of k) vis[c] = (vis[c] || 0) + 1; }
    else if (modo === 'B') {
      const [ca, cont] = causa(e);
      if (ca === 'pagina') { for (const c of k) (ocultos[c] = ocultos[c] || []).push(-1); continue; }
      const i = describir(cont, ca);
      for (const c of k) (ocultos[c] = ocultos[c] || []).push(i);
    }
  }
  let interior = null;
  if (modo === 'A1') {
    const malos = /login|signin|sign-in|registro|register|cuenta|account|cart|carrito|cesta|privac|cookie|legal|aviso|contact|ayuda|help|faq|tag\/|tags\/|categor|search|buscar|suscri|subscri|newsletter|app|download|descarga|terminos|terms|about|quienes/i;
    const cand = [];
    for (const a of document.querySelectorAll('main a[href], article a[href], a[href]')) {
      if (cand.length > 80) break;
      try { const u = new URL(a.href); if (site(u.hostname) !== S || !/^https?:/.test(u.protocol)) continue;
        if (u.href.split('#')[0] === location.href.split('#')[0]) continue;
        const p = u.pathname; if (malos.test(p) || !visible(a)) continue;
        const prof = p.split('/').filter(Boolean).length; const slug = p.split('/').filter(Boolean).pop() || '';
        if (prof >= 2 || slug.length >= 20) cand.push([p.length + (/\d/.test(p) ? 30 : 0), u.origin + p]);
      } catch (_) {}
    }
    cand.sort((a, b) => b[0] - a[0]); interior = cand.length ? cand[Math.min(2, cand.length - 1)][1] : null;
  }
  const ov = getComputedStyle(document.documentElement).overflowY + '/' + (document.body ? getComputedStyle(document.body).overflowY : '');
  return { url: location.href, titulo: document.title.slice(0, 120), texto: document.body ? document.body.innerText.length : 0,
    vis, ocultos, conts, ov, interior, reglasSx: reglasSx.length };
}
"""

BLOQUEO_RE = re.compile(r'just a moment|attention required|access denied|captcha|are you a robot|'
                        r'un momento|verif|forbidden|403|acceso restringido|pardon our interruption', re.I)


def nombre_fichero(url):
    h = hashlib.sha1(url.encode()).hexdigest()[:10]
    corto = re.sub(r'[^a-z0-9]+', '-', url.lower().split('://', 1)[-1])[:50].strip('-')
    return os.path.join(SALIDA, f'{corto}-{h}.json')


async def cargar(ctx, url, modo):
    pg = await ctx.new_page()
    try:
        t0 = time.time()
        resp = await pg.goto(url, wait_until='domcontentloaded', timeout=40000)
        try:
            await pg.wait_for_load_state('load', timeout=20000)
        except Exception:
            pass
        t_load = time.time()
        # Bajar por la página: el contenido perezoso y los huecos de anuncio
        # bajo el pliegue también cuentan.
        for _ in range(6):
            try:
                await pg.evaluate('window.scrollBy(0, innerHeight)')
            except Exception:
                pass
            await asyncio.sleep(0.8)
        try:
            await pg.evaluate('window.scrollTo(0, 0)')
        except Exception:
            pass
        resto = ESPERA_TRAS_LOAD - (time.time() - t_load)
        if resto > 0:
            await asyncio.sleep(resto)
        r = await pg.evaluate(EXTRAER, modo)
        r['status'] = resp.status if resp else None
        r['seg'] = round(time.time() - t0, 1)
        return r
    except Exception as e:
        return {'error': str(e)[:300]}
    finally:
        try:
            await pg.close()
        except Exception:
            pass


async def medir(url, tipo, ctxA, ctxB, sem, hechos, total):
    f = nombre_fichero(url)
    if os.path.exists(f):
        with open(f, encoding='utf-8') as fh:
            return json.load(fh)
    async with sem:
        a1 = await cargar(ctxA, url, 'A1')
        b = await cargar(ctxB, url, 'B')
        a2 = await cargar(ctxA, url, 'A2')
    res = {'url': url, 'tipo': tipo, 'A1': a1, 'A2': a2, 'B': b}
    with open(f, 'w', encoding='utf-8') as fh:
        json.dump(res, fh, ensure_ascii=False)
    hechos[0] += 1
    estado = 'error' if any('error' in x for x in (a1, a2, b)) else ('bloqueo?' if BLOQUEO_RE.search((a1.get('titulo') or '')) else 'ok')
    print(f'[{hechos[0]}/{total}] {estado:8} {url[:90]}', flush=True)
    return res


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--workers', type=int, default=6)
    ap.add_argument('--solo', type=int, default=0, help='solo las N primeras portadas (prueba)')
    ap.add_argument('--ext', default=r'C:\Users\escri\ShieldX\extension')
    ap.add_argument('--chrome', default=None)
    args = ap.parse_args()
    os.makedirs(SALIDA, exist_ok=True)
    chrome = args.chrome or sorted(glob.glob(os.path.join(os.environ['LOCALAPPDATA'],
        'ms-playwright', 'chromium-*', 'chrome-win64', 'chrome.exe')))[-1]
    webs = [l.strip() for l in open(os.path.join(AQUI, 'webs.txt'), encoding='utf-8')
            if l.strip() and not l.startswith('#')]
    if args.solo:
        webs = webs[:args.solo]
    comun = dict(executable_path=chrome, headless=True, user_agent=UA, viewport=VIEW,
                 locale='es-ES', ignore_https_errors=True)
    async with async_playwright() as p:
        ctxA = await p.chromium.launch_persistent_context(tempfile.mkdtemp(prefix='sxA'),
            args=['--headless=new', '--disable-extensions'], **comun)
        ctxB = await p.chromium.launch_persistent_context(tempfile.mkdtemp(prefix='sxB'),
            args=['--headless=new', f'--disable-extensions-except={args.ext}', f'--load-extension={args.ext}'], **comun)
        await asyncio.sleep(3)
        if not ctxB.service_workers:
            print('AVISO: ShieldX no ha arrancado en el contexto B', file=sys.stderr)
        sem = asyncio.Semaphore(args.workers)
        hechos = [0]
        # Fase 1: portadas. Fase 2: la página interior que cada portada propone.
        portadas = await asyncio.gather(*(medir(u, 'portada', ctxA, ctxB, sem, hechos, len(webs)) for u in webs))
        interiores = sorted({r['A1'].get('interior') for r in portadas if r.get('A1', {}).get('interior')})
        hechos[0] = 0
        await asyncio.gather(*(medir(u, 'interior', ctxA, ctxB, sem, hechos, len(interiores)) for u in interiores))
        await ctxA.close()
        await ctxB.close()
    print('FIN', len(webs), 'portadas y', len(interiores), 'interiores')

asyncio.run(main())
