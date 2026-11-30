// "Cancelar y borrar" no puede resucitar: el auxiliar borra en asíncrono y un
// "listar" en vuelo (o un borrado fallido) devolvía el archivo, y el aviso volvía.
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'background.js'), 'utf8');

let fallos = 0, total = 0;
const comprobar = (d, ok) => { total++; if (!ok) fallos++; console.log((ok ? 'OK     ' : 'FALLO  ') + d); };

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

// Auxiliar simulado: el disco tiene estos pendientes; borrar puede "fallar".
let disco = { 'A': { nombre: 'a.exe', origen: 'https://malo.example', desordenado: true },
              'B': { nombre: 'b.pdf', origen: 'https://malo.example', desordenado: true } };
let borradoFalla = false;
const ordenes = [];
let onMsg = null;
const puerto = {
  onMessage: { addListener(f) { onMsg = f; } },
  onDisconnect: { addListener() {} },
  postMessage(m) {
    ordenes.push(m.cmd + (m.id ? ':' + m.id : ''));
    let r = { ok: true };
    if (m.cmd === 'listar') r = { ok: true, pendientes: Object.entries(disco).map(([id, v]) => Object.assign({ id }, v)) };
    if (m.cmd === 'borrar' && !borradoFalla) delete disco[m.id];
    onMsg(Object.assign(r, { rid: m.rid }));
  },
};
const store = {};
const real = {
  runtime: { id: 'shieldx', lastError: null, connectNative: () => puerto, getURL: (p) => 'chrome-extension://shieldx/' + p },
  storage: { local: {
    get(keys, cb) { const o = {}; for (const k of [].concat(keys)) o[k] = store[k]; cb(o); },
    set(o, cb) { Object.assign(store, JSON.parse(JSON.stringify(o))); if (cb) cb(); },
  } },
};
function stub(obj, ruta) {
  return new Proxy(obj, { get(t, k) {
    if (k in t) return (t[k] && typeof t[k] === 'object') ? stub(t[k], ruta + '.' + k) : t[k];
    return mudo(ruta + '.' + String(k));
  } });
}
global.chrome = stub(real, 'chrome');
new Function(src)();

const pagina = { id: 5, url: 'https://malo.example/x' };
function lista() {
  let r = null;
  disparar('chrome.runtime.onMessage', { type: 'DL_LIST' }, { id: 'shieldx', tab: pagina }, (x) => { r = x; });
  return r ? r.lista.map(i => i.id).sort().join(',') : 'sin respuesta';
}
const decidir = (id, permitir) =>
  disparar('chrome.runtime.onMessage', { type: 'DL_DECISION', id, permitir }, { id: 'shieldx', tab: pagina }, () => {});

comprobar('al abrir la página salen los dos pendientes', lista() === 'A,B');

// 1. El borrado falla (archivo ocupado, auxiliar reiniciándose…): antes resucitaba.
borradoFalla = true;
decidir('A', false);
comprobar('A sigue en disco porque el borrado falló', 'A' in disco);
comprobar('pero al recargar la página A NO vuelve a avisar', lista() === 'B');
borradoFalla = false;
ordenes.length = 0;
lista();
comprobar('y ShieldX reintenta borrarlo él solo', ordenes.includes('borrar:A') && !('A' in disco));

// 2. Recarga del service worker: lo decidido se recuerda (storage).
comprobar('lo descartado queda apuntado en storage', store.dlDecididas && store.dlDecididas.A && store.dlDecididas.A.permitir === false);

// 3. Cancelar B con borrado correcto: desaparece y no vuelve.
decidir('B', false);
comprobar('B cancelado: fuera del disco', !('B' in disco));
comprobar('B no vuelve al recargar', lista() === '');

// 4. Un pendiente nuevo sí avisa (no se tapa nada de más).
disco.C = { nombre: 'c.zip', origen: 'https://malo.example', desordenado: true };
comprobar('un pendiente nuevo sí sale', lista() === 'C');

console.log(`\n${total - fallos}/${total} casos`);
process.exit(fallos ? 1 : 0);
