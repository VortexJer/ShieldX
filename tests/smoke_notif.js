// Permiso de notificaciones: las redes de "push ads" lo piden sin que el
// usuario toque nada. guard.js solo lo deja pedir tras un clic en un control.
const fs = require('fs');
const ruta = require('path').join(__dirname, '..', 'guard.js');

let fallos = 0;
function comprobar(desc, ok) {
  console.log((ok ? 'OK   ' : 'FALLO') + '  ' + desc);
  if (!ok) fallos++;
}

const handlers = {};
let pedidasReales = 0, suscripcionesReales = 0;
global.HTMLElement = class { click() {} };
global.HTMLAnchorElement = class extends global.HTMLElement {};
global.HTMLFormElement = class extends global.HTMLElement { submit() {} };
global.CustomEvent = class { constructor(t, o) { this.type = t; Object.assign(this, o); } };
global.DOMException = class extends Error { constructor(m, n) { super(m); this.name = n; } };
global.document = { documentElement: { getAttribute: () => '1', setAttribute() {} } };
global.location = { href: 'https://push-ads.example/', hostname: 'push-ads.example' };
global.getComputedStyle = () => ({ cursor: 'auto' });
global.Notification = {
  permission: 'default',
  requestPermission() { pedidasReales++; return Promise.resolve('granted'); },
};
global.PushManager = class { subscribe() { suscripcionesReales++; return Promise.resolve({}); } };
const bloqueos = [];
global.window = {
  location: global.location, innerWidth: 1280, innerHeight: 800,
  Notification: global.Notification, PushManager: global.PushManager,
  addEventListener(t, f) { (handlers[t] = handlers[t] || []).push(f); },
  dispatchEvent(e) { if (e.type === '__shieldx_guard_block') bloqueos.push(e.detail); return true; },
  open() { return {}; },
};
global.window.top = global.window;
new Function('window', fs.readFileSync(ruta, 'utf8')).call(global.window, global.window);

const boton = { closest: (q) => (q.includes('button') ? boton : null), matches: () => true, nodeType: 1 };
const fondo = { closest: () => null, matches: () => false, nodeType: 1 };
const gesto = (target) => {
  for (const f of handlers['pointerdown'] || []) f({ isTrusted: true, target, composedPath: () => [target] });
};

(async () => {
  // 1. Nada más cargar, sin tocar nada.
  let r = await Notification.requestPermission();
  comprobar('sin gesto: la peticion no llega al navegador', pedidasReales === 0);
  comprobar('y la pagina recibe "default" (como cerrar el cuadro)', r === 'default');
  comprobar('y se avisa', bloqueos.some(b => b.kind === 'notificaciones'));

  // 2. La forma antigua, con callback.
  let porCb = null;
  Notification.requestPermission((x) => { porCb = x; });
  comprobar('la forma con callback tambien recibe "default"', porCb === 'default' && pedidasReales === 0);

  // 3. Clic en el fondo de la página: no es pedirlo.
  gesto(fondo);
  await Notification.requestPermission();
  comprobar('clic en el fondo no autoriza la peticion', pedidasReales === 0);

  // 4. Clic en un botón de verdad ("Activar avisos"): pasa.
  gesto(boton);
  r = await Notification.requestPermission();
  comprobar('tras pulsar un boton, la peticion llega al navegador', pedidasReales === 1 && r === 'granted');

  // 5. Suscripción push sin permiso y sin gesto: rechazada.
  const pm = new PushManager();
  let rechazada = false;
  const antes = Date.now;
  Date.now = () => antes() + 60000;   // el gesto anterior ya caducó
  try { await pm.subscribe({}); } catch (e) { rechazada = e.name === 'NotAllowedError'; }
  comprobar('suscripcion push sin gesto ni permiso: rechazada', rechazada && suscripcionesReales === 0);

  // 6. Con el permiso ya concedido antes (tu correo), se deja.
  Notification.permission = 'granted';
  await pm.subscribe({});
  comprobar('con permiso concedido de antes, la suscripcion pasa', suscripcionesReales === 1);
  Date.now = antes;

  // 7. Iframe de otro sitio (Meet dentro de Gmail): Chrome no enseña el cuadro,
  //    así que ni se corta ni se avisa.
  Notification.permission = 'default';
  global.window.top = { location: { get origin() { throw new Error('otro origen'); } } };
  const avisos = bloqueos.length, reales = pedidasReales;
  await Notification.requestPermission();
  comprobar('en un iframe de otro sitio no se avisa de nada', bloqueos.length === avisos && pedidasReales === reales + 1);

  console.log(fallos === 0 ? '\nTodo correcto' : `\n${fallos} fallo(s)`);
  process.exit(fallos === 0 ? 0 : 1);
})();
