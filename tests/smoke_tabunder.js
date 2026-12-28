// Pestaña rezagada (tab-under): una web abre lo pedido en una pestaña nueva y
// cambia la de origen por otra web. ShieldX debe devolverla y avisar, sin
// estorbar la navegación normal ni los inicios de sesión con ventana.
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'background.js'), 'utf8');

let fallos = 0;
function comprobar(desc, ok) {
  console.log((ok ? 'OK   ' : 'FALLO') + '  ' + desc);
  if (!ok) fallos++;
}

// Stub tolerante: cualquier API que no se defina aquí es un oyente/función muda.
const oyentes = {};
function mudo(ruta) {
  return new Proxy(function () {}, {
    get(_, k) {
      if (k === 'addListener') return (f) => { (oyentes[ruta] = oyentes[ruta] || []).push(f); };
      return mudo(ruta + '.' + String(k));
    },
    apply(_, __, args) { const cb = args.find(a => typeof a === 'function'); if (cb) cb(); return mudo(ruta + '()'); },
  });
}
const disparar = (ruta, ...a) => { for (const f of oyentes[ruta] || []) f(...a); };

const store = { enabled: true, guardEnabled: true, siteExcluded: [] };
const urls = { 1: 'https://descargas.example/pelicula', 2: 'about:blank' };
const actualizadas = [];
let activa = 0;
const aPestana = [];
const real = {
  runtime: { id: 'test', lastError: null },
  storage: { local: {
    get(keys, cb) { const o = {}; for (const k of [].concat(keys)) o[k] = store[k]; cb(o); },
    set(o, cb) { Object.assign(store, o); if (cb) cb(); },
  } },
  tabs: {
    get(id, cb) { cb({ id, url: urls[id], active: id === activa }); },
    update(id, o, cb) { actualizadas.push([id, o.url]); if (cb) cb(); },
    sendMessage(id, msg, opt, cb) { aPestana.push([id, msg]); if (cb) cb(); },
  },
};
function stub(obj, ruta) {
  return new Proxy(obj, { get(t, k) {
    if (k in t) return (t[k] && typeof t[k] === 'object') ? stub(t[k], ruta + '.' + k) : t[k];
    return mudo(ruta + '.' + String(k));
  } });
}
global.chrome = stub(real, 'chrome');
new Function(src)();

const msg = (m, tabId) => disparar('chrome.runtime.onMessage', m, { id: 'test', tab: { id: tabId } }, () => {});
const abre = (origen, nueva) => disparar('chrome.webNavigation.onCreatedNavigationTarget', { sourceTabId: origen, tabId: nueva });
// La web navega desde dentro: Chrome trae initiator (el origen de la página).
const navega = (tab, url) => {
  disparar('chrome.webNavigation.onBeforeNavigate', { tabId: tab, frameId: 0, url });
  disparar('chrome.webRequest.onBeforeRequest', { tabId: tab, type: 'main_frame', url, initiator: 'https://descargas.example' });
};
// Navegación lanzada por el navegador (barra, Claude in Chrome con tabs.update,
// Codex in Chrome con Page.navigate): sin initiator.
const navegaExterna = (tab, url) => {
  disparar('chrome.webNavigation.onBeforeNavigate', { tabId: tab, frameId: 0, url });
  disparar('chrome.webRequest.onBeforeRequest', { tabId: tab, type: 'main_frame', url });
};
const carga = (tab) => disparar('chrome.webNavigation.onCompleted', { tabId: tab, frameId: 0 });

// 1. El ataque: abre pestaña nueva y la de origen se va a otro sitio.
abre(1, 2);
navega(1, 'https://estafa.example/virus');
comprobar('la pestaña rezagada se devuelve a la página que tenía',
  actualizadas.some(([id, u]) => id === 1 && u === urls[1]));
carga(1);
comprobar('al recargar sale el globito con el destino bloqueado',
  aPestana.some(([id, m]) => id === 1 && m.type === 'SX_GLOBO' && m.kind === 'tabunder' && /estafa/.test(m.url)));

// 2. Dentro del mismo sitio se deja ("gracias por descargar", paso 2 de un
//    trámite…): el tab-under de verdad manda a OTRO sitio.
actualizadas.length = 0;
abre(1, 3);
navega(1, 'https://www.descargas.example/gracias');
disparar('chrome.webNavigation.onCommitted', { tabId: 1, frameId: 0, url: 'https://www.descargas.example/gracias' });
comprobar('cambiar la pestaña dentro del mismo sitio no se bloquea', actualizadas.length === 0);

// 2c. Pero si el mismo sitio era un trampolín (/out?u=…) que acaba en otro, sí.
actualizadas.length = 0;
abre(1, 12);
navega(1, 'https://descargas.example/out?u=estafa');
disparar('chrome.webNavigation.onCommitted', { tabId: 1, frameId: 0, url: 'https://estafa.example/tras-trampolin' });
comprobar('trampolin del mismo sitio que termina en otra web: se devuelve',
  actualizadas.some(([id, u]) => id === 1 && u === urls[1]));
carga(1);

// 2d. Recargar la misma página no es cambiar de web.
actualizadas.length = 0;
abre(1, 13);
navega(1, urls[1] + '#arriba');
disparar('chrome.webNavigation.onCommitted', { tabId: 1, frameId: 0, url: urls[1] });
comprobar('recargar la misma pagina no se toma por pestaña rezagada', actualizadas.length === 0);

// 2b. Login con ventana: la ventana se cierra sola y la original continúa.
actualizadas.length = 0;
abre(1, 9);
disparar('chrome.tabs.onRemoved', 9);
navega(1, 'https://descargas.example/sesion-iniciada');
comprobar('si la pestaña nueva ya se cerro (login, pago) la original continua',
  actualizadas.length === 0);
disparar('chrome.webNavigation.onCommitted', { tabId: 1, frameId: 0 });

// 3. El usuario vuelve y pulsa un enlace a otra web: es suyo, pasa.
actualizadas.length = 0;
abre(1, 4);
const t0 = Date.now(); while (Date.now() - t0 < 350) {}   // el clic llega después
msg({ type: 'GESTURE' }, 1);
navega(1, 'https://otra-web.example/');
comprobar('con un clic tuyo después, la navegación es tuya', actualizadas.length === 0);

// 3b. Ctrl+clic en un enlace y, enseguida (<300 ms), un clic normal en otro:
//     el clic es posterior a la apertura, así que la navegación es tuya.
disparar('chrome.webNavigation.onCommitted', { tabId: 1, frameId: 0, url: 'https://otra-web.example/' });
actualizadas.length = 0;
abre(1, 14);
const t1 = Date.now(); while (Date.now() - t1 < 5) {}
msg({ type: 'GESTURE', t: Date.now() }, 1);
navega(1, 'https://otra-web.example/rapido');
comprobar('clic rapido justo despues de abrir una pestaña: la navegacion es tuya',
  actualizadas.length === 0);
disparar('chrome.webNavigation.onCommitted', { tabId: 1, frameId: 0, url: 'https://otra-web.example/rapido' });

// 3c. El clic que ABRIÓ la pestaña (anterior a la apertura) no autoriza.
actualizadas.length = 0;
msg({ type: 'GESTURE', t: Date.now() - 20 }, 1);
abre(1, 15);
navega(1, 'https://estafa.example/tras-clic');
comprobar('el propio clic que abrio la pestaña no autoriza el cambio',
  actualizadas.some(([id, u]) => id === 1 && u === urls[1]));
carga(1);

// 4. Una pestaña que no ha abierto nada navega libre.
actualizadas.length = 0;
navega(7, 'https://cualquiera.example/');
comprobar('sin pestaña abierta antes no hay bloqueo', actualizadas.length === 0);

// 5. "Ir igualmente" deja pasar ese destino una vez.
actualizadas.length = 0;
abre(1, 5);
navega(1, 'https://estafa.example/b');
msg({ type: 'TABUNDER_ALLOW', url: 'https://estafa.example/b' }, 1);
const ultimo = actualizadas[actualizadas.length - 1];
navega(1, 'https://estafa.example/b');
comprobar('Ir igualmente navega al destino y no se vuelve a bloquear',
  ultimo && ultimo[1] === 'https://estafa.example/b' && actualizadas.length === 2);

// 6. Con la protección apagada o el sitio excluido, nada.
actualizadas.length = 0;
store.guardEnabled = false;
abre(1, 6); navega(1, 'https://estafa.example/c');
comprobar('con el anti-redirección apagado no se toca', actualizadas.length === 0);
store.guardEnabled = true; store.siteExcluded = ['descargas.example'];
abre(1, 8); navega(1, 'https://estafa.example/d');
comprobar('en un sitio excluido no se toca', actualizadas.length === 0);

// 7. El agente (o tú en la barra) navega la pestaña de origen: no es la web, pasa.
disparar('chrome.webNavigation.onCommitted', { tabId: 1, frameId: 0, url: 'https://estafa.example/d' });
store.siteExcluded = [];
actualizadas.length = 0;
abre(1, 10);
navegaExterna(1, 'https://otra-web.example/lo-que-pidio-el-agente');
comprobar('Claude/Codex in Chrome (navegación sin initiator) no se toma por pestaña rezagada',
  actualizadas.length === 0);
disparar('chrome.webNavigation.onCommitted', { tabId: 1, frameId: 0, url: 'https://otra-web.example/lo-que-pidio-el-agente' });

// 8. Atrás/adelante desde caché no pasa por la red: se decide al confirmarse.
actualizadas.length = 0;
abre(1, 11);
disparar('chrome.webNavigation.onBeforeNavigate', { tabId: 1, frameId: 0, url: 'https://estafa.example/cache' });
disparar('chrome.webNavigation.onCommitted', { tabId: 1, frameId: 0, url: 'https://estafa.example/cache' });
comprobar('una rezagada servida desde caché (sin webRequest) también se devuelve',
  actualizadas.some(([id, u]) => id === 1 && u === urls[1]));

// 9. Pestaña a la vista: Atrás y la barra son tuyos; lo demás sigue sin colar.
const confirma = (tab, url, q) => disparar('chrome.webNavigation.onCommitted', { tabId: tab, frameId: 0, url, transitionQualifiers: q || [] });
activa = 1;
actualizadas.length = 0;
abre(1, 12); navega(1, 'https://buscador.example/lista'); confirma(1, 'https://buscador.example/lista', ['forward_back']);
comprobar('tu botón Atrás a otro sitio no se revierte', actualizadas.length === 0);
abre(1, 13); navega(1, 'https://estafa.example/e');
comprobar('a la vista se espera a confirmar', actualizadas.length === 0);
confirma(1, 'https://estafa.example/e');
comprobar('y si no fuiste tú, se devuelve', actualizadas.some(([id]) => id === 1));
activa = 0;

// 10. Pago e inicio de sesión tras abrir una ventana (factura, condiciones…).
actualizadas.length = 0;
for (const d of ['https://www.paypal.com/checkout', 'https://sis.redsys.es/sis/realizarPago', 'https://pasarela.clave.gob.es/', 'https://accounts.google.com/o/oauth2/auth']) {
  abre(1, 14); navega(1, d); confirma(1, d);
}
comprobar('pasarelas de pago e inicios de sesión no se revierten', actualizadas.length === 0);
abre(1, 15); navega(1, 'https://paypal.com.estafa.example/x');
comprobar('un dominio que imita a PayPal sí', actualizadas.length === 1);

// Los contadores se guardan en lote a los 500 ms, sin perder ninguno.
setTimeout(() => {
  comprobar('cada redirección bloqueada cuenta, aunque lleguen seguidas',
    store.redirectsBlocked >= 2 && store.redirectsBlocked === store.blockedTotal);
  process.exit(fallos ? 1 : 0);
}, 700);
