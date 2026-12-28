// El service worker: descargas vigiladas, contadores, exclusión por sitio y
// validación de los mensajes. Aquí viven las decisiones que tocan ficheros del
// usuario (pausar/cancelar descargas), así que conviene tenerlas atadas.
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'background.js'), 'utf8');

let fallos = 0;
function comprobar(desc, ok) {
  console.log((ok ? 'OK   ' : 'FALLO') + '  ' + desc);
  if (!ok) fallos++;
}
const dormir = (ms) => new Promise(r => setTimeout(r, ms));
// Los gestos caducan a los 20 s (GESTURE_WINDOW): para "olvidarlos" se adelanta
// el reloj del service worker en lugar de esperar.
const relojReal = Date.now;
let desfase = 0;
Date.now = () => relojReal() + desfase;
function lastGestureReset() { desfase += 60000; }

// ── Stub de chrome ──────────────────────────────────────────────────────────
const store = {};
const oyentes = {};
const acciones = [];          // registro de todo lo que se le hace a una descarga
let sesionRules = [];
let badge = {};
const aPestana = [];      // mensajes enviados a la pestaña
let recargada = null;
// Pestañas abiertas (tabs.query). Una DownloadItem real NO trae tabId: la pestaña
// de origen se deduce del referrer.
let pestanasAbiertas = [
  { id: 1, url: 'https://sitio-pirata.example/pagina', active: true, windowId: 1 },
  { id: 2, url: 'https://otra.example/', windowId: 1 },
  { id: 5, url: 'https://fondo.example/', windowId: 1 },
];

function on(nombre) {
  return { addListener(f) { (oyentes[nombre] = oyentes[nombre] || []).push(f); } };
}
function disparar(nombre, ...args) {
  for (const f of oyentes[nombre] || []) f(...args);
}

// Cualquier API que no se defina aquí es muda (sus eventos se registran con
// su ruta). Antes el stub era cerrado y cada API nueva del service worker
// (downloads.onChanged, webNavigation…) rompía la prueba entera al arrancar.
function mudo(ruta) {
  return new Proxy(function () {}, {
    get(_, k) {
      if (k === 'addListener') return (f) => { (oyentes[ruta] = oyentes[ruta] || []).push(f); };
      return mudo(ruta + '.' + String(k));
    },
    apply(_, __, args) { const cb = args.find(a => typeof a === 'function'); if (cb) cb(); return undefined; },
  });
}
function tolerante(obj, ruta) {
  return new Proxy(obj, { get(t, k) {
    if (k in t) return (t[k] && typeof t[k] === 'object' && !Array.isArray(t[k])) ? tolerante(t[k], ruta + '.' + String(k)) : t[k];
    return mudo(ruta + '.' + String(k));
  } });
}

const real = {
  runtime: {
    id: 'test', lastError: null,
    onInstalled: on('installed'), onStartup: on('startup'), onMessage: on('message'),
    getURL: (p) => 'chrome-extension://test/' + p,
    // Sin programa auxiliar: el guardián tiene que funcionar igual (cuarentena
    // con nombre inerte) y nunca dejar pasar lo no pedido.
    connectNative() { throw new Error('sin auxiliar en las pruebas'); },
  },
  storage: {
    local: {
      get(keys, cb) {
        const out = {};
        for (const k of (Array.isArray(keys) ? keys : (typeof keys === 'string' ? [keys] : Object.keys(keys)))) out[k] = store[k];
        cb(out);
      },
      set(obj, cb) { Object.assign(store, obj); if (cb) cb(); },
    },
    onChanged: { addListener() {} },
  },
  contextMenus: { create(o, cb) { if (cb) cb(); }, onClicked: on('menu') },
  commands: { onCommand: on('command') },
  tabs: {
    query(o, cb) { cb(pestanasAbiertas); },
    get(id, cb) { cb(pestanasAbiertas.find(t => t.id === id) || { id, url: 'https://x.example/' }); },
    sendMessage(id, msg, a, b) {
      aPestana.push([id, msg]);
      const cb = typeof a === 'function' ? a : b;
      if (cb) cb({ ok: true });
    },
    reload(id) { recargada = id; },
    update(id, o, cb) { if (cb) cb(); },
    create(o, cb) { if (cb) cb({ id: 99 }); },
    onUpdated: on('tabUpdated'), onRemoved: on('tabRemoved'), onActivated: on('tabActivated'),
  },
  windows: { getLastFocused(o, cb) { cb({ id: 1 }); } },
  action: {
    setBadgeText(o) { badge = o; },
    setBadgeBackgroundColor() {},
  },
  declarativeNetRequest: {
    getSessionRules(cb) { cb(sesionRules); },
    updateSessionRules(o, cb) {
      sesionRules = sesionRules.filter(r => !(o.removeRuleIds || []).includes(r.id));
      sesionRules.push(...(o.addRules || []));
      if (cb) cb();
    },
  },
  downloads: {
    onDeterminingFilename: on('determinar'),
    onChanged: on('dlCambio'),
    search(q, cb) { cb([{ id: q.id, state: 'in_progress' }]); },
    setUiOptions(o, cb) { if (cb) cb(); },
    cancel(id, cb) { acciones.push(['cancel', id]); if (cb) cb(); },
    erase(o, cb) { acciones.push(['erase', o.id]); if (cb) cb(); },
    removeFile(id, cb) { acciones.push(['removeFile', id]); if (cb) cb(); },
    download(o, cb) { acciones.push(['download', o.url]); if (cb) cb(500); },
    show() {},
  },
  notifications: {
    create(o, cb) { acciones.push(['notificar', o.title]); if (cb) cb('n1'); },
    clear() {},
    onButtonClicked: on('notifBtn'), onClosed: on('notifClose'),
  },
  webNavigation: {
    onCreatedNavigationTarget: on('navCreada'), onBeforeNavigate: on('navAntes'),
    onCommitted: on('navConfirmada'), onCompleted: on('navCompleta'),
  },
  webRequest: { onBeforeRequest: on('peticion') },
};
global.chrome = tolerante(real, 'chrome');

new Function(src)();
disparar('installed');

const mensaje = (msg, tabId, cb) => {
  for (const f of oyentes['message'] || []) {
    const tab = tabId === undefined ? undefined : (pestanasAbiertas.find(t => t.id === tabId) || { id: tabId });
    f(msg, { id: 'test', tab }, cb || (() => {}));
  }
};

// Lanza una descarga por onDeterminingFilename y devuelve lo que decidió:
// 'pasa' (suggest() sin cambios) o 'cuarentena' (a la subcarpeta ShieldX-temp).
let idDescarga = 100;
async function bajar(extra) {
  const item = Object.assign({
    id: ++idDescarga, state: 'in_progress',
    url: 'https://fondo.example/instalador.exe',
    referrer: 'https://fondo.example/pagina',
    filename: 'instalador.exe', fileSize: 5242880,
  }, extra || {});
  let decision = null;
  disparar('determinar', item, (s) => {
    decision = s && s.filename
      ? (/^ShieldX-temp\//.test(s.filename) ? 'cuarentena' : 'renombrada')
      : 'pasa';
  });
  await dormir(15);
  return { decision, id: item.id };
}
const gid = (dlId) => {
  const ultimo = [...aPestana].reverse().find(([, m]) => m.type === 'DL_PROMPT' && String(m.id).startsWith(dlId + '-'));
  return ultimo && ultimo[1].id;
};

(async () => {
  // ── Valores por defecto ───────────────────────────────────────────────────
  comprobar('al instalar quedan los interruptores en ON',
    store.enabled === true && store.downloadGuard === true && store.guardEnabled === true);

  // Una actualizacion no puede borrar los contadores del usuario.
  store.blockedTotal = 1234;
  store.siteExcluded = ['midominio.es'];
  disparar('installed');
  await dormir(10);
  comprobar('actualizar no borra el total bloqueado', store.blockedTotal === 1234);
  comprobar('actualizar no borra los sitios excluidos',
    JSON.stringify(store.siteExcluded) === JSON.stringify(['midominio.es']));
  store.siteExcluded = [];

  // ── Descargas (guardián actual: onDeterminingFilename + cuarentena) ───────
  aPestana.length = 0;
  let r = await bajar();
  comprobar('descarga sin ningun clic: a cuarentena', r.decision === 'cuarentena');
  comprobar('y se avisa en la pestaña de su sitio (DL_PROMPT a la 5)',
    aPestana.some(([id, m]) => id === 5 && m.type === 'DL_PROMPT'));

  // Rechazar mientras baja: se cancela y se borra del historial y del disco.
  acciones.length = 0;
  mensaje({ type: 'DL_DECISION', id: gid(r.id), permitir: false }, 5);
  await dormir(10);
  comprobar('"Cancelar y borrar" cancela, borra el fichero y el historial',
    acciones.some(a => a[0] === 'cancel' && a[1] === r.id) &&
    acciones.some(a => a[0] === 'removeFile' && a[1] === r.id) &&
    acciones.some(a => a[0] === 'erase' && a[1] === r.id));

  // Con un clic en la pestaña de origen (por referrer), es tuya.
  mensaje({ type: 'GESTURE' }, 5);
  r = await bajar();
  comprobar('con clic en la pestaña de origen (referrer) pasa sin preguntar', r.decision === 'pasa');

  // El clic de OTRA pestaña no autoriza lo que se baja la 5.
  lastGestureReset();
  mensaje({ type: 'GESTURE' }, 1);
  r = await bajar();
  comprobar('el clic de otra pestaña no autoriza la descarga', r.decision === 'cuarentena');

  // Sin referrer: vale solo un clic en una pestaña del MISMO sitio que el archivo.
  r = await bajar({ referrer: '', url: 'https://otra.example/a.zip' });
  comprobar('sin referrer y sin clic en su sitio: a cuarentena', r.decision === 'cuarentena');
  mensaje({ type: 'GESTURE' }, 2);
  r = await bajar({ referrer: '', url: 'https://otra.example/a.zip' });
  comprobar('sin referrer, con clic en una pestaña de su sitio: pasa', r.decision === 'pasa');

  // Navegación lanzada por el navegador (barra, enlace de otra app, tu agente):
  // sin initiator. Autoriza ESA URL una sola vez.
  lastGestureReset();
  disparar('peticion', { tabId: 7, type: 'main_frame', url: 'https://cdn.example/doc.pdf' });
  r = await bajar({ referrer: '', url: 'https://cdn.example/doc.pdf' });
  comprobar('enlace abierto desde fuera (sin initiator): pasa', r.decision === 'pasa');
  r = await bajar({ referrer: '', url: 'https://cdn.example/doc.pdf' });
  comprobar('la misma URL no se puede reutilizar despues', r.decision === 'cuarentena');

  // Un enlace con target=_blank: el clic fue en la pestaña de ORIGEN y la
  // descarga sale de la pestaña nueva, sin referrer y de otro sitio.
  mensaje({ type: 'GESTURE' }, 1);
  disparar('navCreada', { sourceTabId: 1, tabId: 30, url: 'https://archivos.example/informe.pdf' });
  await dormir(5);
  r = await bajar({ referrer: '', url: 'https://archivos.example/informe.pdf' });
  comprobar('descarga de una pestaña abierta con tu clic: pasa', r.decision === 'pasa');
  lastGestureReset();
  disparar('navCreada', { sourceTabId: 2, tabId: 31, url: 'https://archivos.example/sola.exe' });
  await dormir(5);
  r = await bajar({ referrer: '', url: 'https://archivos.example/sola.exe' });
  comprobar('pestaña abierta SIN clic en el origen: a cuarentena', r.decision === 'cuarentena');

  // Lo que no es de una web: otra extensión, un file://, "Guardar como".
  r = await bajar({ byExtensionId: 'otra-extension' });
  comprobar('descarga pedida por otra extension: pasa', r.decision === 'pasa');
  r = await bajar({ url: 'file:///C:/x/y.txt', referrer: '' });
  comprobar('un file:// local: pasa', r.decision === 'pasa');
  r = await bajar({ tabId: -1, referrer: '' , url: 'https://zzz.example/q.bin' });
  comprobar('sin pestaña (Guardar como de Chrome): pasa', r.decision === 'pasa');

  // ── Falsos positivos: descargas que pediste y tardan o vienen de otro sitio ──
  const clicEn = (tab, que) => mensaje({ type: 'GESTURE', que }, tab);
  const minutos = (n) => { desfase += n * 60000; };
  const zip = { url: 'https://fondo.example/copia.zip', filename: 'copia.zip' };
  lastGestureReset(); minutos(60);
  clicEn(5, 'archivo'); minutos(10);
  comprobar('pulsas "Descargar" y el servidor tarda 10 min en preparar el ZIP: pasa', (await bajar(zip)).decision === 'pasa');
  comprobar('un .exe que llega 10 min despues: a cuarentena', (await bajar()).decision === 'cuarentena');
  minutos(25);
  comprobar('a los 35 min ya no vale', (await bajar(zip)).decision === 'cuarentena');
  clicEn(5, 'control'); minutos(2);
  comprobar('un boton sin nombre claro: 2 min de margen', (await bajar(zip)).decision === 'pasa');
  comprobar('pero no para un .exe', (await bajar()).decision === 'cuarentena');
  minutos(2);
  comprobar('y a los 4 min se acaba', (await bajar(zip)).decision === 'cuarentena');
  clicEn(5, ''); minutos(1);
  comprobar('un clic en el fondo de la pagina no da margen extra', (await bajar(zip)).decision === 'cuarentena');

  // CDN sin referrer: se sabe de que pestana salio por la peticion.
  minutos(60);
  const cdn = { url: 'https://cdn-s3.example/x?firma=1', referrer: '', filename: 'factura.pdf' };
  disparar('peticion', { tabId: 5, type: 'sub_frame', url: cdn.url, initiator: 'https://fondo.example' });
  comprobar('CDN sin referrer y sin clic: a cuarentena', (await bajar(cdn)).decision === 'cuarentena');
  clicEn(5, 'control');
  comprobar('CDN sin referrer tras tu clic en la pagina: pasa', (await bajar(cdn)).decision === 'pasa');
  clicEn(1, 'archivo'); minutos(5);
  comprobar('el clic en otra pestana sigue sin valer', (await bajar(cdn)).decision === 'cuarentena');

  // Sitio excluido por ti.
  minutos(60);
  store.siteExcluded = ['fondo.example'];
  comprobar('sitio excluido de ShieldX: sus descargas pasan', (await bajar()).decision === 'pasa');
  comprobar('otra web no usa el sitio excluido para colar un .exe',
    (await bajar({ referrer: 'https://otra.example/' })).decision === 'cuarentena');
  store.siteExcluded = [];

  // Visor de PDF: el archivo ya esta abierto en la pestana.
  pestanasAbiertas[0].url = 'https://sitio-pirata.example/doc.pdf#page=2';
  comprobar('guardar el PDF que tienes abierto: pasa',
    (await bajar({ url: 'https://sitio-pirata.example/doc.pdf', referrer: '', filename: 'doc.pdf' })).decision === 'pasa');
  pestanasAbiertas[0].url = 'https://sitio-pirata.example/pagina';

  // "Permitir" se recuerda, menos para lo que se ejecuta.
  aPestana.length = 0;
  r = await bajar(zip);
  mensaje({ type: 'DL_DECISION', id: gid(r.id), permitir: true }, 5);
  await dormir(10);
  comprobar('tras Permitir, ese sitio no vuelve a preguntar', (await bajar(zip)).decision === 'pasa');
  comprobar('salvo si trae un programa', (await bajar()).decision === 'cuarentena');
  comprobar('y no vale para otros sitios',
    (await bajar({ url: 'https://otra.example/z.zip', referrer: 'https://otra.example/', filename: 'z.zip' })).decision === 'cuarentena');

  // Interruptores.
  store.downloadGuard = false;
  r = await bajar();
  comprobar('con "descargas vigiladas" en OFF no se interviene', r.decision === 'pasa');
  store.downloadGuard = true;
  store.enabled = false;
  r = await bajar();
  comprobar('con ShieldX pausado no se interviene', r.decision === 'pasa');
  store.enabled = true;

  // Un DL_DECISION de una página web cualquiera sin pestaña no vale.
  aPestana.length = 0;
  r = await bajar();
  acciones.length = 0;
  for (const f of oyentes['message'] || []) f({ type: 'DL_DECISION', id: gid(r.id), permitir: true }, { id: 'test' }, () => {});
  await dormir(10);
  comprobar('DL_DECISION sin pestaña ni popup se ignora', acciones.length === 0);

  // ── Contadores ────────────────────────────────────────────────────────────
  store.blockedTotal = 0;
  mensaje({ type: 'BLOCKED', delta: 5 }, 1);
  mensaje({ type: 'BLOCKED', delta: 3 }, 1);
  await dormir(600);
  comprobar('los incrementos se agrupan en una sola escritura', store.blockedTotal === 8);
  comprobar('el badge muestra el total de la pestana', badge.text === '8');

  const antes = store.blockedTotal;
  mensaje({ type: 'BLOCKED', delta: -5 }, 1);
  mensaje({ type: 'BLOCKED', delta: 999999 }, 1);
  mensaje({ type: 'BLOCKED', delta: 'muchos' }, 1);
  await dormir(600);
  comprobar('los deltas absurdos se ignoran', store.blockedTotal === antes);

  // Un mensaje de otra extension no se atiende.
  const antesTotal = store.blockedTotal;
  for (const f of oyentes['message'] || []) f({ type: 'BLOCKED', delta: 100 }, { id: 'otra' }, () => {});
  await dormir(600);
  comprobar('los mensajes de otra extension se ignoran', store.blockedTotal === antesTotal);

  // Navegar reinicia el contador de la pagina, no el total.
  disparar('tabUpdated', 1, { status: 'loading', url: 'https://otra.example/' });
  comprobar('al navegar el contador de la pagina vuelve a cero', badge.text === '');
  comprobar('pero el total persiste', store.blockedTotal === antesTotal);

  // ── Exclusion por sitio ───────────────────────────────────────────────────
  store.siteExcluded = [];
  let resp = null;
  mensaje({ type: 'SET_SITE', host: 'WWW.Ejemplo.ES', excluded: true }, 1, (r) => { resp = r; });
  await dormir(10);
  comprobar('el host se normaliza (sin www y en minusculas)',
    JSON.stringify(store.siteExcluded) === JSON.stringify(['ejemplo.es']));
  comprobar('se levanta una regla de red que exime al sitio',
    sesionRules.length === 1 && sesionRules[0].action.type === 'allowAllRequests' &&
    sesionRules[0].condition.requestDomains[0] === 'ejemplo.es');
  comprobar('la regla de exencion pisa a las de bloqueo (prioridad alta)',
    sesionRules[0].priority === 10000);

  mensaje({ type: 'SET_SITE', host: 'ejemplo.es', excluded: false }, 1, () => {});
  await dormir(10);
  comprobar('quitar la exclusion retira la regla de red', sesionRules.length === 0);

  mensaje({ type: 'SET_SITE', host: '', excluded: true }, 1, () => {});
  mensaje({ type: 'SET_SITE', host: 'x.es', excluded: 'si' }, 1, () => {});
  await dormir(10);
  comprobar('SET_SITE con datos invalidos no hace nada', sesionRules.length === 0);

  // ── Atajos de teclado ─────────────────────────────────────────────────────
  const pestana = { id: 7, url: 'https://www.ejemplo.es/una/pagina' };

  store.siteExcluded = [];
  aPestana.length = 0; acciones.length = 0; recargada = null;
  disparar('command', 'sx-toggle-site', pestana);
  await dormir(20);
  comprobar('Alt+Shift+S excluye el sitio actual',
    JSON.stringify(store.siteExcluded) === JSON.stringify(['ejemplo.es']));
  comprobar('y levanta la regla de red', sesionRules.length === 1);
  comprobar('y avisa de lo que ha hecho',
    acciones.some(a => a[0] === 'notificar' && a[1] === 'ShieldX'));
  comprobar('y recarga la pestana para que se note', recargada === 7);

  disparar('command', 'sx-toggle-site', pestana);
  await dormir(20);
  comprobar('pulsarlo otra vez lo reactiva',
    JSON.stringify(store.siteExcluded) === JSON.stringify([]));
  comprobar('y retira la regla de red', sesionRules.length === 0);

  aPestana.length = 0;
  disparar('command', 'sx-pick', pestana);
  comprobar('Alt+Shift+X arranca el modo senalar',
    aPestana.some(([id, m]) => id === 7 && m.type === 'PICK_START'));

  aPestana.length = 0;
  disparar('command', 'sx-cookie-show', pestana);
  comprobar('el atajo de cookies pide mostrar el aviso',
    aPestana.some(([id, m]) => id === 7 && m.type === 'COOKIE_SHOW'));

  // En paginas que no son la web de verdad no hay sitio que excluir.
  const antesLista = JSON.stringify(store.siteExcluded);
  for (const u of ['chrome://extensions/', 'chrome-extension://abc/x.html',
                   'file:///C:/x.html', 'about:blank', 'data:text/html,x']) {
    disparar('command', 'sx-toggle-site', { id: 8, url: u });
  }
  await dormir(20);
  comprobar('en paginas internas / file: / data: el atajo no toca nada',
    JSON.stringify(store.siteExcluded) === antesLista);

  // Sin pestana no puede pasar nada raro.
  let exploto = false;
  try { disparar('command', 'sx-toggle-site', null); } catch (_) { exploto = true; }
  comprobar('un atajo sin pestana no lanza', !exploto);

  // ── SYNC_RULES (lo manda el popup al importar ajustes) ────────────────────
  store.siteExcluded = ['importado.es', 'otro.com'];
  sesionRules = [];
  mensaje({ type: 'SYNC_RULES' }, 1);
  await dormir(20);
  comprobar('SYNC_RULES levanta las reglas de los sitios importados',
    sesionRules.length === 2);

  // ── antiAdblockWalls viaja en las estadisticas ────────────────────────────
  let stats = null;
  store.antiAdblockWalls = false;
  mensaje({ type: 'GET_STATS', tabId: 1 }, 1, (r) => { stats = r; });
  await dormir(20);
  comprobar('GET_STATS informa del interruptor de los muros',
    stats && stats.antiAdblockWalls === false);

  console.log(fallos === 0 ? '\nTodo correcto' : `\n${fallos} fallo(s)`);
  process.exit(fallos === 0 ? 0 : 1);
})();
