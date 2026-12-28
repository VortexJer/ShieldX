// Panel de ShieldX.
//  - Solo pinta y escribe ajustes: los contadores los lleva background.js.
//  - Los interruptores se propagan por storage.onChanged a todas las pestañas.
//  - El escudo dibuja lo mismo que los interruptores: pieza apagada, pieza suelta.

'use strict';

const el = (id) => document.getElementById(id);

// La versión visible sale del manifest: escrita a mano se quedó en v11.5.
try {
  const vtag = el('vtag');
  if (vtag) vtag.textContent = 'v' + chrome.runtime.getManifest().version;
} catch (_) {}

const toggle       = el('masterToggle');
const statusText   = el('stText');
const sessionCount = el('sessionCount');
const sessionText  = el('sessionText');
const piezas = { ytToggle: el('pzYt'), guardToggle: el('pzGuard'), dlToggle: el('pzDl'), aabToggle: el('pzAab') };
const totalCount   = el('totalCount');
const cookieCount  = el('cookieCount');
const resetBtn     = el('resetBtn');
const ytToggle     = el('ytToggle');
const ytqToggle    = el('ytqToggle');
const siteToggle   = el('siteToggle');
const siteStatus   = el('siteStatus');
const siteHostEl   = el('siteHost');
const guardToggle  = el('guardToggle');
const dlToggle     = el('dlToggle');
const redirectCount = el('redirectCount');
const pickBtn          = el('pickBtn');
const customRestoreBtn = el('customRestoreBtn');
const customCount      = el('customCount');
// Todas las referencias se cogen AQUÍ, antes de nada. refresh() se llama desde
// el callback de chrome.tabs.query, y si una const suya está declarada más
// abajo salta un ReferenceError que deja el popup en blanco al abrirlo.
const aabToggle        = el('aabToggle');
const excludedBox      = el('excludedBox');
const excludedList     = el('excludedList');
const excludedCount    = el('excludedCount');
const exportBtn        = el('exportBtn');
const importBtn        = el('importBtn');
const importFile       = el('importFile');
const settingsDesc     = el('settingsDesc');

// Tema: el del sistema salvo que elijas otro.
const temaSel = el('temaSel');
function ponerTema(t) { document.documentElement.setAttribute('data-tema', t); }
try {
  temaSel.value = localStorage.getItem('tema') || 'sistema';
  ponerTema(temaSel.value);
} catch (_) {}
temaSel.addEventListener('change', () => {
  ponerTema(temaSel.value);
  try { localStorage.setItem('tema', temaSel.value); } catch (_) {}
});

let currentTabId = null;
let currentHost  = '';
let firmaExcluidos = null, firmaPend = null;   // lo último pintado

function normalizeHost(host) {
  return String(host || '').toLowerCase().replace(/^www\./, '').trim();
}

// Copia de la lista de content.js: los content scripts clásicos no comparten
// módulos con el popup. Si se toca una, hay que tocar la otra.
const MAIL_HOSTS = [
  'mail.google.com', 'inbox.google.com',
  'outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'outlook.com',
  'mail.yahoo.com', 'mail.proton.me', 'protonmail.com', 'mail.zoho.com',
  'mail.aol.com', 'icloud.com', 'mail.ru', 'gmx.com', 'gmx.net', 'web.de',
  'fastmail.com', 'zimbra.com', 'hey.com', 'tutanota.com', 'tuta.com',
];
const MAIL_PREFIX = /^(mail|webmail|correo|email|mbox|zimbra|roundcube|owa|imap)\./;

function isMailApp(host) {
  if (!host) return false;
  return MAIL_HOSTS.some(p => host === p || host.endsWith('.' + p)) || MAIL_PREFIX.test(host);
}

// ── El veredicto y el escudo ─────────────────────────────────────────────────
let sitio = 'na';            // na (página de Chrome), correo, activo, excluido
let quitadas = 0;

function pintar() {
  const huecos = Object.keys(piezas).filter(id => !el(id).checked);
  for (const id of Object.keys(piezas)) piezas[id].setAttribute('data-off', el(id).checked ? '0' : '1');

  let estado = 'ok', titulo = 'Protegido', texto = quitadas === 1 ? 'cosa quitada en esta página' : 'cosas quitadas en esta página';
  if (!toggle.checked) {
    estado = 'pausa'; titulo = 'En pausa'; texto = 'No se bloquea nada en ningún sitio';
  } else if (sitio === 'excluido') {
    estado = 'fuera'; titulo = 'Apagado aquí'; texto = 'En el resto de sitios sigue activo';
  } else if (sitio === 'na') {
    estado = 'na'; titulo = 'Listo'; texto = 'Aquí no hay nada que limpiar';
  } else if (huecos.length) {
    titulo = huecos.length === 1 ? 'Falta una defensa' : 'Faltan ' + huecos.length + ' defensas';
  }
  document.body.setAttribute('data-estado', estado);
  if (sitio === 'activo') siteStatus.textContent = estado === 'pausa' ? 'En pausa' : 'Protegido';
  statusText.textContent = titulo;
  sessionText.textContent = texto;
  sessionCount.style.display = estado === 'ok' ? '' : 'none';
}

function updateSwitchUI(input, on) { input.checked = on; pintar(); }

function updateSiteUI(active) {
  sitio = active ? 'activo' : 'excluido';
  siteToggle.checked     = active;
  siteStatus.textContent = active ? 'Protegido' : 'Excluido';
  pintar();
}

// Pulsar una pieza es pulsar su interruptor.
for (const id of Object.keys(piezas)) {
  piezas[id].addEventListener('click', () => { if (toggle.checked) el(id).click(); });
}

// ── Contadores animados ──────────────────────────────────────────────────────
const timers = new WeakMap();
const valores = new WeakMap();
const conPuntos = (n) => Number(n).toLocaleString('es-ES', { useGrouping: true });

function animateNumber(node, target) {
  target = Number(target) || 0;
  const previous = timers.get(node);
  if (previous) clearInterval(previous);   // sin esto se solapaban animaciones

  const current = valores.get(node) || 0;
  if (current === target) { node.textContent = conPuntos(target); return; }

  const diff = target - current;
  const step = Math.max(1, Math.floor(Math.abs(diff) / 12));
  let val = current;
  const id = setInterval(() => {
    val = diff > 0 ? Math.min(val + step, target) : Math.max(val - step, target);
    valores.set(node, val);
    node.textContent = conPuntos(val);
    if (val === target) { clearInterval(id); timers.delete(node); }
  }, 30);
  timers.set(node, id);
}

// ── Carga de estado ──────────────────────────────────────────────────────────
// El sondeo pregunta el estado cada 1,5 s. Si la respuesta sale ANTES de un clic
// tuyo y llega DESPUÉS, trae el valor viejo y devolvía el interruptor a su sitio:
// parecía que no se dejaba desactivar. Una respuesta anterior a la última
// escritura se descarta.
let ultimaEscritura = 0;
function escribir(obj, cb) {
  ultimaEscritura = Date.now();
  chrome.storage.local.set(obj, cb);
}

function refresh() {
  const pedido = Date.now();
  chrome.runtime.sendMessage({ type: 'GET_STATS', tabId: currentTabId }, (res) => {
    if (chrome.runtime.lastError || !res) return;
    if (ultimaEscritura >= pedido) return;   // respuesta caducada
    toggle.checked = res.enabled;
    ytToggle.checked    = res.ytAdBlock;
    ytqToggle.checked   = res.ytCalidad;
    guardToggle.checked = res.guardEnabled;
    dlToggle.checked = res.downloadGuard;
    aabToggle.checked = res.antiAdblockWalls;
    quitadas = res.pageCount;
    pintar();
    pintarExcluidos(res.siteExcluded || []);
    animateNumber(totalCount,    res.blockedTotal);
    animateNumber(sessionCount,  res.pageCount);
    animateNumber(cookieCount,   res.cookiesBlocked);
    animateNumber(redirectCount, res.redirectsBlocked);

    // En clientes de correo el estado lo fija la carga inicial y no se toca.
    if (currentHost && !isMailApp(currentHost)) {
      const excluded = (res.siteExcluded || []).some(d => {
        const p = normalizeHost(d);
        return currentHost === p || currentHost.endsWith('.' + p);
      });
      updateSiteUI(!excluded);
    }
  });
}

chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  const tab = tabs && tabs[0];
  if (tab) {
    currentTabId = tab.id;
    try {
      const url = new URL(tab.url || '');
      // En páginas internas de Chrome no hay nada que excluir.
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        currentHost = normalizeHost(url.hostname);
      }
    } catch (_) {}
  }

  if (currentHost && isMailApp(currentHost)) {
    // En el correo la capa de ocultado no entra nunca, aunque el sitio no esté
    // excluido: el toggle no debe dar a entender lo contrario.
    sitio = 'correo';
    siteHostEl.textContent = currentHost;
    siteToggle.disabled = true;
    siteStatus.textContent = 'Es tu correo: aquí no se oculta nada';
  } else if (currentHost) {
    siteHostEl.textContent = currentHost;
  } else {
    siteHostEl.textContent = 'Página del navegador';
    siteToggle.disabled = true;
    siteToggle.checked = false;
    siteStatus.textContent = 'ShieldX no puede entrar aquí';
  }
  pintar();

  refresh();
  refreshCustom();
});

// ── Interruptores ────────────────────────────────────────────────────────────
// Los content scripts escuchan storage.onChanged, así que basta con escribir.
toggle.addEventListener('change', () => {
  const enabled = toggle.checked;
  escribir({ enabled });
  pintar();
});

ytToggle.addEventListener('change', () => {
  const ytAdBlock = ytToggle.checked;
  escribir({ ytAdBlock });
  pintar();
});

ytqToggle.addEventListener('change', () => {
  const on = ytqToggle.checked;
  escribir({ ytCalidad: on });
  updateSwitchUI(ytqToggle, on);
});

siteToggle.addEventListener('change', () => {
  if (!currentHost) return;
  const active = siteToggle.checked;
  updateSiteUI(active);
  chrome.runtime.sendMessage(
    { type: 'SET_SITE', host: currentHost, excluded: !active },
    () => {
      void chrome.runtime.lastError;
      // La capa de red actúa sobre peticiones ya resueltas: sin recargar, el
      // cambio no se nota hasta la siguiente navegación.
      if (currentTabId !== null) chrome.tabs.reload(currentTabId);
    }
  );
});

// ── Ocultar elemento (picker) ────────────────────────────────────────────────
function refreshCustom() {
  if (!currentHost) { pickBtn.disabled = true; return; }
  chrome.storage.local.get(['customHidden'], (d) => {
    const list = (d.customHidden && d.customHidden[currentHost]) || [];
    if (list.length) {
      customCount.textContent = list.length + (list.length === 1
        ? ' elemento oculto en este sitio' : ' elementos ocultos en este sitio');
      customRestoreBtn.style.display = '';
    } else {
      customCount.textContent = 'Señálalo en la página';
      customRestoreBtn.style.display = 'none';
    }
  });
}

pickBtn.addEventListener('click', () => {
  if (currentTabId === null) return;
  chrome.tabs.sendMessage(currentTabId, { type: 'PICK_START' }, () => {
    void chrome.runtime.lastError;
    window.close();   // el popup estorba mientras se señala
  });
});

// ── Volver a mostrar el aviso de cookies ─────────────────────────────────────
// Hay sitios (Marca, por ejemplo) donde el único acceso a "Configuración de
// cookies" vive DENTRO del propio banner: al ocultarlo, el usuario se queda sin
// forma de responder si algún día quiere. Esto se lo devuelve, sin que ShieldX
// decida nada por él.
const cookieShowBtn = el('cookieShowBtn');
const cookieDesc    = el('cookieDesc');

cookieShowBtn.addEventListener('click', () => {
  if (currentTabId === null) return;
  chrome.tabs.sendMessage(currentTabId, { type: 'COOKIE_SHOW' }, (resp) => {
    void chrome.runtime.lastError;
    cookieDesc.textContent = (resp && resp.restaurados)
      ? 'Aviso restaurado en la página'
      : 'No había ningún aviso oculto aquí';
  });
});

customRestoreBtn.addEventListener('click', () => {
  chrome.storage.local.get(['customHidden'], (d) => {
    const map = d.customHidden && typeof d.customHidden === 'object' ? d.customHidden : {};
    delete map[currentHost];
    // storage.onChanged en el content script retira la hoja y lo restaura en vivo
    chrome.storage.local.set({ customHidden: map }, refreshCustom);
  });
});

guardToggle.addEventListener('change', () => {
  const on = guardToggle.checked;
  escribir({ guardEnabled: on });
  updateSwitchUI(guardToggle, on);
});

dlToggle.addEventListener('change', () => {
  const on = dlToggle.checked;
  escribir({ downloadGuard: on });
  updateSwitchUI(dlToggle, on);
});

resetBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'RESET_STATS' }, () => {
    void chrome.runtime.lastError;
    animateNumber(totalCount,    0);
    animateNumber(sessionCount,  0);
    animateNumber(cookieCount,   0);
    animateNumber(redirectCount, 0);
  });
});

// ── Muros de "desactiva el bloqueador" ───────────────────────────────────────
aabToggle.addEventListener('change', () => {
  const on = aabToggle.checked;
  escribir({ antiAdblockWalls: on });
  updateSwitchUI(aabToggle, on);
});

// ── Sitios excluidos: verlos y quitarlos de uno en uno ───────────────────────
// Antes, para reactivar un sitio había que volver a visitarlo. Aquí está la
// lista entera con su botón al lado.
function pintarExcluidos(lista) {
  const firma = lista.join();
  if (firma === firmaExcluidos) return;   // el sondeo no rehace la lista bajo el ratón
  firmaExcluidos = firma;
  excludedList.textContent = '';   // sin innerHTML: la CSP del popup lo agradece
  if (!lista.length) { excludedBox.style.display = 'none'; return; }

  excludedBox.style.display = '';
  excludedCount.textContent = String(lista.length);

  for (const host of lista.slice().sort()) {
    const fila = document.createElement('div');
    fila.className = 'accion';

    const izq = document.createElement('div');
    izq.className = 'tx';
    const nombre = document.createElement('b');
    nombre.textContent = host;
    izq.appendChild(nombre);

    const quitar = document.createElement('button');
    quitar.className = 'bt';
    quitar.textContent = 'Reactivar';
    quitar.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'SET_SITE', host, excluded: false }, (res) => {
        void chrome.runtime.lastError;
        pintarExcluidos((res && res.siteExcluded) || []);
        if (host === currentHost) updateSiteUI(true);
      });
    });

    fila.append(izq, quitar);
    excludedList.appendChild(fila);
  }
}

// ── Exportar / importar ajustes ──────────────────────────────────────────────
const CLAVES_AJUSTES = [
  'enabled', 'ytAdBlock', 'ytCalidad', 'guardEnabled', 'downloadGuard', 'antiAdblockWalls',
  'siteExcluded', 'customHidden',
];

exportBtn.addEventListener('click', () => {
  chrome.storage.local.get(CLAVES_AJUSTES, (data) => {
    const texto = JSON.stringify({ shieldx: 1, ajustes: data }, null, 2);
    // Un blob local, sin salir del navegador ni pasar por ningún servidor.
    const url = URL.createObjectURL(new Blob([texto], { type: 'application/json' }));
    chrome.downloads.download({ url, filename: 'shieldx-ajustes.json', saveAs: true },
      () => {
        void chrome.runtime.lastError;
        settingsDesc.textContent = 'Ajustes guardados';
        setTimeout(() => URL.revokeObjectURL(url), 10000);
      });
  });
});

importBtn.addEventListener('click', () => importFile.click());

importFile.addEventListener('change', () => {
  const fichero = importFile.files && importFile.files[0];
  if (!fichero) return;
  const lector = new FileReader();
  lector.onload = () => {
    let datos;
    try { datos = JSON.parse(String(lector.result)); }
    catch (_) { settingsDesc.textContent = 'Ese fichero no es de ShieldX'; return; }

    const ajustes = datos && datos.ajustes;
    if (!ajustes || typeof ajustes !== 'object') {
      settingsDesc.textContent = 'Ese fichero no es de ShieldX';
      return;
    }

    // Sólo se acepta lo conocido y con el tipo correcto: un fichero de fuera
    // no puede meter claves raras en el almacenamiento.
    const limpio = {};
    for (const k of ['enabled', 'ytAdBlock', 'ytCalidad', 'guardEnabled', 'downloadGuard', 'antiAdblockWalls']) {
      if (typeof ajustes[k] === 'boolean') limpio[k] = ajustes[k];
    }
    if (Array.isArray(ajustes.siteExcluded)) {
      limpio.siteExcluded = ajustes.siteExcluded
        .filter(h => typeof h === 'string' && h.length < 254)
        .map(normalizeHost).filter(Boolean).slice(0, 500);
    }
    if (ajustes.customHidden && typeof ajustes.customHidden === 'object' &&
        !Array.isArray(ajustes.customHidden)) {
      const mapa = {};
      for (const [host, sels] of Object.entries(ajustes.customHidden)) {
        if (typeof host !== 'string' || !Array.isArray(sels)) continue;
        const validos = sels.filter(s => typeof s === 'string' && s.length < 400).slice(0, 200);
        if (validos.length) mapa[normalizeHost(host)] = validos;
      }
      limpio.customHidden = mapa;
    }

    if (!Object.keys(limpio).length) {
      settingsDesc.textContent = 'El fichero no traía nada aprovechable';
      return;
    }

    chrome.storage.local.set(limpio, () => {
      settingsDesc.textContent = 'Ajustes restaurados';
      // La capa de red se levanta desde el service worker.
      chrome.runtime.sendMessage({ type: 'SYNC_RULES' }, () => void chrome.runtime.lastError);
      refresh();
      refreshCustom();
      pintarExcluidos(limpio.siteExcluded || []);
    });
  };
  lector.readAsText(fichero);
});


// ── Descargas bloqueadas pendientes de confirmar ─────────────────────────────
// Lista lo que ShieldX ha parado y desordenado en disco hasta que decidas; sigue
// aquí aunque se cierre Chrome o se apague el equipo (la guarda el auxiliar).
const pendBox = el('pendBox'), pendList = el('pendList'), pendCount = el('pendCount');
const pendTodas = el('pendTodas'), pendCancelAll = el('pendCancelAll');
let pendActual = [];

function decidirPendiente(id, permitir) {
  chrome.runtime.sendMessage({ type: 'DL_DECISION', id, permitir }, () => void chrome.runtime.lastError);
  pendActual = pendActual.filter(p => p.id !== id);
  pintarPendientes(pendActual);
}

function pintarPendientes(lista) {
  const firma = JSON.stringify(lista);
  if (firma === firmaPend) return;        // rehacerla cada 1,5 s se comía clics
  firmaPend = firma;
  pendList.textContent = '';
  if (!lista.length) { pendBox.style.display = 'none'; return; }
  pendBox.style.display = '';
  pendCount.textContent = String(lista.length);
  pendTodas.style.display = lista.length > 1 ? '' : 'none';
  for (const p of lista) {
    const fila = document.createElement('div'); fila.className = 'pend-item';
    const txt = document.createElement('div'); txt.className = 'pend-txt';
    const nom = document.createElement('div'); nom.className = 'pend-nom'; nom.textContent = p.nombre; nom.title = p.nombre;
    const det = document.createElement('div'); det.className = 'pend-det';
    det.textContent = (p.estado === 'bajando' ? 'Bajando… · ' : '') + (p.detalle || '').replace(p.nombre, '').replace(/\n/g, ' · ').replace(/^[ ·]+/, '');
    txt.append(nom, det);
    const acc = document.createElement('div'); acc.className = 'pend-acc';
    const si = document.createElement('button'); si.className = 'bt'; si.textContent = 'Permitir';
    si.addEventListener('click', () => decidirPendiente(p.id, true));
    const no = document.createElement('button'); no.className = 'bt bt-no'; no.textContent = 'Borrar';
    no.addEventListener('click', () => decidirPendiente(p.id, false));
    acc.append(si, no);
    fila.append(txt, acc);
    pendList.appendChild(fila);
  }
}

function decidirTodas(permitir) {
  for (const p of pendActual) chrome.runtime.sendMessage({ type: 'DL_DECISION', id: p.id, permitir }, () => void chrome.runtime.lastError);
  pendActual = [];
  pintarPendientes(pendActual);
}
el('pendAllowAll').addEventListener('click', () => decidirTodas(true));
pendCancelAll.addEventListener('click', () => decidirTodas(false));

function refrescarPendientes() {
  chrome.runtime.sendMessage({ type: 'DL_LIST' }, (res) => {
    void chrome.runtime.lastError;
    pendActual = (res && res.lista) || [];
    pintarPendientes(pendActual);
  });
}
refrescarPendientes();
setInterval(refrescarPendientes, 1500);

// Sondeo mientras el popup está abierto
setInterval(refresh, 1500);
