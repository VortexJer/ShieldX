// Comprueba la política de guard.js: qué ventanas y navegaciones deja pasar y
// cuáles corta. Es el fichero que envuelve APIs globales, así que un fallo aquí
// rompe páginas legítimas.
const fs = require('fs');
const path = require('path').join(__dirname, '..', 'guard.js');

let fallos = 0;
function comprobar(desc, ok) {
  console.log((ok ? 'OK   ' : 'FALLO') + '  ' + desc);
  if (!ok) fallos++;
}

// ── Stubs ───────────────────────────────────────────────────────────────────
const handlers = {};
let guardAttr = '1';
let aperturasReales = 0;
let navegacionesReales = [];
const bloqueos = [];

// El contador del click nativo se instala ANTES de cargar guard.js: si se hace
// después se sobrescribe su envoltorio y el test mide otra cosa.
let clicNativo = 0;
global.HTMLElement = class HTMLElement {
  constructor() { this.isConnected = true; }
  click() { clicNativo++; }
  getAttribute() { return null; }
  closest() { return null; }
  hasAttribute() { return false; }
};
global.HTMLAnchorElement = class HTMLAnchorElement extends global.HTMLElement {};
global.HTMLFormElement = class HTMLFormElement extends global.HTMLElement {
  submit() {}
};
global.Location = class Location {
  assign(url) { navegacionesReales.push(['assign', url]); }
  replace(url) { navegacionesReales.push(['replace', url]); }
};
global.CustomEvent = class CustomEvent {
  constructor(type, opts) { this.type = type; Object.assign(this, opts); }
};

global.document = {
  documentElement: { getAttribute: () => guardAttr },
};
global.location = { href: 'https://sitio-pirata.example/ver/pelicula', hostname: 'sitio-pirata.example' };
global.window = {
  location: global.location,
  innerWidth: 1280, innerHeight: 800,
  addEventListener(type, fn) { (handlers[type] = handlers[type] || []).push(fn); },
  dispatchEvent(e) { if (e.type === '__shieldx_guard_block') bloqueos.push(e.detail); return true; },
  open(url) { aperturasReales++; return { real: true, url }; },
};
// El cursor computado se lee de la propiedad `cursor` del stub.
global.getComputedStyle = (el) => ({ cursor: (el && el.cursor) || 'auto' });

const locationAssignOriginal  = global.Location.prototype.assign;
const locationReplaceOriginal = global.Location.prototype.replace;

new Function('window', fs.readFileSync(path, 'utf8')).call(global.window, global.window);

// ── Utilidades del test ─────────────────────────────────────────────────────
const boton = Object.assign(new global.HTMLElement(), {
  closest: (sel) => (sel.includes('button') ? boton : null),
});
const fondo = Object.assign(new global.HTMLElement(), { closest: () => null });

function gesto(target, path) {
  for (const fn of handlers['pointerdown'] || []) {
    fn({
      isTrusted: true, target,
      composedPath: path ? () => path : undefined,
    });
  }
}
// Un elemento que responde a matches() como lo haria el navegador.
function nodoQueCasa(selectorEsperado) {
  return Object.assign(new global.HTMLElement(), {
    nodeType: 1,
    matches: (sel) => sel.includes(selectorEsperado),
    closest: () => null,
  });
}

// ── Casos ───────────────────────────────────────────────────────────────────
// 1. Sin ningún gesto: la ventana se corta.
let r = global.window.open('https://porno-scam.example');
comprobar('sin gesto, window.open se bloquea', aperturasReales === 0 && r && !r.real);
comprobar('devuelve una ventana inerte, no null', !!r && typeof r.focus === 'function' && r.closed === false);
comprobar('el bloqueo se reporta', bloqueos.length === 1 && bloqueos[0].kind === 'popup');

// 2. Clic real sobre un botón: la primera ventana pasa.
gesto(boton);
r = global.window.open('https://destino-legitimo.example');
comprobar('con clic en un botón, la ventana se permite', aperturasReales === 1 && r.real === true);

// 3. El mismo gesto no puede abrir una segunda (ráfaga de pop-unders).
r = global.window.open('https://porno-scam.example');
comprobar('segunda ventana del mismo clic, bloqueada', aperturasReales === 1 && !r.real);

// 4. Clic sobre el fondo de la página: no cuenta como intención.
gesto(fondo);
r = global.window.open('https://porno-scam.example');
comprobar('clic sobre el fondo no autoriza ventanas', aperturasReales === 1 && !r.real);

// 5. Location NO se parchea: en Chrome real location.assign/replace son
//    propiedades propias no configurables y el parche al prototipo no
//    intercepta nada. Si alguien lo reintroduce, este test lo delata para que
//    no vuelva la falsa sensacion de proteccion.
comprobar('Location.prototype.assign queda intacto (via inparcheable)',
  global.Location.prototype.assign === locationAssignOriginal);
comprobar('Location.prototype.replace queda intacto (via inparcheable)',
  global.Location.prototype.replace === locationReplaceOriginal);

// 6. Anchor sintético creado al vuelo, el otro clásico del pop-under.
const a = new global.HTMLAnchorElement();
a.isConnected = false;                 // creado con createElement, nunca insertado
a.href = 'https://scam.example';
a.getAttribute = () => '_blank';
clicNativo = 0;
gesto(fondo);                          // gesto que no autoriza
a.click();
comprobar('anchor sintético con target=_blank, bloqueado', clicNativo === 0);

// Y el enlace normal en el que pulsa el usuario debe seguir funcionando.
const enlaceReal = new global.HTMLAnchorElement();
enlaceReal.getAttribute = () => null;  // sin target
clicNativo = 0;
enlaceReal.click();
comprobar('un enlace normal sigue funcionando', clicNativo === 1);

// 7. Botón hecho con <div> (React y compañía): cursor pointer y tamaño de
//    control. Antes parecía muerto: su pop-up salía bloqueado.
const divBoton = Object.assign(new global.HTMLElement(), {
  closest: () => null, cursor: 'pointer', parentElement: null,
  getBoundingClientRect: () => ({ width: 140, height: 44 }),
});
aperturasReales = 0;
gesto(divBoton);
r = global.window.open('https://oauth.example/popup');
comprobar('clic en botón <div> con cursor pointer autoriza la ventana',
  aperturasReales === 1 && r.real === true);

// 8. La trampa clásica: pointer en una capa a pantalla completa.
const capa = Object.assign(new global.HTMLElement(), {
  closest: () => null, cursor: 'pointer', parentElement: null,
  getBoundingClientRect: () => ({ width: 1280, height: 800 }),
});
gesto(capa);
r = global.window.open('https://porno-scam.example');
comprobar('pointer a pantalla completa NO autoriza', aperturasReales === 1 && !r.real);

// 9. Pointer heredado de un body{cursor:pointer} (otra variante de la trampa).
const cuerpo = Object.assign(new global.HTMLElement(), { cursor: 'pointer' });
global.document.body = cuerpo;
const hijoPequeno = Object.assign(new global.HTMLElement(), {
  closest: () => null, cursor: 'pointer', parentElement: cuerpo,
  getBoundingClientRect: () => ({ width: 60, height: 20 }),
});
gesto(hijoPequeno);
r = global.window.open('https://porno-scam.example');
comprobar('pointer heredado del body NO autoriza', aperturasReales === 1 && !r.real);

// 10. Descarga programática: <a> con blob creado al vuelo tras un gesto
//     cualquiera (el botón "Exportar"). Antes se bloqueaba y el botón moría.
const descarga = new global.HTMLAnchorElement();
descarga.isConnected = false;
descarga.href = 'blob:https://app.example/uuid';
descarga.getAttribute = () => null;
clicNativo = 0;
gesto(fondo);
descarga.click();
comprobar('descarga blob programática tras un gesto, permitida', clicNativo === 1);

// 11. Shadow DOM: el evento se re-apunta al host del componente, asi que
//     e.target NO es el boton. Con composedPath() si se ve, y su ventana debe
//     abrirse. Sin esto, un <button> dentro de un web component parece muerto.
const hostShadow = Object.assign(new global.HTMLElement(), {
  nodeType: 1, matches: () => false, closest: () => null,
});
const botonEnShadow = nodoQueCasa('button');
aperturasReales = 0;
gesto(hostShadow, [botonEnShadow, hostShadow]);
r = global.window.open('https://oauth.example/popup');
comprobar('boton dentro de shadow DOM autoriza la ventana',
  aperturasReales === 1 && r.real === true);

// 12. Y el clic en el fondo dentro de un shadow DOM sigue sin autorizar.
const fondoEnShadow = Object.assign(new global.HTMLElement(), {
  nodeType: 1, matches: () => false, closest: () => null,
});
gesto(hostShadow, [fondoEnShadow, hostShadow]);
r = global.window.open('https://porno-scam.example');
comprobar('fondo dentro de shadow DOM no autoriza', aperturasReales === 1 && !r.real);

// 13. Gesto de teclado (Enter sobre un boton): cuenta igual que el raton.
aperturasReales = 0;
for (const fn of handlers['keydown'] || []) fn({ isTrusted: true, target: boton });
r = global.window.open('https://destino-legitimo.example');
comprobar('Enter sobre un boton autoriza la ventana', aperturasReales === 1 && r.real === true);

// 14. Evento sintetico (isTrusted false): no autoriza nada.
aperturasReales = 0;
for (const fn of handlers['pointerdown'] || []) fn({ isTrusted: false, target: boton });
r = global.window.open('https://porno-scam.example');
comprobar('clic sintetico (isTrusted=false) no autoriza', aperturasReales === 0 && !r.real);

// 15. Anchor suelto SIN target: navega en ESTA pestaña (botones "Descargar"
//     que primero hablan con el servidor). No abre nada: no se toca.
const sueltoHttp = new global.HTMLAnchorElement();
sueltoHttp.isConnected = false;
sueltoHttp.href = 'https://scam.example/x';
sueltoHttp.getAttribute = () => null;
clicNativo = 0;
gesto(fondo);
sueltoHttp.click();
comprobar('anchor suelto sin target navega en la misma pestaña: se deja', clicNativo === 1);

// 15b. Pero con target=_blank hacia otro sitio y sin gesto valido, bloqueado.
const sueltoBlank = new global.HTMLAnchorElement();
sueltoBlank.isConnected = false;
sueltoBlank.href = 'https://scam.example/y';
sueltoBlank.getAttribute = (k) => (k === 'target' ? '_blank' : null);
clicNativo = 0;
gesto(fondo);
sueltoBlank.click();
comprobar('anchor suelto _blank hacia otro sitio sin gesto valido, bloqueado', clicNativo === 0);

// 16. Anchor CONECTADO y sin target: es un enlace normal, jamas se toca.
const anclaNormal = new global.HTMLAnchorElement();
anclaNormal.isConnected = true;
anclaNormal.href = 'https://sitio.example/articulo';
anclaNormal.getAttribute = () => null;
clicNativo = 0;
gesto(fondo);
anclaNormal.click();
comprobar('anchor conectado sin target funciona aunque el gesto no autorice', clicNativo === 1);

// 17. Formulario normal (sin target=_blank) nunca se bloquea.
const formNormal = new global.HTMLFormElement();
formNormal.getAttribute = () => null;
let enviado = 0;
global.HTMLFormElement.prototype.constructor;
formNormal.action = 'https://sitio.example/buscar';
const submitOriginal = global.HTMLFormElement.prototype.submit;
let paso = false;
try { formNormal.submit(); paso = true; } catch (_) {}
comprobar('form normal (sin target=_blank) se envia siempre', paso === true);

// 18. El "play" de las webs de streaming: un div del tamano del reproductor con
//     cursor pointer y un <video> dentro. Es LA puerta del pop-under.
const zonaPlay = Object.assign(new global.HTMLElement(), {
  closest: () => null, cursor: 'pointer', parentElement: null,
  querySelector: (sel) => (sel.includes('video') ? {} : null),
  getBoundingClientRect: () => ({ width: 700, height: 400 }),
});
aperturasReales = 0;
gesto(zonaPlay);
r = global.window.open('https://porno-scam.example');
comprobar('clic en el reproductor (div con video dentro) NO autoriza',
  aperturasReales === 0 && !r.real);

// 19. Un panel grande con pointer pero sin video tampoco: un boton no ocupa
//     un cuarto de la pantalla.
const panelGrande = Object.assign(new global.HTMLElement(), {
  closest: () => null, cursor: 'pointer', parentElement: null,
  getBoundingClientRect: () => ({ width: 800, height: 500 }),
});
gesto(panelGrande);
r = global.window.open('https://porno-scam.example');
comprobar('un "boton" de 800x500 no cuela como control', aperturasReales === 0 && !r.real);

// 20. Y el boton grande de verdad ("DESCARGAR", 400x100) sigue valiendo.
const botonGrande = Object.assign(new global.HTMLElement(), {
  closest: () => null, cursor: 'pointer', parentElement: null,
  getBoundingClientRect: () => ({ width: 400, height: 100 }),
});
gesto(botonGrande);
r = global.window.open('https://destino-legitimo.example');
comprobar('un boton grande de verdad (400x100) sigue autorizando',
  aperturasReales === 1 && r.real === true);

// 21. Margenes por tipo de gesto. Un <button> de verdad da 5 s (pasarelas de
//     pago y OAuth abren su ventana despues de hablar con el servidor); la
//     heuristica del cursor se queda en 1,5 s.
const reloj = Date.now;
let ahora = reloj();
Date.now = () => ahora;

aperturasReales = 0;
gesto(boton);                       // gesto FUERTE
ahora += 3000;                      // el servidor tarda 3 s
r = global.window.open('https://pasarela-de-pago.example');
comprobar('boton real: la ventana pasa aunque tarde 3 s',
  aperturasReales === 1 && r.real === true);

gesto(boton);
ahora += 6000;                      // 6 s ya es demasiado
r = global.window.open('https://tarde.example');
comprobar('boton real: a los 6 s ya no autoriza', aperturasReales === 1 && !r.real);

const divBoton2 = Object.assign(new global.HTMLElement(), {
  closest: () => null, cursor: 'pointer', parentElement: null,
  getBoundingClientRect: () => ({ width: 140, height: 44 }),
});
aperturasReales = 0;
gesto(divBoton2);                   // gesto DEBIL (solo cursor pointer)
ahora += 3000;
r = global.window.open('https://scam.example');
comprobar('div con pointer: a los 3 s ya no autoriza (margen corto)',
  aperturasReales === 0 && !r.real);

gesto(divBoton2);
ahora += 500;
r = global.window.open('https://destino.example');
comprobar('div con pointer: dentro de 1,5 s si autoriza',
  aperturasReales === 1 && r.real === true);

Date.now = reloj;

// 21b. window.open(url, '_self') navega aquí: no es un pop-up, ni sin gesto.
let reloj2 = Date.now() + 3600000;   // una hora después: ningún gesto reciente
Date.now = () => reloj2;
aperturasReales = 0;
r = global.window.open('https://otro.example/paso2', '_self');
comprobar('window.open con _self no se bloquea (no abre ventana)', aperturasReales === 1);

// 21c. Ventana del MISMO sitio tras un clic sobre lo que sea (una tarjeta):
//      el pop-under siempre va a otro sitio.
aperturasReales = 0;
gesto(fondo);
r = global.window.open('/visor/documento.pdf');
comprobar('ventana del mismo sitio tras un clic cualquiera, permitida', aperturasReales === 1);
gesto(fondo);
r = global.window.open('https://cdn.sitio-pirata.example/x');
comprobar('subdominio del mismo sitio tambien cuenta como mismo sitio', aperturasReales === 2);

// 21d. Mismo sitio pero sin gesto ninguno: no.
reloj2 += 60000;
aperturasReales = 0;
r = global.window.open('/sola');
comprobar('ventana del mismo sitio SIN gesto, bloqueada', aperturasReales === 0);

// 21e. Y el clic en el fondo sigue sin autorizar ventanas a OTRO sitio.
gesto(fondo);
r = global.window.open('https://scam.example/z');
comprobar('clic en el fondo no autoriza ventana a otro sitio', aperturasReales === 0);
Date.now = reloj;

// 22. Con el guard apagado no se estorba a nadie.
guardAttr = '0';
aperturasReales = 0;
r = global.window.open('https://lo-que-sea.example');
comprobar('con el guard apagado, todo pasa', aperturasReales === 1 && r.real === true);

guardAttr = '1';

// 23. Dominios de tres piezas: dos webs .co.uk no son la misma web.
{
  const antes = global.location.hostname;
  const prueba = (aqui, alli) => {
    global.location.hostname = aqui;
    aperturasReales = 0;
    gesto(fondo);
    global.window.open('https://' + alli + '/x');
    return aperturasReales === 1;
  };
  comprobar('tienda.co.uk -> anuncio.co.uk es OTRO sitio', !prueba('www.tienda.co.uk', 'anuncio.co.uk'));
  comprobar('uno.github.io -> dos.github.io es OTRO sitio', !prueba('uno.github.io', 'dos.github.io'));
  comprobar('www.tienda.co.uk -> pago.tienda.co.uk es el mismo', prueba('www.tienda.co.uk', 'pago.tienda.co.uk'));
  comprobar('sede.madrid.gob.es -> clave.gob.es (administración) se deja', prueba('sede.hacienda.gob.es', 'pasarela.clave.gob.es'));
  global.location.hostname = antes;
}

// 23b. Destinos de confianza: el clic cae en un iframe (botón de PayPal, "Entrar
// con Google") y la ventana la abre esta página, sin gesto propio.
{
  const reloj = Date.now; Date.now = () => reloj() + 3600000;
  const abre = (url) => { const n = aperturasReales; global.window.open(url); return aperturasReales > n; };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userActivation: { isActive: true, hasBeenActive: true } } });
  comprobar('PayPal con activación del navegador: se abre', abre('https://www.paypal.com/checkoutnow'));
  comprobar('y Google también', abre('https://accounts.google.com/o/oauth2/v2/auth'));
  comprobar('un dominio que imita a PayPal no', !abre('https://paypal.com.estafa.example/'));
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userActivation: { isActive: false, hasBeenActive: false } } });
  comprobar('sin activación, ni PayPal', !abre('https://www.paypal.com/checkoutnow'));
  Date.now = reloj;
}

// 23c. El menú se desmonta al pulsar: la fuerza del clic es la de ese momento.
{
  const opcion = Object.assign(new global.HTMLElement(), { cursor: 'pointer' });
  opcion.closest = (s) => (opcion.isConnected && s.includes('button') ? opcion : null);
  gesto(opcion); opcion.isConnected = false; opcion.cursor = 'auto';
  const n = aperturasReales; global.window.open('https://socio.example/oferta');
  comprobar('opción de menú que desaparece al pulsarla: su ventana se abre', aperturasReales === n + 1);
}

// 24. Analytics bloqueado: los botones que esperan su respuesta funcionan.
(async () => {
  const falla = (src) => handlers.error.forEach(f => f({ target: { tagName: 'SCRIPT', src } }));
  let navego = 0, listo = 0, evento = 0, antes = 0;
  const ga = function () { (ga.q = ga.q || []).push(arguments); };
  global.window.ga = ga;
  ga('create', 'UA-1'); ga(() => { listo++; });
  falla('https://www.google-analytics.com/analytics.js');
  global.window.ga('send', 'event', 'enlace', 'clic', { hitCallback: () => navego++ });
  global.window.dataLayer = [];
  const gtag = function () { global.window.dataLayer.push(arguments); };
  gtag('event', 'compra', { event_callback: () => antes++ });
  falla('https://www.googletagmanager.com/gtag/js?id=G-1');
  gtag('event', 'clic', { event_callback: () => evento++ });
  const intacta = () => {};
  global.window.ga2 = intacta;
  falla('https://otra.example/analytics.js');
  await new Promise(r => setTimeout(r, 30));
  comprobar('ga: ready y hitCallback contestan una vez', listo === 1 && navego === 1);
  comprobar('gtag: event_callback contesta, antes y después del fallo', antes === 1 && evento === 1);
  console.log(fallos === 0 ? '\nTodo correcto' : `\n${fallos} fallo(s)`);
  process.exit(fallos === 0 ? 0 : 1);
})();
