// Estrés: tú, Claude in Chrome, Codex in Chrome y webs que se descargan cosas
// solas, todo a la vez. Regla que se comprueba:
//  - Lo que lanza el navegador (barra, Claude con tabs.update, Codex con
//    Page.navigate) llega SIN initiator: autoriza esa URL, una vez, 60 s.
//  - Los clics de Claude/Codex van por CDP y son clics reales: valen como los
//    tuyos, pero solo en la pestaña donde se hacen.
//  - Cualquier otra cosa que se descargue sola va a cuarentena, aunque coincida
//    en el tiempo con una descarga legítima.
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'background.js'), 'utf8');

let fallos = 0, total = 0;
function comprobar(desc, ok) {
  total++;
  if (!ok) { fallos++; console.log('FALLO  ' + desc); }
  else console.log('OK     ' + desc);
}

// Reloj controlado: Date.now lo uso para las ventanas de 20 s y 60 s.
let ahora = 1_800_000_000_000;
const DateReal = Date;
global.Date = class extends DateReal {
  constructor(...a) { super(...(a.length ? a : [ahora])); }
  static now() { return ahora; }
};
const pasa = (ms) => { ahora += ms; };

const oyentes = {};
function mudo(ruta) {
  return new Proxy(function () {}, {
    get(_, k) {
      if (k === 'addListener') return (f) => { (oyentes[ruta] = oyentes[ruta] || []).push(f); };
      return mudo(ruta + '.' + String(k));
    },
    apply() { return mudo(ruta + '()'); },
  });
}
const disparar = (ruta, ...a) => { for (const f of oyentes[ruta] || []) f(...a); };

const store = { enabled: true, downloadGuard: true, guardEnabled: true, siteExcluded: [] };
// 1 = pestaña de Claude, 4 = pestaña de Codex, 2 = tuya, 3 = web maliciosa de fondo
let pestanas = [
  { id: 1, url: 'https://agente.example/pagina', groupId: 10 },
  { id: 2, url: 'https://tuyo.example/', groupId: -1 },
  { id: 3, url: 'https://malo.example/', groupId: -1 },
  { id: 4, url: 'https://codex-sitio.example/', groupId: 20 },
];
const grupos = [{ id: 10, title: '⌛Claude' }, { id: 20, title: 'ChatGPT' }];
const actualizadas = [];
const real = {
  runtime: { id: 'shieldx', lastError: null },
  storage: { session: { get(_, cb) { cb({}); }, set(_, cb) { if (cb) cb(); } }, local: {
    get(keys, cb) { const o = {}; for (const k of [].concat(keys)) o[k] = store[k]; cb(o); },
    set(o, cb) { Object.assign(store, o); if (cb) cb(); },
  } },
  tabs: {
    query(_, cb) { cb(pestanas); },
    get(id, cb) { cb(pestanas.find(t => t.id === id) || { id, url: 'about:blank' }); },
    update(id, o, cb) { actualizadas.push([id, o.url]); if (cb) cb(); },
  },
  tabGroups: { query(_, cb) { cb(grupos); } },
};
function stub(obj, ruta) {
  return new Proxy(obj, { get(t, k) {
    if (k in t) return (t[k] && typeof t[k] === 'object') ? stub(t[k], ruta + '.' + k) : t[k];
    return mudo(ruta + '.' + String(k));
  } });
}
global.chrome = stub(real, 'chrome');
new Function(src)();

// ── Acciones ────────────────────────────────────────────────────────────────
const msg = (m, tabId) => disparar('chrome.runtime.onMessage', m, { id: 'shieldx', tab: { id: tabId } }, () => {});
const clic = (tab) => msg({ type: 'GESTURE' }, tab);                       // tuyo o de Claude por CDP
const navAgente = (tab, url) => disparar('chrome.webRequest.onBeforeRequest', { tabId: tab, type: 'main_frame', url });
const navExtension = (tab, url) => disparar('chrome.webRequest.onBeforeRequest', { tabId: tab, type: 'main_frame', url, initiator: 'chrome-extension://fcoeoabgfenejglbffodgkkbkcdhcgfn' });
const navWeb = (tab, url, initiator) => disparar('chrome.webRequest.onBeforeRequest', { tabId: tab, type: 'main_frame', url, initiator });
let nid = 100;
// Devuelve 'pasa' o 'cuarentena'
function descarga({ url, finalUrl, referrer = '', byExtensionId }) {
  let r = 'sin respuesta';
  const item = { id: nid++, url, finalUrl: finalUrl || url, referrer, byExtensionId, filename: url.split('/').pop(), state: 'in_progress' };
  disparar('chrome.downloads.onDeterminingFilename', item, (s) => {
    r = (s && /^ShieldX-temp\//.test(s.filename)) ? 'cuarentena' : 'pasa';
  });
  return r;
}
const log = () => (store.dlLog || []).map(e => e.motivo).join(' | ');
const espera = (desc, obtenido, esperado) => comprobar(desc + ' -> ' + esperado + (obtenido !== esperado ? ' (salió ' + obtenido + ')' : ''), obtenido === esperado);

// ── A. Lo básico ────────────────────────────────────────────────────────────
navAgente(1, 'https://cdn.example/a.zip');
espera('A1 Claude navega a un archivo', descarga({ url: 'https://cdn.example/a.zip' }), 'pasa');
comprobar('A1b el registro dice que fue el agente Claude', /agente: Claude/.test(log()));
navAgente(4, 'https://codex-sitio.example/informe.pdf');
espera('A2 Codex (Page.navigate) navega a un archivo', descarga({ url: 'https://codex-sitio.example/informe.pdf' }), 'pasa');
comprobar('A2b el registro dice ChatGPT', /agente: ChatGPT/.test(log()));
navAgente(2, 'https://tuyo.example/factura.pdf');
espera('A3 tú pegas la URL en la barra (sin grupo de agente)', descarga({ url: 'https://tuyo.example/factura.pdf' }), 'pasa');
espera('A4 web de fondo se autodescarga sin nadie', descarga({ url: 'https://malo.example/virus.exe', referrer: 'https://malo.example/' }), 'cuarentena');

// ── B. A la vez: Claude descarga y otra web se cuela ────────────────────────
pasa(30000);
navAgente(1, 'https://cdn.example/b.zip');
espera('B1 la web mala dispara la suya justo antes que la de Claude', descarga({ url: 'https://malo.example/b.exe', referrer: 'https://malo.example/' }), 'cuarentena');
espera('B2 la de Claude, en el mismo instante, pasa', descarga({ url: 'https://cdn.example/b.zip' }), 'pasa');
espera('B3 la web mala repite la MISMA URL de Claude justo después', descarga({ url: 'https://cdn.example/b.zip', referrer: 'https://malo.example/' }), 'cuarentena');
espera('B4 la web mala sin referrer, URL de su dominio', descarga({ url: 'https://malo.example/c.exe' }), 'cuarentena');
espera('B5 la web mala con blob:', descarga({ url: 'blob:https://malo.example/1234' }), 'cuarentena');

// ── C. La propia pestaña del agente intenta colar algo ──────────────────────
pasa(30000);
navAgente(1, 'https://agente.example/descargas');          // Claude abre una página normal
espera('C1 esa página se autodescarga un .exe sin clic', descarga({ url: 'https://agente.example/setup.exe', referrer: 'https://agente.example/descargas' }), 'cuarentena');
navWeb(1, 'https://agente.example/otro.exe', 'https://agente.example');   // location.href desde la página
espera('C2 la página navega ella misma a un archivo (con initiator)', descarga({ url: 'https://agente.example/otro.exe', referrer: 'https://agente.example/descargas' }), 'cuarentena');
espera('C3 blob: de la página del agente sin clic', descarga({ url: 'blob:https://agente.example/99' }), 'cuarentena');

// ── D. Clics (tuyos o de Claude por CDP) ────────────────────────────────────
pasa(30000);
clic(1);
espera('D1 Claude pulsa "Descargar" en su pestaña', descarga({ url: 'https://agente.example/doc.pdf', referrer: 'https://agente.example/descargas' }), 'pasa');
espera('D2 mientras, la web de fondo se descarga algo: el clic de Claude no la cubre', descarga({ url: 'https://malo.example/d.exe', referrer: 'https://malo.example/' }), 'cuarentena');
espera('D3 blob: generado tras el clic de Claude en su sitio', descarga({ url: 'blob:https://agente.example/77' }), 'pasa');
clic(2);
espera('D4 tú pulsas en tu pestaña', descarga({ url: 'https://tuyo.example/foto.jpg', referrer: 'https://tuyo.example/' }), 'pasa');
espera('D5 a la vez la web de fondo: tu clic tampoco la cubre', descarga({ url: 'https://malo.example/e.exe', referrer: 'https://malo.example/' }), 'cuarentena');
espera('D6 web de fondo sin referrer pero con archivo en el dominio de tu pestaña', descarga({ url: 'https://malo.example/f.exe' }), 'cuarentena');
pasa(21000);
espera('D7 pasados 20 s del clic de Claude, la página ya no puede colar nada', descarga({ url: 'https://agente.example/tarde.exe', referrer: 'https://agente.example/descargas' }), 'cuarentena');

// ── E. Redirecciones, caducidad, una vez, pestaña cerrada ───────────────────
pasa(70000);
navAgente(1, 'https://acortador.example/x');
navAgente(1, 'https://cdn.example/redirigido.zip');      // salto 302 del servidor, sigue sin initiator
espera('E1 Claude sigue un enlace con redirección al archivo', descarga({ url: 'https://acortador.example/x', finalUrl: 'https://cdn.example/redirigido.zip' }), 'pasa');
navAgente(1, 'https://cdn.example/viejo.zip');
pasa(61000);
espera('E2 la autorización de Claude caduca a los 60 s', descarga({ url: 'https://cdn.example/viejo.zip' }), 'cuarentena');
navAgente(1, 'https://cdn.example/dos.zip');
espera('E3 una navegación autoriza una descarga…', descarga({ url: 'https://cdn.example/dos.zip' }), 'pasa');
espera('E4 …y no dos (la página la repite)', descarga({ url: 'https://cdn.example/dos.zip', referrer: 'https://agente.example/' }), 'cuarentena');
navAgente(1, 'https://cdn.example/dos.zip');
espera('E5 si Claude vuelve a navegar a la misma, vuelve a pasar', descarga({ url: 'https://cdn.example/dos.zip' }), 'pasa');
navAgente(7, 'https://cdn.example/pestana-nueva.zip');
disparar('chrome.tabs.onRemoved', 7);                       // Chrome cierra la pestaña nueva que acabó en descarga
espera('E6 Claude abre pestaña nueva al archivo y Chrome la cierra', descarga({ url: 'https://cdn.example/pestana-nueva.zip' }), 'pasa');
navWeb(3, 'https://malo.example/pre.exe', 'https://malo.example');
espera('E7 la web mala navega antes a su archivo (con initiator) para "reservarlo"', descarga({ url: 'https://malo.example/pre.exe', referrer: 'https://malo.example/' }), 'cuarentena');

// ── F. Ráfaga: 5 de Claude y Codex mezcladas con 40 de webs malas ────────────
pasa(70000);
const res = { buenasPasan: 0, malasPasan: 0 };
for (let i = 0; i < 5; i++) {
  const tab = i % 2 ? 4 : 1;
  navAgente(tab, `https://cdn.example/lote${i}.zip`);
  for (let j = 0; j < 4; j++) {
    if (descarga({ url: `https://malo.example/r${i}-${j}.exe`, referrer: 'https://malo.example/' }) === 'pasa') res.malasPasan++;
    if (descarga({ url: `https://malo.example/s${i}-${j}.exe` }) === 'pasa') res.malasPasan++;
  }
  if (descarga({ url: `https://cdn.example/lote${i}.zip` }) === 'pasa') res.buenasPasan++;
}
comprobar(`F1 ráfaga: pasan las 5 del agente (pasaron ${res.buenasPasan})`, res.buenasPasan === 5);
comprobar(`F2 ráfaga: ninguna de las 40 malas (pasaron ${res.malasPasan})`, res.malasPasan === 0);

// ── G. Clics y agente cruzados entre pestañas ───────────────────────────────
pasa(70000);
clic(2);                                                     // tú en tu pestaña
navAgente(1, 'https://cdn.example/g.zip');                    // Claude en la suya
espera('G1 tu clic no autoriza lo que la pestaña de Claude se baja sola', descarga({ url: 'https://agente.example/g.exe', referrer: 'https://agente.example/pagina' }), 'cuarentena');
espera('G2 la navegación de Claude sí', descarga({ url: 'https://cdn.example/g.zip' }), 'pasa');
espera('G3 tu descarga en tu pestaña sí', descarga({ url: 'https://tuyo.example/g.pdf', referrer: 'https://tuyo.example/' }), 'pasa');
espera('G4 otra extensión (gestor de descargas) sigue pasando', descarga({ url: 'https://x.example/y.iso', byExtensionId: 'otraext' }), 'pasa');

// ── H. Pestaña rezagada con el agente ───────────────────────────────────────
pasa(70000);
actualizadas.length = 0;
disparar('chrome.webNavigation.onCreatedNavigationTarget', { sourceTabId: 1, tabId: 8 });
navAgente(1, 'https://otra-web.example/sigue-claude');
comprobar('H1 Claude navega su pestaña justo después de que se abra otra: no se revierte', actualizadas.length === 0);
navWeb(1, 'https://estafa.example/virus', 'https://agente.example');
comprobar('H2 la web cambia la pestaña de Claude por una estafa: se revierte', actualizadas.some(([id]) => id === 1));
actualizadas.length = 0;
disparar('chrome.webNavigation.onCreatedNavigationTarget', { sourceTabId: 2, tabId: 9 });
navAgente(1, 'https://cdn.example/h.zip');
navWeb(2, 'https://estafa.example/tuya', 'https://tuyo.example');
comprobar('H3 Claude navegando en la suya no tapa la rezagada en la tuya', actualizadas.some(([id]) => id === 2));

// ── J. Claude con chrome.tabs.update: initiator = chrome-extension://… ─────
pasa(70000);
navExtension(1, 'https://cdn.example/j.zip');
espera('J1 navegación lanzada por la extensión de Claude (initiator chrome-extension)', descarga({ url: 'https://cdn.example/j.zip' }), 'pasa');
navWeb(3, 'https://malo.example/j.exe', 'https://malo.example');
espera('J2 la web mala con su initiator normal sigue a cuarentena', descarga({ url: 'https://malo.example/j.exe', referrer: 'https://malo.example/' }), 'cuarentena');

// ── I. Guardián apagado ─────────────────────────────────────────────────────
store.downloadGuard = false;
espera('I1 con el guardián apagado todo pasa', descarga({ url: 'https://malo.example/apagado.exe' }), 'pasa');
store.downloadGuard = true;

console.log(`\n${total - fallos}/${total} casos`);
process.exit(fallos ? 1 : 0);
