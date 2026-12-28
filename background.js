// ShieldX Background Service Worker v4
// Cambios respecto a v3:
//  - onInstalled ya no borra los contadores al actualizar la extensión.
//  - El service worker es el ÚNICO que escribe contadores: los content scripts
//    envían incrementos. Elimina el doble conteo y las carreras entre frames.
//  - El badge acumula el total de la pestaña (todos sus iframes), no el del
//    último frame que reportó, y se reinicia al navegar.
//  - Lista de sitios excluidos: además de parar el content script, levanta
//    reglas de sesión allowAllRequests para que tampoco actúe la capa de red.

'use strict';

const VALID_MSG_TYPES = new Set([
  'BLOCKED', 'COOKIE_BLOCKED', 'GET_STATS', 'SET_SITE', 'RESET_STATS',
  'GESTURE', 'GUARD_BLOCKED', 'SYNC_RULES', 'DL_DECISION', 'DL_LIST',
  'TABUNDER_ALLOW', 'POPUP_OPEN'
]);

const DEFAULTS = {
  enabled: true,
  ytAdBlock: true,
  ytCalidad: true,        // YouTube a la calidad que llena tu pantalla (mínimo 1080p)
  guardEnabled: true,     // anti pop-under y anti redirección forzada
  downloadGuard: true,    // confirmar descargas que el usuario no ha pedido
  antiAdblockWalls: true, // retirar los muros de "desactiva el bloqueador"
  blockedTotal: 0,
  cookiesBlocked: 0,
  redirectsBlocked: 0,
  siteExcluded: []
};

// tabId -> nº de elementos bloqueados en la carga actual de esa pestaña.
// Si el service worker se recicla se pierde y el badge vuelve a contar desde
// cero en esa pestaña; el total persistente vive en storage.local.
const pageCounts = new Map();

// ── Instalación / actualización ──────────────────────────────────────────────
chrome.runtime.onInstalled.addListener(() => {
  // Rellenar sólo las claves que falten: una actualización no debe borrar
  // los contadores ni la lista de sitios excluidos del usuario.
  chrome.storage.local.get(Object.keys(DEFAULTS), (data) => {
    const patch = {};
    for (const [k, v] of Object.entries(DEFAULTS)) {
      if (data[k] === undefined) patch[k] = v;
    }
    if (Object.keys(patch).length) chrome.storage.local.set(patch);
    syncSiteRules();
    syncMasterRulesets();
  });
});

chrome.runtime.onStartup.addListener(() => { syncSiteRules(); syncMasterRulesets(); });

// ── Interruptor maestro en la capa de red ────────────────────────────────────
// Pausar ShieldX paraba los content scripts, pero los rulesets estáticos de
// declarativeNetRequest seguían bloqueando peticiones: el popup decía PAUSADO y
// la web seguía rota. Ahora los rulesets se apagan y se encienden con el
// interruptor (y quedan guardados por Chrome entre sesiones).
const RULESETS = ['ruleset_ads', 'ruleset_redirect', 'ruleset_cleanurl'];

function syncMasterRulesets() {
  chrome.storage.local.get(['enabled'], (data) => {
    const on = data.enabled !== false;
    const dnr = chrome.declarativeNetRequest;
    if (!dnr || !dnr.updateEnabledRulesets) return;
    dnr.updateEnabledRulesets(
      on ? { enableRulesetIds: RULESETS } : { disableRulesetIds: RULESETS },
      () => void chrome.runtime.lastError);
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if ('enabled' in changes) syncMasterRulesets();
  // Las exclusiones se aplican a la red venga el cambio de donde venga (popup,
  // atajo, importación o edición directa del almacenamiento).
  if ('siteExcluded' in changes) syncSiteRules();
});

// ── Menú contextual: señalar y ocultar desde el clic derecho ─────────────────
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'sx-pick',
    title: 'Ocultar elemento con ShieldX',
    contexts: ['page', 'image', 'link', 'selection', 'video']
  }, () => void chrome.runtime.lastError);
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== 'sx-pick' || !tab || tab.id === undefined) return;
  chrome.tabs.sendMessage(tab.id, { type: 'PICK_START' }, () => void chrome.runtime.lastError);
});

// ── Atajos de teclado ────────────────────────────────────────────────────────
// Alt+Shift+S excluye o reactiva el sitio actual sin abrir el popup, que es lo
// que uno quiere cuando una web se ve rota y hay que decidir en el momento.
// Alt+Shift+X entra en modo señalar. El tercero no trae tecla asignada de
// fábrica: el usuario puede ponerle una en chrome://extensions/shortcuts.
if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((comando, tab) => {
    if (!tab || tab.id === undefined) return;

    if (comando === 'sx-pick') {
      chrome.tabs.sendMessage(tab.id, { type: 'PICK_START' },
        () => void chrome.runtime.lastError);
      return;
    }

    if (comando === 'sx-cookie-show') {
      chrome.tabs.sendMessage(tab.id, { type: 'COOKIE_SHOW' },
        () => void chrome.runtime.lastError);
      return;
    }

    if (comando === 'sx-toggle-site') {
      const host = hostFromUrl(tab.url);
      if (!host) return;   // páginas internas de Chrome
      chrome.storage.local.get(['siteExcluded'], (data) => {
        const list = new Set(Array.isArray(data.siteExcluded) ? data.siteExcluded : []);
        const estaba = list.has(host);
        if (estaba) list.delete(host); else list.add(host);
        chrome.storage.local.set({ siteExcluded: [...list] }, () => {
          syncSiteRules();
          avisar(tab.id, estaba
            ? 'ShieldX vuelve a actuar en ' + host
            : 'ShieldX ya no actúa en ' + host);
          chrome.tabs.reload(tab.id);
        });
      });
    }
  });
}

// Un aviso corto y sin botones: lo que se acaba de hacer con una tecla.
function avisar(tabId, texto) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: 'ShieldX',
    message: texto,
  }, () => void chrome.runtime.lastError);
}

// ── Reglas de red para los sitios excluidos ──────────────────────────────────
// allowAllRequests sobre el main_frame exime al documento y a todos sus
// subrecursos de las reglas estáticas de bloqueo.
function syncSiteRules() {
  chrome.storage.local.get(['siteExcluded'], (data) => {
    const hosts = Array.isArray(data.siteExcluded) ? data.siteExcluded : [];
    const addRules = hosts.slice(0, 500).map((host, i) => ({
      id: i + 1,
      priority: 10000, // por encima de las reglas de bloqueo (priority 1)
      action: { type: 'allowAllRequests' },
      condition: {
        requestDomains: [host],       // incluye subdominios
        resourceTypes: ['main_frame', 'sub_frame']
      }
    }));

    chrome.declarativeNetRequest.getSessionRules((existing) => {
      chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: existing.map(r => r.id),
        addRules
      }, () => void chrome.runtime.lastError);
    });
  });
}

function normalizeHost(host) {
  return String(host || '').toLowerCase().replace(/^www\./, '').trim();
}

function hostFromUrl(url) {
  try {
    const u = new URL(url);
    // Sólo la web de verdad: en chrome://extensions/ el "hostname" es
    // "extensions", y el atajo llegaba a excluir ese sitio fantasma.
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return normalizeHost(u.hostname);
  } catch (_) { return ''; }
}

// ── Contadores ───────────────────────────────────────────────────────────────
let pendientes = {};      // contador -> incremento aún sin guardar
let flushTimer = null;

// Agrupa los incrementos: en una página con mucho DOM llegan decenas de
// mensajes por segundo y un get+set por cada uno se pisa a sí mismo.
// Los tres contadores van por aquí: sumar con un get+set suelto perdía cuentas
// cuando llegaban dos bloqueos casi a la vez.
function sumar(clave, delta) {
  pendientes[clave] = (pendientes[clave] || 0) + delta;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    const lote = pendientes;
    pendientes = {};
    flushTimer = null;
    const claves = Object.keys(lote);
    if (!claves.length) return;
    chrome.storage.local.get(claves, (data) => {
      const nuevo = {};
      for (const k of claves) nuevo[k] = (data[k] || 0) + lote[k];
      chrome.storage.local.set(nuevo);
    });
  }, 500);
}
function addToTotal(delta) { sumar('blockedTotal', delta); }

function paintBadge(tabId) {
  const n = pageCounts.get(tabId) || 0;
  const text = n === 0 ? '' : (n > 999 ? '999+' : String(n));
  chrome.action.setBadgeText({ text, tabId }, () => void chrome.runtime.lastError);
  if (text) {
    chrome.action.setBadgeBackgroundColor({ color: '#00FF88', tabId },
      () => void chrome.runtime.lastError);
  }
}

// ── Mensajes ─────────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) return;
  if (typeof msg !== 'object' || msg === null) return;
  if (!VALID_MSG_TYPES.has(msg.type)) return;

  const tabId = sender.tab && sender.tab.id;

  if (msg.type === 'DL_DECISION' || msg.type === 'DL_LIST') {
    // Solo desde una pestaña real (script de contenido) o desde el popup de la extensión.
    const desdePopup = typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL('popup.html'));
    if (tabId === undefined && !desdePopup) return;
    if (msg.type === 'DL_LIST') {
      hidratar(() => {
        const origenTab = sender.tab ? originOf(sender.tab.url || '') : null;
        const vivas = [...retenidas.values()].filter(r => !r.decidida &&
          (origenTab === null || !r.origen || r.origen === origenTab));
        // Si lo pide una página, esa página mostrará el aviso: que se cierre allí al decidir.
        if (tabId !== undefined) vivas.forEach(r => r.tabs.add(tabId));
        sendResponse({ lista: vivas.map(r => ({ id: r.gid, nombre: r.nombre, detalle: r.detalle, estado: r.estado, origen: r.origen || '' })) });
      });
      return true;   // respuesta asíncrona
    }
    if (typeof msg.id !== 'string') return;
    soltar(msg.id, msg.permitir === true);
    return;
  }

  if (msg.type === 'BLOCKED') {
    const delta = msg.delta;
    if (typeof delta !== 'number' || !Number.isFinite(delta) ||
        delta <= 0 || delta > 10000) return;
    addToTotal(delta);
    if (tabId !== undefined) {
      pageCounts.set(tabId, (pageCounts.get(tabId) || 0) + delta);
      paintBadge(tabId);
    }
    return;
  }

  if (msg.type === 'COOKIE_BLOCKED') {
    addToTotal(1);
    if (tabId !== undefined) {
      pageCounts.set(tabId, (pageCounts.get(tabId) || 0) + 1);
      paintBadge(tabId);
    }
    sumar('cookiesBlocked', 1);
    return;
  }

  // El content script avisa de cada clic real. Sirve para distinguir la
  // descarga que ha pedido el usuario de la que arranca sola.
  if (msg.type === 'GESTURE') {
    if (tabId !== undefined) {
      // Instante del evento según la página; si es absurdo, el de llegada.
      const ahora = Date.now();
      const t = Number(msg.t);
      const cuando = (t > ahora - 5000 && t <= ahora + 50) ? t : ahora;
      lastGesture.set(tabId, Math.max(lastGesture.get(tabId) || 0, cuando));
      if (msg.que === 'archivo') pidioArchivo.set(tabId, cuando);
      if (msg.que) pulsoControl.set(tabId, cuando);
      guardarGestos();
    }
    return;
  }

  if (msg.type === 'GUARD_BLOCKED') {
    registrarBloqueo(msg.kind || 'popup', msg.url, sender.tab && sender.tab.url);
    addToTotal(1);
    if (tabId !== undefined) {
      pageCounts.set(tabId, (pageCounts.get(tabId) || 0) + 1);
      paintBadge(tabId);
    }
    sumar('redirectsBlocked', 1);
    return;
  }

  // "Abrir" en el aviso de ventana bloqueada: lo pide el usuario con un clic en
  // NUESTRO botón (no en la página), así que se abre, pero desde aquí: pestaña
  // nueva junto a la suya y sin window.opener, la web no puede tocarla.
  if (msg.type === 'POPUP_OPEN') {
    const url = String(msg.url || '');
    if (sender.tab && /^https?:/i.test(url)) {
      registrarBloqueo('abierto-por-usuario', url, sender.tab.url);
      chrome.tabs.create({ url, index: sender.tab.index + 1, openerTabId: sender.tab.id },
        () => void chrome.runtime.lastError);
    }
    return;
  }

  // El popup acaba de importar ajustes: hay que levantar las reglas de red.
  if (msg.type === 'SYNC_RULES') { syncSiteRules(); return; }

  // "Ir igualmente" en el globito de pestaña rezagada: el usuario la deja pasar.
  if (msg.type === 'TABUNDER_ALLOW') {
    if (tabId !== undefined && /^https?:/i.test(String(msg.url || ''))) {
      tabunderPermitidas.set(tabId, String(msg.url));
      chrome.tabs.update(tabId, { url: String(msg.url) }, () => void chrome.runtime.lastError);
    }
    return;
  }

  if (msg.type === 'GET_STATS') {
    const wanted = typeof msg.tabId === 'number' ? msg.tabId : null;
    chrome.storage.local.get(
      ['blockedTotal', 'cookiesBlocked', 'redirectsBlocked', 'enabled',
       'ytAdBlock', 'ytCalidad', 'guardEnabled', 'downloadGuard', 'antiAdblockWalls',
       'siteExcluded'],
      (data) => {
        const excluded = Array.isArray(data.siteExcluded) ? data.siteExcluded : [];
        sendResponse({
          blockedTotal:     data.blockedTotal     || 0,
          cookiesBlocked:   data.cookiesBlocked   || 0,
          redirectsBlocked: data.redirectsBlocked || 0,
          enabled:          data.enabled       !== false,
          ytAdBlock:        data.ytAdBlock     !== false,
          ytCalidad:        data.ytCalidad     !== false,
          guardEnabled:     data.guardEnabled  !== false,
          downloadGuard:    data.downloadGuard !== false,
          antiAdblockWalls: data.antiAdblockWalls !== false,
          pageCount:        wanted !== null ? (pageCounts.get(wanted) || 0) : 0,
          siteExcluded:     excluded
        });
      });
    return true; // respuesta asíncrona
  }

  if (msg.type === 'SET_SITE') {
    const host = normalizeHost(msg.host);
    if (!host || typeof msg.excluded !== 'boolean') return;
    chrome.storage.local.get(['siteExcluded'], (data) => {
      const list = new Set(Array.isArray(data.siteExcluded) ? data.siteExcluded : []);
      if (msg.excluded) list.add(host); else list.delete(host);
      chrome.storage.local.set({ siteExcluded: [...list] }, () => {
        syncSiteRules();
        sendResponse({ ok: true, siteExcluded: [...list] });
      });
    });
    return true;
  }

  if (msg.type === 'RESET_STATS') {
    pageCounts.clear();
    pendientes = {};
    chrome.storage.local.set(
      { blockedTotal: 0, cookiesBlocked: 0, redirectsBlocked: 0 },
      () => sendResponse({ ok: true }));
    return true;
  }
});

// ── Descargas que el usuario no ha pedido ────────────────────────────────────
// Una descarga que arranca sin que hayas tocado nada en los últimos segundos es
// el patrón de las webs que te cuelan un .exe al entrar. Se pausa y se pregunta.
const lastGesture = new Map();   // tabId -> instante del último clic real
// Un botón "Descargar" suele esperar al servidor (generar el fichero, abrir la
// pestaña de descarga) antes de que arranque: 4 s dejaba pausadas descargas que
// el usuario sí había pedido.
const GESTURE_WINDOW = 20000;    // ms que se considera "lo ha pedido el usuario"
const pendingDownloads = new Map();   // notificationId -> downloadId

// Lo que tarda el servidor en preparar el archivo no lo decides tú: un ZIP de
// Drive o una exportación pueden llegar minutos después del clic.
const pidioArchivo = new Map();       // tabId -> clic en algo que habla de descargar
const pulsoControl = new Map();       // tabId -> clic en un botón o enlace
const ESPERA_ARCHIVO = 30 * 60000;
const ESPERA_CONTROL = 3 * 60000;
const ESPERA_EJECUTABLE = 5 * 60000;  // lo que se puede ejecutar, con menos margen
const EJECUTABLE_RE = /\.(exe|msi|msix|msixbundle|appx|appinstaller|bat|cmd|com|scr|pif|cpl|jse?|vb[se]|ws[fh]|hta|ps1|psm1|lnk|reg|jar|apk|dll|sys|iso|img|vhdx?|chm|inf|url|scf|xll|xlam|docm|xlsm|pptm)$/i;

function esEjecutable(item) {
  const nombre = String(item.filename || '').split(/[\\/]/).pop();
  if (EJECUTABLE_RE.test(nombre)) return true;
  try { return EJECUTABLE_RE.test(new URL(item.finalUrl || item.url).pathname); } catch (_) { return false; }
}

// Los gestos sobreviven a que Chrome duerma el service worker: si se perdían,
// la descarga que acababas de pedir parecía salir sola.
const sesion = chrome.storage && chrome.storage.session;
let gestosListos = !sesion;
const esperaGestos = [];
if (sesion) {
  sesion.get(['gestos'], (d) => {
    void chrome.runtime.lastError;
    const g = (d && d.gestos) || {};
    for (const [m, k] of [[lastGesture, 'todos'], [pidioArchivo, 'archivo'], [pulsoControl, 'control']]) {
      for (const [id, t] of g[k] || []) if (!m.has(id)) m.set(id, t);
    }
    gestosListos = true;
    esperaGestos.splice(0).forEach(f => f());
  });
}
setTimeout(() => { gestosListos = true; esperaGestos.splice(0).forEach(f => f()); }, 1000);   // por si no contesta
function conGestos(f) { if (gestosListos) f(); else esperaGestos.push(f); }
let relojGestos = null;
function guardarGestos() {
  if (!sesion || relojGestos) return;
  relojGestos = setTimeout(() => {
    relojGestos = null;
    sesion.set({ gestos: { todos: [...lastGesture], archivo: [...pidioArchivo], control: [...pulsoControl] } },
      () => void chrome.runtime.lastError);
  }, 300);
}

// De qué pestaña salió cada dirección. El DownloadItem no lo dice, y con un
// enlace a otro dominio (S3, un CDN) sin referrer no había forma de saberlo.
const peticiones = new Map();         // url -> { tab, t }
function apuntarPeticion(url, tab) {
  if (tab < 0) return;
  peticiones.delete(url);
  peticiones.set(url, { tab, t: Date.now() });
  if (peticiones.size > 300) peticiones.delete(peticiones.keys().next().value);
}
function pestanasDePeticion(item) {
  return [item.url, item.finalUrl].filter(Boolean).map(u => peticiones.get(u))
    .filter(p => p && Date.now() - p.t < 10 * 60000).map(p => p.tab);
}

// Sitios de los que ya dijiste "Permitir".
let sitiosPermitidos = {};
chrome.storage.local.get(['dlSitios'], (d) => { sitiosPermitidos = Object.assign({}, d && d.dlSitios, sitiosPermitidos); });
function recordarSitio(origen) {
  if (!/^https?:/.test(origen || '')) return;
  sitiosPermitidos[origen] = Date.now();
  const orden = Object.entries(sitiosPermitidos).sort((a, b) => b[1] - a[1]).slice(0, 200);
  sitiosPermitidos = Object.fromEntries(orden);
  chrome.storage.local.set({ dlSitios: sitiosPermitidos });
}

// chrome.downloads.DownloadItem NO tiene tabId (el simulacro de los tests lo
// inventaba, y por eso la vigilancia no actuaba jamás en Chrome real: cada
// descarga parecía "pedida por ti"). La pestaña de origen se deduce del referrer.
function originOf(url) {
  try { return new URL(url).origin; } catch (_) { return ''; }
}

function pestanasDeOrigen(item, tabs) {
  if (typeof item.tabId === 'number' && item.tabId >= 0) return [item.tabId];
  const ref = item.referrer || '';
  if (!ref) return [];
  const origen = originOf(ref);
  return tabs.filter(t => t.url && (t.url === ref || (origen && originOf(t.url) === origen)))
             .map(t => t.id);
}

// ── Lo que lanzas tú desde fuera de la página (o tu agente) ─────────────────
// Una web solo puede navegar desde dentro, y entonces Chrome apunta quién lo
// lanzó (webRequest: initiator = origen de la página). Lo que llega SIN
// initiator lo lanzó el navegador: la barra de direcciones, un marcador, F5 o
// una extensión. Ahí entran Claude in Chrome (navega con chrome.tabs.update) y
// Codex in Chrome (Page.navigate por CDP). Sus clics van por CDP
// (Input.dispatchMouseEvent) y ya llegan como clics reales (isTrusted).
// Una web no puede fingir una navegación sin initiator: por eso cuenta como tuya.
const NAV_EXTERNA_VENTANA = 60000;     // ms que una navegación tuya autoriza su descarga
const navsExternas = new Map();        // tabId -> [{ t, url }]
const titulosGrupo = new Map();        // groupId -> título (Claude, ChatGPT…) solo para el registro

function apuntarNavExterna(tabId, url) {
  const ahora = Date.now();
  const lista = (navsExternas.get(tabId) || []).filter(n => ahora - n.t < NAV_EXTERNA_VENTANA);
  lista.push({ t: ahora, url });
  if (lista.length > 20) lista.shift();
  navsExternas.set(tabId, lista);
}

// Pestaña cuya navegación externa reciente es la descarga (o un salto de ella).
// Autoriza SOLO esa URL y UNA vez: si a la vez otra web (u otra pestaña) se
// descarga algo por su cuenta, tiene otra URL y va a cuarentena; y una web no
// puede reutilizar la autorización repitiendo la misma URL después.
function pestanaNavExterna(item) {
  const urls = [item.url, item.finalUrl].filter(Boolean);
  const ahora = Date.now();
  for (const [tabId, lista] of navsExternas) {
    const i = lista.findIndex(n => ahora - n.t < NAV_EXTERNA_VENTANA && urls.includes(n.url));
    if (i < 0) continue;
    // Se gasta: la URL inicial y la final de esta descarga dejan de autorizar.
    navsExternas.set(tabId, lista.filter(n => !urls.includes(n.url)));
    return tabId;
  }
  return -1;
}

// ── Pestañas que abre un enlace (target=_blank, Ctrl+clic, "abrir en pestaña
// nueva") ─────────────────────────────────────────────────────────────────────
// Si lo que carga esa pestaña es una descarga, Chrome la cierra sola y el
// DownloadItem puede llegar sin referrer: el clic estaba en la pestaña de
// ORIGEN, que es de otro sitio (un resultado de Google que es un PDF, el
// botón "Descargar" que abre pestaña). Se apunta qué URLs pidió cada pestaña
// nueva y de qué pestaña salió; la descarga vale si coincide la URL y en la
// de origen hubo un clic tuyo.
const ABIERTA_VENTANA = 30000;
const pestanasAbiertas = new Map();   // tabId nueva -> { origen, t, urls: [] }

function apuntarPestanaAbierta(nueva, origen, url) {
  pestanasAbiertas.set(nueva, { origen, t: Date.now(), urls: url ? [url] : [] });
}

function apuntarUrlDePestanaAbierta(tabId, url) {
  const p = pestanasAbiertas.get(tabId);
  if (!p || Date.now() - p.t > ABIERTA_VENTANA) return;
  if (p.urls.length < 10) p.urls.push(url);
}

function pestanaAbiertaPorClic(item) {
  const urls = [item.url, item.finalUrl].filter(Boolean);
  const ahora = Date.now();
  for (const [nueva, p] of pestanasAbiertas) {
    if (ahora - p.t > ABIERTA_VENTANA) { pestanasAbiertas.delete(nueva); continue; }
    if (!p.urls.some(u => urls.includes(u))) continue;
    const gesto = lastGesture.get(p.origen) || 0;
    // El clic en el origen, poco ANTES de abrirse la pestaña.
    if (gesto && p.t - gesto < GESTURE_WINDOW && gesto <= p.t + 50) {
      pestanasAbiertas.delete(nueva);   // se gasta
      return p.origen;
    }
  }
  return -1;
}

function agenteDePestana(tab) {
  const t = tab ? titulosGrupo.get(tab.groupId) : '';
  const m = /claude|chatgpt|codex/i.exec(t || '');
  return m ? m[0] : '';
}

if (chrome.tabGroups) {
  const guardarGrupo = (g) => { if (g) titulosGrupo.set(g.id, g.title || ''); };
  chrome.tabGroups.query({}, (gs) => { void chrome.runtime.lastError; (gs || []).forEach(guardarGrupo); });
  chrome.tabGroups.onCreated.addListener(guardarGrupo);
  chrome.tabGroups.onUpdated.addListener(guardarGrupo);
  chrome.tabGroups.onRemoved.addListener((g) => titulosGrupo.delete(g.id));
}

function askedByUser(item, tabs, excluidos) {
  // Lo que entrega la propia ShieldX tras pulsar Permitir.
  if (nombreEntrega(item)) return true;
  if (item.byExtensionId === chrome.runtime.id) return true;
  // Un archivo local (file://) nunca es una descarga que llegue de fuera.
  if (/^file:/i.test(item.finalUrl || item.url || '')) return true;
  // Otra extensión (gestor de descargas, exportador…) la pide a propósito.
  if (item.byExtensionId) return true;
  // La abriste tú (barra de direcciones) o tu agente (Claude/Codex in Chrome).
  const externa = pestanaNavExterna(item);
  if (externa >= 0) {
    const tab = (tabs || []).find(t => t.id === externa);
    const quien = agenteDePestana(tab);
    registrar(item, 'navegación externa en pestaña ' + externa + (quien ? ' (agente: ' + quien + ')' : ''));
    return true;
  }
  // Un enlace tuyo la abrió en pestaña nueva y esa pestaña era la descarga.
  const porClic = pestanaAbiertaPorClic(item);
  if (porClic >= 0) {
    registrar(item, 'pestaña abierta con un clic en la pestaña ' + porClic);
    return true;
  }
  // Sin pestaña asociada (Guardar como… de la propia interfaz de Chrome).
  if (typeof item.tabId === 'number' && item.tabId < 0) return true;

  const reciente = (t) => t && Date.now() - t < GESTURE_WINDOW;
  const dePeticion = pestanasDePeticion(item);
  const deOrigen = [...new Set([...dePeticion, ...pestanasDeOrigen(item, tabs || [])])];
  const urlDe = (id) => ((tabs || []).find(t => t.id === id) || {}).url || '';

  // Sitio que excluiste de ShieldX: tampoco se vigilan sus descargas.
  const excluido = (url) => {
    const h = hostFromUrl(String(url || '').replace(/^blob:/, ''));
    return !!h && (excluidos || []).some(e => h === e || h.endsWith('.' + e));
  };
  if ([item.referrer, ...deOrigen.map(urlDe)].some(excluido)) return true;
  // Que el archivo ESTÉ en un sitio excluido vale solo si no se ejecuta: otra
  // web podría tirar de él.
  const deBlob = /^blob:/i.test(item.finalUrl || item.url || '');
  if ((deBlob || !esEjecutable(item)) && [item.finalUrl, item.url].some(excluido)) return true;

  // El archivo que ya tienes abierto en una pestaña (visor de PDF, una imagen):
  // el botón de descargar del visor es de Chrome y su clic no se puede ver.
  const sinAnclaDe = (u) => String(u || '').split('#')[0];
  if (!esEjecutable(item) && (tabs || []).some(t => t.active && t.url &&
      [item.url, item.finalUrl].some(u => u && /^https?:/i.test(u) && sinAnclaDe(u) === sinAnclaDe(t.url)))) return true;

  // Un clic en la pestaña de la que sale, con el margen que merece ese clic.
  const ejecutable = esEjecutable(item);
  const hace = (m, id) => Date.now() - (m.get(id) || 0);
  const pedidaEn = (id) => reciente(lastGesture.get(id)) ||
    hace(pidioArchivo, id) < (ejecutable ? ESPERA_EJECUTABLE : ESPERA_ARCHIVO) ||
    (!ejecutable && hace(pulsoControl, id) < ESPERA_CONTROL);
  if (deOrigen.some(pedidaEn)) return true;

  // Sitio al que ya diste permiso, salvo que lo que trae se pueda ejecutar.
  const origenes = [originOf(item.referrer || ''), originOf((item.finalUrl || item.url || '')), ...deOrigen.map(id => originOf(urlDe(id)))];
  if (!ejecutable && origenes.some(o => o && o !== 'null' && sitiosPermitidos[o])) return true;

  // Descarga generada por la propia página (blob:): la URL lleva el dominio de
  // quien la creó. Solo vale un clic real en una pestaña de ESE dominio; si no
  // hay ninguna abierta, no hay quien la haya pedido.
  const u = item.finalUrl || item.url || '';
  if (u.startsWith('blob:')) {
    const dueno = originOf(u);
    const delDueno = (tabs || []).filter(t => t.url && originOf(t.url) === dueno).map(t => t.id);
    return delDueno.some(pedidaEn);
  }

  // El clic tiene que ser en la pestaña de la que sale la descarga: un clic en
  // otra pestaña no autoriza lo que una pestaña de fondo se descarga sola.
  if (deOrigen.length) return false;
  // Sin referrer: vale solo un clic reciente en una pestaña del MISMO sitio que la
  // descarga. Antes valía un clic en cualquier pestaña, y así una página de fondo
  // colaba descargas mientras el usuario hacía clic en otra.
  const sitio = originOf(item.finalUrl || item.url || '');
  if (!sitio) return false;
  const delSitio = (tabs || []).filter(t => t.url && originOf(t.url) === sitio).map(t => t.id);
  return delSitio.some(pedidaEn);
}

function describe(item) {
  let origen = '';
  try { const u = new URL(item.finalUrl || item.url || ''); origen = u.hostname || (u.protocol === 'blob:' ? new URL(u.pathname).hostname : ''); } catch (_) {}
  const nombre = (item.filename || '').split(/[\\/]/).pop() || '(sin nombre)';
  const tam = item.fileSize > 0
    ? ` · ${(item.fileSize / 1048576).toFixed(1)} MB`
    : '';
  return { nombre, cuerpo: `${nombre}${tam}\nDesde: ${origen || 'origen desconocido'}` };
}

// Registro de diagnóstico (últimas 50) y filtros contra avisos por descargas
// que no son nuevas ni distintas.

const dlLogMem = [];
function registrar(item, motivo) {
  dlLogMem.push({ t: new Date().toISOString(), motivo, id: item.id, start: item.startTime,
    url: (item.finalUrl || item.url || '').slice(0, 200), ref: (item.referrer || '').slice(0, 200),
    file: item.filename, ext: item.byExtensionId, estado: item.state });
  if (dlLogMem.length > 50) dlLogMem.shift();
  chrome.storage.local.set({ dlLog: dlLogMem });
}

// ── Guardián de descargas ────────────────────────────────────────────────────
// Una descarga que el usuario no pidió se deja bajar UNA vez a una carpeta de
// cuarentena (Descargas\ShieldX-cuarentena\nombre.ext.bloqueado). El programa
// auxiliar (ShieldX Guard, native messaging) vigila el archivo temporal mientras
// Chrome lo escribe y lo DESORDENA en vivo: nunca llega entero y utilizable a
// disco. Al confirmar, lo restaura y lo entrega; al rechazar, lo borra.
// Sin el auxiliar, queda el nombre inerte .bloqueado y la entrega por file://.
const retenidas = new Map();     // gid -> { gid, dlId, nombre, detalle, cuerpo, tabs, notifId, timer, estado, pendiente }
const porDescarga = new Map();   // id de Chrome -> gid
const esperando = new Map();     // id de Chrome -> callback cuando termine
const CUARENTENA = 'ShieldX-temp';   // subcarpeta (oculta) de la carpeta de descargas de Chrome: solo mientras baja
const SUFIJO = '.bloqueado';
const RETENCION_MAX = 24 * 60 * 60 * 1000;   // un día: luego se rechaza solo
const HOST_GUARDIA = 'com.shieldx.guard';
let keepAlive = null;

// ── Conexión con el programa auxiliar ────────────────────────────────────────
let puerto = null;
let esperaReconexion = 500;   // ms; se dobla en cada fallo, hasta 5 min
let rid = 0;
const respuestas = new Map();

function conectarGuardia() {
  if (puerto) return puerto;
  try {
    puerto = chrome.runtime.connectNative(HOST_GUARDIA);
  } catch (_) { puerto = null; return null; }
  puerto.onMessage.addListener((m) => {
    esperaReconexion = 500;
    // Herramienta de desarrollo: el auxiliar pide recargar la extensión (alguien
    // dejó el archivo de petición en su carpeta, que es la del usuario).
    if (m && m.evento === 'recargar') { chrome.runtime.reload(); return; }
    const cb = respuestas.get(m && m.rid);
    if (cb) { respuestas.delete(m.rid); cb(m); }
  });
  puerto.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    puerto = null;
    for (const [, cb] of respuestas) cb({ ok: false, error: 'auxiliar desconectado' });
    respuestas.clear();
 
    // Se reconecta solo, para que esté siempre en marcha. Sin el auxiliar
    // instalado, reintentar cada medio segundo gastaba CPU para siempre.
    setTimeout(() => conectarGuardia(), esperaReconexion);
    esperaReconexion = Math.min(esperaReconexion * 2, 300000);
  });
  return puerto;
}

function guardia(msg, cb) {
  const p = conectarGuardia();

  if (!p) { cb({ ok: false, error: 'sin auxiliar' }); return; }
  const n = ++rid;
  const t = setTimeout(() => { if (respuestas.delete(n)) cb({ ok: false, error: 'sin respuesta' }); }, 15000);
  respuestas.set(n, (m) => { clearTimeout(t); cb(m); });
  try { p.postMessage(Object.assign({}, msg, { rid: n })); }
  catch (e) { clearTimeout(t); respuestas.delete(n); cb({ ok: false, error: String(e) }); }
}

// Se conecta ya, al arrancar el service worker: así el auxiliar está en marcha
// (y vigilando) antes de que llegue la primera descarga. Y saluda con la
// versión: así la herramienta de recarga sabe que la nueva ya está viva.
conectarGuardia();
try {
  const mf = (typeof chrome.runtime.getManifest === 'function' && chrome.runtime.getManifest()) || {};
  guardia({ cmd: 'hola', version: String(mf.version || '') }, () => {});
} catch (_) {}

// ── Burbuja de descargas de Chrome ───────────────────────────────────────────
// Oculta por defecto: así una descarga no pedida no llega a animarse (Chrome la
// pinta al crearla, antes de que ShieldX decida). Se muestra solo para lo que el
// usuario sí pidió y se vuelve a ocultar al rato.
let uiTimer = null;
let uiError = '';
function uiDescargas(visible) {
  // Nunca debe poder romper el guardián: cualquier fallo se anota y se sigue.
  try {
    if (!chrome.downloads.setUiOptions) { uiError = 'setUiOptions no disponible'; return; }
    chrome.downloads.setUiOptions({ enabled: visible }, () => {
      if (chrome.runtime.lastError) uiError = chrome.runtime.lastError.message;
    });
  } catch (e) { uiError = String(e && e.message || e); }
}
function uiMostrarUnRato() {
  uiDescargas(true);
  clearTimeout(uiTimer);
  uiTimer = setTimeout(() => uiDescargas(false), 8000);
}
chrome.storage.local.get(['enabled', 'downloadGuard'], (d) => {
  uiDescargas(d.enabled === false || d.downloadGuard === false);
});

function mantenerVivo() {
  if (retenidas.size && !keepAlive) {
    // Un service worker MV3 se duerme a los ~30 s: sin esto perdería la decisión.
    keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(() => void chrome.runtime.lastError), 20000);
  } else if (!retenidas.size && keepAlive) {
    clearInterval(keepAlive); keepAlive = null;
  }
}

// Mensaje corto dentro de la página activa; si no hay ninguna que lo admita, del sistema.
function avisoFallo(texto) {
  const sistema = () => chrome.notifications.create({
    type: 'basic', iconUrl: 'icons/icon128.png', title: 'ShieldX', message: texto,
  }, () => void chrome.runtime.lastError);
  chrome.tabs.query({ active: true, lastFocusedWindow: true }, (activas) => {
    void chrome.runtime.lastError;
    const tab = (activas || [])[0];
    if (!tab || tab.id === undefined) { sistema(); return; }
    chrome.tabs.sendMessage(tab.id, { type: 'DL_TOAST', texto }, (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.ok) sistema();
    });
  });
}

// Llama a cb(item) cuando la descarga ha terminado (o cb(null) si se interrumpió).
function cuandoCompleta(id, cb) {
  chrome.downloads.search({ id }, (res) => {
    void chrome.runtime.lastError;
    const it = res && res[0];
    if (!it || it.state === 'interrupted') { cb(null); return; }
    if (it.state === 'complete') { cb(it); return; }
    esperando.set(id, cb);
  });
}

chrome.downloads.onChanged.addListener((d) => {
  if (porDescarga.has(d.id) && (d.error || d.state || d.filename)) {
    registrar({ id: d.id, filename: d.filename && d.filename.current, state: d.state && d.state.current },
      'cambio: ' + JSON.stringify({ error: d.error && d.error.current, state: d.state && d.state.current, filename: d.filename && d.filename.current }));
  }
  // Chrome acaba de fijar la ruta real: el auxiliar vigila ESA carpeta (sea cual sea
  // la carpeta de descargas de Chrome), antes de que el archivo crezca.
  if (d.filename && d.filename.current && porDescarga.has(d.id)) {
    const ruta = d.filename.current;
    const dir = ruta.slice(0, Math.max(ruta.lastIndexOf('\\'), ruta.lastIndexOf('/')));
    if (dir) guardia({ cmd: 'vigilar', dir }, () => {});
  }
  if (!d.state) return;
  if (d.state.current === 'complete') alCompletar(d.id);
  const cb = esperando.get(d.id);
  if (!cb) return;
  if (d.state.current === 'complete') {
    esperando.delete(d.id);
    chrome.downloads.search({ id: d.id }, (res) => { void chrome.runtime.lastError; cb((res && res[0]) || null); });
  } else if (d.state.current === 'interrupted') {
    esperando.delete(d.id);
    cb(null);
  }
});

function borrarDescarga(id) {
  chrome.downloads.cancel(id, () => {
    void chrome.runtime.lastError;
    chrome.downloads.removeFile(id, () => {
      void chrome.runtime.lastError;
      chrome.downloads.erase({ id }, () => void chrome.runtime.lastError);
    });
  });
}

// Entregas propias: al pulsar Permitir, ShieldX crea una descarga nueva desde el
// archivo restaurado. El guardián NO debe tomarla por una descarga no pedida.
const entregando = new Map();   // url normalizada -> nombre real con el que entregarla
function claveUrl(u) {
  try { return decodeURIComponent(String(u || '')).split('\\').join('/').toLowerCase(); } catch (_) { return String(u || '').toLowerCase(); }
}
function nombreEntrega(item) {
  if (typeof entregando === 'undefined') return null;
  return entregando.get(claveUrl(item.url)) || entregando.get(claveUrl(item.finalUrl)) || null;
}
function descargarPropia(url, nombre, cb) {
  const k = claveUrl(url);
  entregando.set(k, nombre);
  setTimeout(() => entregando.delete(k), 120000);
  chrome.downloads.download({ url, filename: nombre, conflictAction: 'uniquify' }, cb);
}

function aUrlArchivo(ruta) {
  return 'file:///' + ruta.replace(/\\/g, '/').split('/')
    .map((s, i) => (i === 0 ? s : encodeURIComponent(s))).join('/');
}

// Chrome acaba de terminar la descarga: el auxiliar remata el desordenado (lo que
// faltaba: el final del archivo) y se oculta de la lista de descargas de Chrome.
function alCompletar(dlId) {
  const gid = porDescarga.get(dlId);
  const r = gid && retenidas.get(gid);
  if (!r || r.estado !== 'bajando') return;
  r.estado = 'desordenando';
  chrome.downloads.search({ id: dlId }, (res) => {
    void chrome.runtime.lastError;
    const it = res && res[0];
    const terminar = (ok) => {
      r.estado = ok ? 'desordenado' : 'sinauxiliar';
      porDescarga.delete(dlId);
      if (ok) chrome.downloads.erase({ id: dlId }, () => void chrome.runtime.lastError);
      if (r.pendiente) {
        const que = r.pendiente; r.pendiente = null;
        retenidas.delete(r.gid); mantenerVivo();
        ejecutar(r, que === 'permitir');
      }
    };
    if (!it || !it.filename) { terminar(false); return; }
    guardia({ cmd: 'desordenar', id: r.gid, path: it.filename, nombre: r.nombre, origen: r.origen || '' }, (m) => terminar(!!(m && m.ok)));
  });
}

// ── Entrega ────────────────────────────────────────────────────────────────
// Con el auxiliar: restaurar; copiar con su nombre real para que aparezca como
// una descarga de Chrome (necesita "Permitir acceso a URL de archivo"); si no se
// puede, el auxiliar lo mueve a Descargas.
function entregarGuardia(r) {
  // El auxiliar lo deja con su nombre real: Chrome no deja renombrar una descarga
  // file://, así que el nombre bueno tiene que ir ya en la propia URL.
  guardia({ cmd: 'restaurar', id: r.gid, nombre: r.nombre }, (m) => {
    if (!m || !m.ok) { avisoFallo('No se pudo restaurar el archivo: ' + ((m && m.error) || 'sin respuesta')); return; }
    const moverDirecto = () => guardia({ cmd: 'mover', id: r.gid, nombre: r.nombre }, (x) => {
      avisoFallo(x && x.ok ? 'Entregado en Descargas: ' + x.nombre : 'No se pudo entregar: ' + ((x && x.error) || ''));
    });
    descargarPropia(aUrlArchivo(m.path), r.nombre, (nuevoId) => {
      if (chrome.runtime.lastError || nuevoId === undefined) { void chrome.runtime.lastError; moverDirecto(); return; }
      cuandoCompleta(nuevoId, (ok) => {
        if (!ok) { borrarDescarga(nuevoId); moverDirecto(); return; }
        guardia({ cmd: 'borrar', id: r.gid }, () => {});   // la copia buena ya está entregada
      });
    });
  });
}

// Sin auxiliar: el archivo está en cuarentena con nombre inerte y registrado en Chrome.
function entregarSinGuardia(r) {
  const quedaEnCuarentena = () => {
    chrome.downloads.show(r.dlId);
    avisoFallo('Se ha dejado en Descargas\\' + CUARENTENA + ' como "' + r.nombre + SUFIJO + '". Quítale "' + SUFIJO + '" para usarlo.');
  };
  cuandoCompleta(r.dlId, (it) => {
    if (!it || !it.filename) { avisoFallo('La descarga no llegó a completarse.'); return; }
    descargarPropia(aUrlArchivo(it.filename), r.nombre, (nuevoId) => {
      if (chrome.runtime.lastError || nuevoId === undefined) { void chrome.runtime.lastError; quedaEnCuarentena(); return; }
      cuandoCompleta(nuevoId, (ok) => {
        if (!ok) { borrarDescarga(nuevoId); quedaEnCuarentena(); return; }
        borrarDescarga(r.dlId);
      });
    });
  });
}

function ejecutar(r, permitir) {
  if (r.estado === 'sinauxiliar') {
    if (permitir) entregarSinGuardia(r); else borrarDescarga(r.dlId);
    return;
  }
  if (permitir) entregarGuardia(r);
  else guardia({ cmd: 'borrar', id: r.gid }, () => {});
}

// Lo ya decidido no puede volver como aviso. El borrado del auxiliar es
// asíncrono: un "listar" que estaba en vuelo (o un borrado que falló) devolvía
// el archivo y hidratar() resucitaba el aviso. Se recuerda un día.
const DECIDIDAS_TTL = 24 * 60 * 60 * 1000;
let decididas = {};   // gid -> { t, permitir }
chrome.storage.local.get(['dlDecididas'], (d) => { decididas = Object.assign(d.dlDecididas || {}, decididas); });
function apuntarDecidida(gid, permitir) {
  const ahora = Date.now();
  for (const k of Object.keys(decididas)) if (ahora - decididas[k].t > DECIDIDAS_TTL) delete decididas[k];
  decididas[gid] = { t: ahora, permitir: !!permitir };
  chrome.storage.local.set({ dlDecididas: decididas });
}

function soltar(gid, permitir) {
  const r = retenidas.get(gid);
  if (!r || r.decidida) return;
  r.decidida = true;
  apuntarDecidida(gid, permitir);
  if (permitir) recordarSitio(r.origen);
  clearTimeout(r.timer);
  for (const t of r.tabs) chrome.tabs.sendMessage(t, { type: 'DL_CLOSE', id: gid }, () => void chrome.runtime.lastError);
  if (r.notifId) { pendingDownloads.delete(r.notifId); chrome.notifications.clear(r.notifId); }
  r.tabs.clear();
  if (r.estado === 'bajando') {
    // Aún está bajando: rechazar = cancelar ya; permitir = se ejecuta al terminar.
    if (!permitir) {
      retenidas.delete(gid); porDescarga.delete(r.dlId); mantenerVivo();
      borrarDescarga(r.dlId);
      guardia({ cmd: 'borrar', id: gid }, () => {});
    } else {
      r.pendiente = 'permitir';
    }
    return;
  }
  if (r.estado === 'desordenando') { r.pendiente = permitir ? 'permitir' : 'rechazar'; return; }
  retenidas.delete(gid); mantenerVivo();
  ejecutar(r, permitir);
}

// Recupera de disco las descargas que quedaron pendientes (Chrome cerrado, PC apagado).
function hidratar(cb) {
  guardia({ cmd: 'listar' }, (m) => {
    if (m && m.ok) {
      for (const p of m.pendientes || []) {
        if (!p.desordenado || retenidas.has(p.id)) continue;
        // Ya lo rechazaste: el borrado no llegó a hacerse; se repite, sin aviso.
        // Permitida: se está entregando; si a los 2 min sigue ahí, la entrega falló y vuelve a preguntarse.
        const dec = decididas[p.id];
        if (dec && !dec.permitir) { guardia({ cmd: 'borrar', id: p.id }, () => {}); continue; }
        if (dec && Date.now() - dec.t < 120000) continue;
        retenidas.set(p.id, { gid: p.id, dlId: null, nombre: p.nombre || 'archivo', origen: p.origen || '',
          detalle: p.origen ? 'Desde: ' + p.origen.replace(/^https?:\/\//, '') + ' · bloqueada antes' : 'Bloqueada anteriormente',
          cuerpo: '', tabs: new Set(), notifId: null, timer: null, estado: 'desordenado', pendiente: null });
      }
      mantenerVivo();
    }
    if (cb) cb();
  });
}
setTimeout(() => hidratar(), 1500);

// Muestra el aviso dentro de la pestaña activa (recuadro en la página). Si esa
// pestaña no admite scripts (chrome://, tienda…), cae a una notificación del
// sistema para no dejar la descarga sin pregunta.
function mostrarAviso(downloadId, intento = 0) {
  const r = retenidas.get(downloadId);
  if (!r || r.decidida || r.tabs.size) return;
  const caer = () => {
    if (!retenidas.has(downloadId) || r.notifId || r.tabs.size) return;
    chrome.notifications.create({
      type: 'basic', iconUrl: 'icons/icon128.png',
      title: 'ShieldX ha bloqueado una descarga que no pediste',
      message: r.cuerpo, requireInteraction: true,
      buttons: [{ title: 'Permitir' }, { title: 'Cancelar y borrar' }]
    }, (nid) => {
      if (chrome.runtime.lastError || !nid) return;   // sigue en "Descargas pendientes" del panel
      r.notifId = nid;
      pendingDownloads.set(nid, downloadId);
    });
  };
  // Orden: la pestaña de donde salió la descarga, la activa de la ventana en uso,
  // y las activas del resto de ventanas. Solo si ninguna página lo admite, aviso del sistema.
  chrome.tabs.query({}, (todas) => {
    void chrome.runtime.lastError;
    todas = todas || [];
    chrome.windows.getLastFocused({}, (win) => {
      void chrome.runtime.lastError;
      const winId = win && win.id;
      const web = (t) => t && t.id !== undefined && /^(https?|file):/i.test(t.url || '');
      const orden = [];
      const meter = (t) => { if (web(t) && !orden.some(x => x.id === t.id)) orden.push(t); };
      // Cada aviso, en las pestañas de SU dominio. Solo si no hay ninguna abierta
      // (o no se sabe el origen) va a la pestaña que estás mirando.
      todas.filter(t => r.origen && originOf(t.url || '') === r.origen).forEach(meter);
      if (!orden.length) {
        todas.filter(t => t.active && t.windowId === winId).forEach(meter);
        if (intento >= 3) todas.filter(t => t.active).forEach(meter);
      }
      // Chrome no dice de qué pestaña salió una descarga por navegación: se muestra
      // en TODAS las del mismo sitio y en la que estás mirando. Al decidir en una,
      // se cierra en todas (DL_CLOSE a r.tabs).
      let pendientes = orden.length;
      const fin = () => {
        if (--pendientes > 0) return;
        if (r.tabs.size || r.decidida || !retenidas.has(downloadId)) return;
        // Nadie lo admitió (pestaña a mitad de navegación, páginas de Chrome…): reintento.
        if (intento < 5) setTimeout(() => mostrarAviso(downloadId, intento + 1), 600);
        else caer();
      };
      if (!orden.length) { pendientes = 1; fin(); return; }
      for (const tab of orden) {
        chrome.tabs.sendMessage(tab.id, { type: 'DL_PROMPT', id: downloadId, nombre: r.nombre, detalle: r.detalle, origen: r.origen || '' }, (resp) => {
          if (!chrome.runtime.lastError && resp && resp.ok) r.tabs.add(tab.id);
          void chrome.runtime.lastError;
          fin();
        });
      }
    });
  });
}

chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs.get(tabId, (tab) => {
    void chrome.runtime.lastError;
    if (tab) avisosAlActivar(tabId, originOf(tab.url || ''));
  });
});

function avisosAlActivar(tabId, origenTab) {
  for (const [id, r] of retenidas) {
    if (r.tabs.has(tabId) || r.notifId || r.decidida) continue;
    if (r.origen && r.origen !== origenTab) continue;   // de otro dominio: no aquí
    chrome.tabs.sendMessage(tabId, { type: 'DL_PROMPT', id, nombre: r.nombre, detalle: r.detalle, origen: r.origen || '' }, (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.ok) return;
      r.tabs.add(tabId);
    });
  }
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  conGestos(() => chrome.storage.local.get(['enabled', 'downloadGuard', 'siteExcluded'], (data) => {
    if (data.enabled === false || data.downloadGuard === false) {
      const propia = nombreEntrega(item);
      if (propia) suggest({ filename: propia, conflictAction: 'uniquify' }); else suggest();
      return;
    }
    chrome.tabs.query({}, (tabs) => {
      void chrome.runtime.lastError;
      try {
        decidirDescarga(item, suggest, tabs, Array.isArray(data.siteExcluded) ? data.siteExcluded : []);
      } catch (e) {
        // Un fallo interno nunca debe dejar pasar la descarga: a la carpeta virtual.
        registrar(item, 'ERROR del guardián: ' + String(e && e.stack || e).slice(0, 300));
        try { suggest({ filename: CUARENTENA + '/' + describe(item).nombre.replace(/[\\/:*?"<>|]/g, '_'), conflictAction: 'uniquify' }); } catch (_) {}
      }
    });
  }));
  return true;   // respuesta asíncrona: suggest() se llama arriba
});

function decidirDescarga(item, suggest, tabs, excluidos) {
  {
    {
      const pedida = askedByUser(item, tabs, excluidos);
      const edades = [...lastGesture.entries()].map(([t, ts]) => t + ':' + Math.round((Date.now() - ts) / 1000) + 's').join(',');
      registrar(item, 'entrada: pedidaPorUsuario=' + pedida + ' gestos=[' + edades + ']');
      const propia = nombreEntrega(item);
      if (propia) registrar(item, 'entrega propia: ' + propia);
      if (propia) { uiMostrarUnRato(); suggest({ filename: propia, conflictAction: 'uniquify' }); return; }
      if (pedida) { uiMostrarUnRato(); suggest(); return; }
      clearTimeout(uiTimer); uiDescargas(false);   // por si estaba visible: que esta no se anime

      // No la pidió el usuario: baja una sola vez, a cuarentena y con nombre inerte;
      // el auxiliar empieza a vigilar la carpeta ANTES de que Chrome escriba nada.
      const d = describe(item);
      const seguro = d.nombre.replace(/[\\/:*?"<>|]/g, '_');
      guardia({ cmd: 'vigilar' }, () => {});   // el auxiliar sabe cuál es la carpeta Descargas
      // Chrome cambiaría una extensión inventada por la del tipo real: el nombre se deja tal cual,
      // lo inutilizable es el contenido (lo desordena el auxiliar mientras baja).
      suggest({ filename: CUARENTENA + '/' + seguro, conflictAction: 'uniquify' });
      registrar(item, 'a cuarentena' + (uiError ? ' (burbuja: ' + uiError + ')' : ''));

      const gid = item.id + '-' + Date.now();
      const timer = setTimeout(() => soltar(gid, false), RETENCION_MAX);
      retenidas.set(gid, { gid, dlId: item.id, nombre: seguro, detalle: d.cuerpo.split('\n').slice(1).join('\n'),
        cuerpo: d.cuerpo, tabs: new Set(), notifId: null, timer, estado: 'bajando', pendiente: null,
        origen: originOf(item.referrer || '') || originOf((item.finalUrl || item.url || '').replace(/^blob:/, '')) });
      porDescarga.set(item.id, gid);
      mantenerVivo();
      mostrarAviso(gid);
    }
  }
}

chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
  const downloadId = pendingDownloads.get(notificationId);
  if (downloadId === undefined) return;
  pendingDownloads.delete(notificationId);
  soltar(downloadId, buttonIndex === 0);
  chrome.notifications.clear(notificationId);
});

// Cerrar la notificación sin elegir deja la descarga cancelada: es la opción
// segura para algo que no se pidió.
chrome.notifications.onClosed.addListener((notificationId) => {
  const downloadId = pendingDownloads.get(notificationId);
  if (downloadId === undefined) return;
  pendingDownloads.delete(notificationId);
  soltar(downloadId, false);
});

// ── Ciclo de vida de las pestañas ────────────────────────────────────────────
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // Nueva navegación: el contador "esta página" empieza de cero.
  if (changeInfo.status === 'loading' && changeInfo.url !== undefined) {
    pageCounts.set(tabId, 0);
    paintBadge(tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  pageCounts.delete(tabId);
});

// ── Pestaña rezagada (tab-under / tabnabbing) ────────────────────────────────
// El truco: pulsas algo, la web abre lo que pediste en una pestaña NUEVA y, en
// la pestaña que se queda atrás, cambia la página por otra (anuncio, estafa,
// "tu PC tiene virus"). Cuando vuelves, crees que es la web en la que estabas.
// location no se puede parchear desde script, así que se vigila desde aquí:
// si una pestaña acaba de abrir otra y, sin que el usuario vuelva a tocarla,
// navega (a otro sitio o al mismo), se le devuelve la página que tenía y se avisa.
const TABUNDER_WINDOW = 10000;            // ms tras abrir la pestaña nueva
const aperturas = new Map();              // tabId origen -> { t, url, nueva }
const navsRecientes = new Map();          // tabId -> { t, url } último onBeforeNavigate
const tabunderAvisos = new Map();         // tabId -> url bloqueada (globito al recargar)
const tabunderPermitidas = new Map();     // tabId -> url que el usuario dejó pasar

// "Mismo sitio" con dominios de tres piezas: cortar siempre por las dos últimas
// daba "co.uk" y todas las webs británicas parecían la misma. En los alojamientos
// compartidos cada subdominio es de un dueño distinto. Los de la administración
// (gob.es, gov.uk) se dejan juntos: entre ellos se pasan trámites e identificación.
const SUFIJO_COMPUESTO =
  /^(?:(?:com|co|org|net|or|ne|gen|nom)\.[a-z]{2}|(?:github|gitlab)\.io|(?:netlify|vercel|web)\.app|(?:pages|workers)\.dev|(?:firebaseapp|herokuapp|blogspot|onrender)\.com)$/;
function dominioBase(host) {
  const p = String(host || '').toLowerCase().replace(/^www\./, '').split('.');
  return p.slice(SUFIJO_COMPUESTO.test(p.slice(-2).join('.')) ? -3 : -2).join('.');
}

// Inicio de sesión, pago y compartir: ningún anuncio te manda aquí, y son las
// ventanas que más duele perder.
const DESTINO_FIABLE = new RegExp('(?:^|\\.)(?:' + [
  'accounts\\.google\\.com', 'accounts\\.youtube\\.com', 'appleid\\.apple\\.com', 'login\\.live\\.com',
  'login\\.microsoft(?:online)?\\.com', 'github\\.com', 'gitlab\\.com', 'facebook\\.com', 'x\\.com', 'twitter\\.com',
  'linkedin\\.com', 'discord\\.com', 'okta\\.com', 'auth0\\.com', 'paypal\\.com', 'stripe\\.com', 'klarna\\.com',
  'redsys\\.es', 'sermepa\\.es', 'adyen\\.com', 'whatsapp\\.com', 'wa\\.me', 't\\.me', 'telegram\\.me',
  'gob\\.es', 'cert\\.fnmt\\.es',
].join('|') + ')$', 'i');

function sitioBase(url) {
  try { return dominioBase(new URL(url).hostname); } catch (_) { return ''; }
}

function sinAncla(url) { return String(url || '').split('#')[0]; }

function esWeb(url) { return /^https?:/i.test(String(url || '')); }

function comprobarTabunder(tabId, destino, externa, confirmada) {
  // La lanzó el navegador (tú en la barra, o Claude/Codex in Chrome): no es la web.
  if (externa) return;
  const ap = aperturas.get(tabId);
  if (!ap || Date.now() - ap.t > TABUNDER_WINDOW) return;
  if (!esWeb(destino) || !esWeb(ap.url)) return;
  // También dentro del mismo sitio: nadie cambia tu pestaña sin que estés.
  // Excepción: la pestaña nueva ya se cerró sola. Es el inicio de sesión con
  // Google o el pago con PayPal, que al terminar devuelven a la original.
  if (ap.cerrada) return;
  // Recargar la misma página (o saltar a un ancla) no cambia de web.
  if (sinAncla(destino) === sinAncla(ap.url)) return;
  // Dentro del mismo sitio se deja: la página de "gracias por descargar", el
  // formulario que abre el resultado y actualiza esta, el paso 2 de un
  // trámite… El tab-under de verdad manda a OTRO sitio. Si el mismo sitio es
  // solo un trampolín (/out?url=…), la redirección final se mira al confirmar.
  if (sitioBase(destino) === sitioBase(ap.url)) {
    const nav = navsRecientes.get(tabId);
    if (nav) nav.mismoSitio = true;
    return;
  }
  // La has vuelto a tocar tú: un gesto cuyo EVENTO es posterior a la apertura.
  // El clic que abrió la pestaña es anterior por fuerza (abre porque lo pulsas).
  if ((lastGesture.get(tabId) || 0) > ap.t) return;
  // Un inicio de sesión o una pasarela de pago nunca son el anuncio.
  try { const u = new URL(destino); if (u.protocol === 'https:' && DESTINO_FIABLE.test(u.hostname)) return; } catch (_) {}
  if (tabunderPermitidas.get(tabId) === destino) { tabunderPermitidas.delete(tabId); return; }
  chrome.storage.local.get(['enabled', 'guardEnabled', 'siteExcluded'], (data) => {
    if (data.enabled === false || data.guardEnabled === false) return;
    const host = hostFromUrl(ap.url);
    if (host && Array.isArray(data.siteExcluded) && data.siteExcluded.includes(host)) return;
    // Si la estás mirando puede ser tu botón Atrás, que no deja clic en la
    // página. Hasta que se confirma la navegación no se sabe: se espera a eso.
    chrome.tabs.get(tabId, (tab) => {
      void chrome.runtime.lastError;
      if (tab && tab.active && !confirmada) { porConfirmar.set(tabId, { destino, ap, t: Date.now() }); return; }
      devolverPestana(tabId, destino, ap);
    });
  });
}

const porConfirmar = new Map();   // tabId -> navegación pendiente de saber si fue "Atrás"

function devolverPestana(tabId, destino, ap) {
  {
    aperturas.delete(tabId);
    navsRecientes.delete(tabId);
    registrarBloqueo('tabunder', destino, ap.url);
    tabunderAvisos.set(tabId, destino);
    // Lanzar otra navegación a la página que tenía cancela la que estaba en curso.
    chrome.tabs.update(tabId, { url: ap.url }, () => void chrome.runtime.lastError);
    addToTotal(1);
    sumar('redirectsBlocked', 1);
  }
}

if (chrome.webNavigation) {
  chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => {
    // La pestaña de origen está en d.sourceTabId; su URL actual es la "buena".
    chrome.tabs.get(d.sourceTabId, (tab) => {
      if (chrome.runtime.lastError || !tab) return;
      aperturas.set(d.sourceTabId, { t: Date.now(), url: tab.url, nueva: d.tabId });
      apuntarPestanaAbierta(d.tabId, d.sourceTabId, d.url);
      // Orden inverso: la web cambió la pestaña de origen justo ANTES de abrir la nueva.
      const nav = navsRecientes.get(d.sourceTabId);
      if (nav && Date.now() - nav.t < 1500) {
        aperturas.get(d.sourceTabId).t = Math.min(nav.t, Date.now());
        comprobarTabunder(d.sourceTabId, nav.url, nav.externa);
      }
    });
  });

  // onBeforeNavigate llega ANTES que webRequest, y aún no se sabe quién la lanzó:
  // se apunta y decide webRequest (que trae initiator). Sin webRequest, como antes.
  chrome.webNavigation.onBeforeNavigate.addListener((d) => {
    if (d.frameId !== 0) return;
    navsRecientes.set(d.tabId, { t: Date.now(), url: d.url, decidida: false });
    if (!chrome.webRequest) comprobarTabunder(d.tabId, d.url, false);
  });

  // Una navegación ya hecha deja de ser "en curso" para el caso de orden inverso.
  // Si no pasó por la red (caché atrás/adelante), webRequest no la vio: se decide aquí.
  chrome.webNavigation.onCommitted.addListener((d) => {
    if (d.frameId !== 0) return;
    const nav = navsRecientes.get(d.tabId);
    const tuya = (d.transitionQualifiers || []).some(q => q === 'forward_back' || q === 'from_address_bar');
    const espera = porConfirmar.get(d.tabId);
    porConfirmar.delete(d.tabId);
    if (tuya) { navsRecientes.delete(d.tabId); return; }     // Atrás, Adelante o la barra: eres tú
    if (espera && Date.now() - espera.t < 30000) { devolverPestana(d.tabId, espera.destino, espera.ap); return; }
    if (chrome.webRequest && nav && !nav.decidida) comprobarTabunder(d.tabId, d.url, false, true);
    // Trampolín del mismo sitio que acabó en otro: se decide con la URL final.
    else if (nav && nav.mismoSitio && !nav.externa) {
      navsRecientes.delete(d.tabId);
      comprobarTabunder(d.tabId, d.url, false, true);
    }
    navsRecientes.delete(d.tabId);
  });
}

// Diagnóstico de bloqueos del anti-redirección: qué, desde qué página y hacia
// dónde. Sin esto los falsos positivos solo se veían como "no hace nada".
const guardLogMem = [];
function registrarBloqueo(kind, url, pagina) {
  guardLogMem.push({ t: new Date().toISOString(), kind: String(kind).slice(0, 30),
    url: String(url || '').slice(0, 200), pagina: String(pagina || '').slice(0, 200) });
  if (guardLogMem.length > 50) guardLogMem.shift();
  chrome.storage.local.set({ guardLog: guardLogMem });
}

const navLogMem = [];   // diagnóstico: últimas navegaciones principales y quién las lanzó
if (chrome.webRequest) {
  chrome.webRequest.onBeforeRequest.addListener((d) => {
    if (d.tabId < 0) return;
    // Sin initiator (barra, Page.navigate por CDP) o lanzada por una extensión
    // (chrome.tabs.update pone initiator = chrome-extension://<id>). Una web no
    // puede poner ninguno de los dos.
    const externa = !d.initiator || /^chrome-extension:/i.test(d.initiator);
    navLogMem.push({ t: new Date().toISOString(), tab: d.tabId, url: String(d.url).slice(0, 160), ini: d.initiator || '' });
    if (navLogMem.length > 30) navLogMem.shift();
    chrome.storage.local.set({ navLog: navLogMem });
    if (externa) apuntarNavExterna(d.tabId, d.url);
    apuntarUrlDePestanaAbierta(d.tabId, d.url);
    apuntarPeticion(d.url, d.tabId);
    const nav = navsRecientes.get(d.tabId);
    if (nav) { nav.decidida = true; nav.externa = externa; }
    comprobarTabunder(d.tabId, d.url, externa);
  }, { urls: ['<all_urls>'], types: ['main_frame'] });
  // Descargas lanzadas desde un iframe o con el atributo download.
  chrome.webRequest.onBeforeRequest.addListener((d) => apuntarPeticion(d.url, d.tabId),
    { urls: ['<all_urls>'], types: ['sub_frame', 'other'] });
}

if (chrome.webNavigation) {

  chrome.webNavigation.onCompleted.addListener((d) => {
    if (d.frameId !== 0 || !tabunderAvisos.has(d.tabId)) return;
    const url = tabunderAvisos.get(d.tabId);
    tabunderAvisos.delete(d.tabId);
    chrome.tabs.sendMessage(d.tabId, { type: 'SX_GLOBO', kind: 'tabunder', url },
      { frameId: 0 }, () => void chrome.runtime.lastError);
    pageCounts.set(d.tabId, (pageCounts.get(d.tabId) || 0) + 1);
    paintBadge(d.tabId);
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const ap of aperturas.values()) if (ap.nueva === tabId) ap.cerrada = true;
  // navsExternas NO se borra aquí: Chrome cierra sola la pestaña nueva cuya
  // navegación acaba en descarga (Claude abre pestaña y navega al archivo); la
  // autorización caduca por tiempo (NAV_EXTERNA_VENTANA).
  aperturas.delete(tabId); navsRecientes.delete(tabId);
  // pestanasAbiertas NO: la pestaña de una descarga se cierra sola antes de
  // que llegue el DownloadItem. Caduca por tiempo.
  tabunderAvisos.delete(tabId); tabunderPermitidas.delete(tabId); porConfirmar.delete(tabId);
});
