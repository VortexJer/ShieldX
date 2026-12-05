"""Resume dev/barrido/salida/*.json -> salida/informe.md y cifras por pantalla.

Átomo estable = visible en A1 y en A2 (sin ShieldX). Si falta en B (con
ShieldX), su causa sale de lo que B anotó:
  sx / css / cookie : lo ocultó ShieldX (contenedor identificado)
  pagina            : lo ocultó la propia web en esa carga (variación)
  ausente           : no está en el DOM de B (variación o rotura por red)
Los contenedores ocultos por ShieldX se puntúan: lo que tiene campos de
formulario, enlaces internos, titulares o mucho texto propio se marca para
revisión a mano. Las roturas se miden por enlaces internos ausentes.
"""
import glob, json, os, re, sys
from collections import Counter, defaultdict

AQUI = os.path.dirname(os.path.abspath(__file__))
SALIDA = os.path.join(AQUI, 'salida')
BLOQUEO_RE = re.compile(r'just a moment|attention required|access denied|captcha|are you a robot|'
                        r'un momento|verif|forbidden|\b403\b|acceso restringido|pardon our interruption|'
                        r'not available in your|no disponible', re.I)


def tipo_atomo(k):
    if k.startswith('L|in'): return 'Lin'
    if k.startswith('L|'): return 'Lex'
    if k.startswith('F|BUTTON') or k.startswith('F|INPUT:submit') or k.startswith('F|INPUT:button'): return 'Btn'
    return k[0]


def analizar(r):
    a1, a2, b = r['A1'], r['A2'], r['B']
    if any('error' in x for x in (a1, a2, b)):
        return {'estado': 'error', 'motivo': (a1.get('error') or a2.get('error') or b.get('error'))[:120]}
    def bloqueada(x):
        return ((x.get('status') or 200) >= 400 or BLOQUEO_RE.search(x.get('titulo') or '')
                or x.get('texto', 0) < 300)
    if bloqueada(a1) or bloqueada(a2):
        return {'estado': 'no medible', 'motivo': f"sin ShieldX: {a1.get('status')} «{(a1.get('titulo') or '')[:60]}» texto {a1.get('texto')}"}
    if bloqueada(b):
        # Un 4xx en el HTML llega antes de que la extensión actúe: bloqueo
        # anti-bot de esa carga. Se lista aparte para mirarlo.
        return {'estado': 'solo B bloqueada', 'motivo': f"con ShieldX: {b.get('status')} «{(b.get('titulo') or '')[:60]}» texto {b.get('texto')}"}
    estables = {k: min(a1['vis'][k], a2['vis'][k]) for k in a1['vis'] if k in a2['vis']}
    por_cont = defaultdict(Counter)
    ejemplos = defaultdict(list)
    causas = Counter()
    ausentes = Counter()
    for k, n in estables.items():
        d = n - b['vis'].get(k, 0)
        if d <= 0:
            continue
        oc = b['ocultos'].get(k, [])
        sx = [i for i in oc if i >= 0]
        for i in sx[:d]:
            por_cont[i][tipo_atomo(k)] += 1
            if len(ejemplos[i]) < 6:
                ejemplos[i].append(k[:70])
            causas[b['conts'][i]['causa']] += 1
        resto = d - min(d, len(sx))
        if resto:
            if -1 in oc:
                causas['pagina'] += resto
            else:
                causas['ausente'] += resto
                ausentes[tipo_atomo(k)] += resto
    revisar = []
    for i, cnt in por_cont.items():
        c = b['conts'][i]
        motivos = []
        if c['causa'] == 'cookie':
            if c['inp']: motivos.append(f"{c['inp']} campos")
            if cnt['Lin'] >= 6: motivos.append(f"{cnt['Lin']} enlaces internos")
            if c['txt'] > 6000: motivos.append(f"{c['txt']} car. de texto")
        else:
            if c['inp'] or cnt['F']: motivos.append(f"campos ({c['inp']}/{cnt['F']})")
            if cnt['Lin'] >= 2: motivos.append(f"{cnt['Lin']} enlaces internos")
            if c['h'] and cnt['Lin']: motivos.append(f"{c['h']} titulares")
            if cnt['T'] >= 3 and c['txt'] >= 150 and c['exL'] == 0: motivos.append(f"{cnt['T']} textos, {c['txt']} car.")
            if cnt['V'] and not c['ifr'] and c['exL'] == 0: motivos.append('vídeo propio')
        if motivos:
            revisar.append({'cont': c, 'atomos': dict(cnt), 'ejemplos': ejemplos[i], 'motivos': motivos})
    estables_lin = sum(n for k, n in estables.items() if k.startswith('L|in'))
    rotura = None
    if estables_lin and ausentes['Lin'] >= 10 and ausentes['Lin'] / estables_lin >= 0.10:
        rotura = f"{ausentes['Lin']} de {estables_lin} enlaces internos no existen con ShieldX"
    scroll = None
    if 'hidden' in b.get('ov', '') and 'hidden' not in a1.get('ov', '') and 'hidden' not in a2.get('ov', ''):
        scroll = f"overflow {b.get('ov')} solo con ShieldX"
    return {'estado': 'ok', 'estables': sum(estables.values()), 'causas': dict(causas),
            'contenedores': len(por_cont), 'revisar': revisar, 'rotura': rotura, 'scroll': scroll,
            'ausentes': dict(ausentes)}


def main():
    res = []
    for f in sorted(glob.glob(os.path.join(SALIDA, '*.json'))):
        with open(f, encoding='utf-8') as fh:
            r = json.load(fh)
        a = analizar(r)
        a['url'] = r['url']; a['tipo'] = r['tipo']
        res.append(a)
    ok = [a for a in res if a['estado'] == 'ok']
    marcadas = [a for a in ok if a['revisar'] or a['rotura'] or a['scroll']]
    total_atomos = sum(a['estables'] for a in ok)
    causas = Counter()
    for a in ok:
        causas.update(a['causas'])
    conts = sum(a['contenedores'] for a in ok)
    conts_rev = sum(len(a['revisar']) for a in ok)
    lin = []
    lin.append(f"# Barrido de falsos positivos\n")
    lin.append(f"- Páginas: {len(res)} ({sum(a['tipo']=='portada' for a in res)} portadas, {sum(a['tipo']=='interior' for a in res)} interiores)")
    lin.append(f"- Medibles: {len(ok)} · no medibles (bloqueo sin ShieldX): {sum(a['estado']=='no medible' for a in res)} · solo bloqueada con ShieldX: {sum(a['estado']=='solo B bloqueada' for a in res)} · error: {sum(a['estado']=='error' for a in res)}")
    lin.append(f"- Átomos estables (visibles en A1 y A2): {total_atomos}")
    lin.append(f"- Átomos que faltan con ShieldX, por causa: {dict(causas)}")
    lin.append(f"- Contenedores ocultos por ShieldX con contenido estable: {conts} · a revisar: {conts_rev}")
    lin.append(f"- Páginas con algo a revisar: {len(marcadas)} de {len(ok)} ({100*len(marcadas)/max(1,len(ok)):.1f} %)\n")
    for a in marcadas:
        lin.append(f"## {a['url']}")
        if a['rotura']: lin.append(f"- ROTURA?: {a['rotura']} · ausentes por tipo {a['ausentes']}")
        if a['scroll']: lin.append(f"- SCROLL: {a['scroll']}")
        for v in a['revisar']:
            c = v['cont']
            lin.append(f"- [{c['causa']}] `{c['d']}` motivos: {', '.join(v['motivos'])} · átomos {v['atomos']} · "
                       f"txt {c['txt']} inL {c['inL']} exL {c['exL']} img {c['img']} ifr {c['ifr']}")
            lin.append(f"  - muestra: «{c['muestra'][:140]}»")
            lin.append(f"  - ejemplos: {v['ejemplos']}")
        lin.append('')
    lin.append('## No medibles / errores')
    for a in res:
        if a['estado'] != 'ok':
            lin.append(f"- {a['estado']}: {a['url'][:90]} — {a['motivo']}")
    open(os.path.join(SALIDA, 'informe.md'), 'w', encoding='utf-8').write('\n'.join(lin))
    print('\n'.join(lin[:8]))


main()
