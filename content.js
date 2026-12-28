// ShieldX Content Script v7
// Cambios respecto a v6:
//  - Un único MutationObserver con coalescing: antes eran tres observers
//    globales y cada mutación relanzaba ~250 querySelectorAll.
//  - Los selectores se compilan en dos consultas (fuertes / ambiguos) en lugar
//    de una por selector.
//  - Los selectores ambiguos (.ad, #ads, .sponsored…) pasan por una guardia que
//    impide ocultar contenido legítimo, y sólo actúan con el DOM ya parseado.
//  - Pausar revierte de verdad: se retira el CSS y se restauran los elementos.
//  - Lista de sitios excluidos: ShieldX no hace nada en ese dominio.
//  - El estado de YouTube viaja por atributo en <html>, no por script inline
//    (la CSP de la página bloqueaba el inline y el toggle nunca se aplicaba).
//  - Los contadores los escribe el service worker; aquí sólo se envían deltas.
//  - Detección de visibilidad sin offsetParent, que es null en position:fixed
//    y descartaba justo los banners de cookies.

'use strict';

const HOST = location.hostname.toLowerCase().replace(/^www\./, '');

// ¿Estamos en el marco superior o dentro de un iframe?
// Importa mucho: el banner de un CMP suele vivir en su propio iframe, y este
// script corre también ahí dentro. Ocultarlo DESDE DENTRO deja el iframe
// vacío pero presente — a pantalla completa, con el velo del sitio puesto y el
// scroll bloqueado. La página queda peor que sin tocar nada: no se puede ni
// leer ni responder al aviso. Verificado en vivo en as.com.
// Los banners solo se ocultan desde el marco superior, escondiendo el iframe
// entero; si desde ahí no se reconoce, se deja intacto a propósito.
const IS_TOP_FRAME = (() => {
  try { return window === window.top; } catch (_) { return false; }
})();

let globalEnabled = true;   // interruptor maestro
let siteExcluded  = false;  // este dominio está en la lista de excluidos
let started       = false;  // ya se inyectó CSS / arrancó el observer

function isActive() { return globalEnabled && !siteExcluded; }

function hostMatches(pattern) {
  const p = String(pattern || '').toLowerCase().replace(/^www\./, '');
  return !!p && (HOST === p || HOST.endsWith('.' + p));
}

// ── Clientes de correo web ───────────────────────────────────────────────────
// Aquí la capa de ocultado no entra nunca. El cuerpo de un correo es HTML
// ajeno y arbitrario: puede traer cualquier clase o cualquier imagen con
// "banner" en la ruta, y ocultarlo significa esconderle correo al usuario.
// El resto de ShieldX (anti-redirección, descargas vigiladas y la capa de red)
// sigue funcionando con normalidad.
const MAIL_HOSTS = [
  'mail.google.com', 'inbox.google.com',
  'outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'outlook.com',
  'mail.yahoo.com', 'mail.proton.me', 'protonmail.com', 'mail.zoho.com',
  'mail.aol.com', 'icloud.com', 'mail.ru', 'gmx.com', 'gmx.net', 'web.de',
  'fastmail.com', 'zimbra.com', 'hey.com', 'tutanota.com', 'tuta.com',
];
const MAIL_PREFIX = /^(mail|webmail|correo|email|mbox|zimbra|roundcube|owa|imap)\./;

const IS_MAIL_APP = MAIL_HOSTS.some(hostMatches) || MAIL_PREFIX.test(HOST);

// ── Estado de YouTube hacia la MAIN world ────────────────────────────────────
// youtube.js corre en world MAIN y no ve chrome.storage. No se puede usar un
// <script> inline para pasarle el estado: la CSP del sitio lo bloquea. Se usa
// un atributo en <html> (lectura inicial) + un CustomEvent (cambios en vivo).
function propagateYTState(ytEnabled) {
  try {
    document.documentElement.setAttribute('data-shieldx-yt', ytEnabled ? '1' : '0');
  } catch (_) {}
  window.dispatchEvent(new CustomEvent('__shieldx_yt_toggle', {
    detail: { enabled: ytEnabled }
  }));
}

// guard.js corre en world MAIN y lee su estado del mismo modo.
function propagateGuardState(on) {
  try {
    document.documentElement.setAttribute('data-shieldx-guard', on ? '1' : '0');
  } catch (_) {}
}

const STATE_KEYS = ['enabled', 'ytAdBlock', 'ytCalidad', 'guardEnabled', 'siteExcluded',
                    'customHidden', 'antiAdblockWalls'];

let antiAdblockWalls = true;   // retirar los muros de "desactiva el bloqueador"

function applyState(data) {
  globalEnabled = data.enabled !== false;
  antiAdblockWalls = data.antiAdblockWalls !== false;
  const list = Array.isArray(data.siteExcluded) ? data.siteExcluded : [];
  siteExcluded = list.some(hostMatches);

  const ytEnabled = data.ytAdBlock !== false && isActive();
  try {
    if (hostMatches('youtube.com') || hostMatches('youtube-nocookie.com')) {
      document.documentElement.setAttribute('data-shieldx-ytq', data.ytCalidad !== false ? '1' : '0');
    }
  } catch (_) {}
  propagateYTState(ytEnabled);

  // El anti-redirección no depende de la capa de ocultado: sigue activo en el
  // correo, donde además hace falta (enlaces de phishing que abren ventanas).
  propagateGuardState(data.guardEnabled !== false && isActive());

  // Selectores elegidos a mano por el usuario con el picker. Se aplican
  // incluso en clientes de correo: ocultar algo que TÚ señalaste es distinto
  // de que un patrón genérico te esconda un correo.
  applyCustomCSS(data.customHidden);

  if (isActive() && !IS_MAIL_APP) start(); else stop();
}

// El callback puede llegar en el MISMO tick, con el fichero todavía a medio
// evaluar: las constantes declaradas más abajo (CUSTOM_CSS_ID, los selectores
// de cookies…) estarían en zona muerta y applyState lanzaría, dejando la página
// con el CSS puesto pero sin observer — bloqueador mudo el resto de la sesión.
// Un microtask basta: se procesa cuando la evaluación del script ha terminado.
function aplicarEstadoCuandoTodoExista(data) {
  Promise.resolve().then(() => applyState(data));
}

chrome.storage.local.get(STATE_KEYS, aplicarEstadoCuandoTodoExista);

// Reaccionar en TODAS las pestañas, no sólo en la activa.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (!STATE_KEYS.some(k => k in changes)) return;
  chrome.storage.local.get(STATE_KEYS, aplicarEstadoCuandoTodoExista);
});

// ── Puente con guard.js ──────────────────────────────────────────────────────
// El service worker necesita saber cuándo has hecho clic de verdad para poder
// distinguir la descarga que pides tú de la que arranca sola.
let lastGestureSent = 0;
let lastUserGesture = 0;   // sin throttle: lo usan las guardias anti-falso-positivo

// Todo el estado que consultan las pasadas se declara AQUÍ, antes de nada más.
// chrome.storage puede responder en el mismo tick, y entonces la primera pasada
// corre mientras el resto del fichero aún se está evaluando: una variable `let`
// declarada más abajo estaría en zona muerta y lanzaría ReferenceError. Eso
// mataba start() justo antes de crear el observer — el CSS entraba y el barrido
// no arrancaba nunca.
let cookieSettingsUntil = 0;
// Limpieza de restos: hasta cuándo se siguen buscando velos y bloqueos de
// scroll tras haber quitado un banner o un muro, y qué se tocó para deshacerlo.
let limpiezaHasta = 0;
let cajasVaciasDesde = 0;
let pasadasCajasNombradas = 0;   // 3 pasadas: a los 3, 7 y 11 s de 'load'     // tras 'load' + 3 s: huecos de anuncio que nunca se llenaron
let huerfanasDesde = 0;          // tras 'load': se miran bloqueos sin dueño
const restosVecinos = new Set(); // padres de lo ocultado: ahí suele estar el velo
const cambiosPagina = [];        // [el, prop, valorPrevio, prioridadPrevia] | [el, 'inert']
const modoSinAnuncios = [];      // [el, 'attr'|'class', nombre]
const hojasVistas = new WeakSet();
let reglasMiradas = 0;

function recentGesture(ms) { return Date.now() - lastUserGesture < ms; }

// Cada clic se avisa (son pocos); el teclado, como mucho uno cada 250 ms.
// Con tope en los clics, el segundo clic rápido no llegaba y la pestaña
// rezagada creía que no la habías tocado. Va el instante del EVENTO, no el de
// llegada: el service worker lo compara con cuándo se abrió otra pestaña.
// Qué se pulsó: un botón que habla de descargar, un control cualquiera, o nada
// en concreto. De eso depende cuánto se espera a que llegue el archivo.
const PIDE_ARCHIVO_RE = /descarg|download|export|guardar|\bsave\b|baixar|t[ée]l[ée]charg|herunterladen|scarica|\bzip\b|\bpdf\b|\bcsv\b|\bxlsx?\b|\bdocx?\b|instal/i;
function queSePulso(el) {
  try {
    const c = el.closest('a[href],button,[role="button"],[role="menuitem"],[role="option"],input,label,summary,[onclick]');
    if (!c) return getComputedStyle(el).cursor === 'pointer' ? 'control' : '';
    const t = [c.getAttribute('aria-label'), c.title, c.value, c.id, typeof c.className === 'string' ? c.className : '',
      (c.textContent || '').slice(0, 120), c.getAttribute('href')].join(' ');
    return c.hasAttribute('download') || PIDE_ARCHIVO_RE.test(t) ? 'archivo' : 'control';
  } catch (_) { return ''; }
}

function noteGesture(tipo, objetivo) {
  const now = Date.now();
  if (tipo !== 'pointerdown' && now - lastGestureSent < 250) return;
  lastGestureSent = now;
  try {
    chrome.runtime.sendMessage({ type: 'GESTURE', t: now, que: tipo === 'pointerdown' && objetivo ? queSePulso(objetivo) : '' }, () => void chrome.runtime.lastError);
  } catch (_) {}
}

for (const type of ['pointerdown', 'keydown']) {
  window.addEventListener(type, (e) => {
    if (!e.isTrusted) return;
    // Un clic en el recuadro de ShieldX decide sobre una descarga: no autoriza otras.
    if (typeof dlHost !== 'undefined' && dlHost && e.target === dlHost) return;
    lastUserGesture = Date.now();
    // composedPath()[0] atraviesa el shadow DOM; e.target se queda en el host.
    const objetivo = (typeof e.composedPath === 'function' && e.composedPath()[0]) || e.target;
    if (objetivo && clickWantsCookieUI(objetivo)) restoreCookieUI();
    noteGesture(type, objetivo);
  }, true);
}

window.addEventListener('__shieldx_guard_block', () => {
  killOverlays(true);   // el que intentó abrir la ventana suele ser un overlay
  let d = {};
  try {
    d = JSON.parse(document.documentElement.getAttribute('data-sx-bloqueo') || '{}');
    document.documentElement.removeAttribute('data-sx-bloqueo');
    // El permiso de notificaciones se para en silencio: no te pierdes nada.
    if (d.kind !== 'notificaciones') sxGlobo(d.kind || 'popup', d.url || '');
  } catch (_) {}
  try {
    chrome.runtime.sendMessage({ type: 'GUARD_BLOCKED', kind: String(d.kind || 'popup'),
      url: String(d.url || '').slice(0, 300) }, () => void chrome.runtime.lastError);
  } catch (_) {}
});

// ── Selectores inequívocos: se ocultan siempre, también por CSS ──────────────
const STRONG_SELECTORS = [
  // Los cuatro que comprueban los tests de adblock
  '.adbox', '.banner_ads', '.adsbox', '.textads',
  // Google AdSense / GPT
  'ins.adsbygoogle', 'ins[data-ad-client]', 'ins[data-ad-slot]',
  'div[id*="google_ads"]', 'div[id*="google-ads"]',
  '#adsense', '#adsense-top', '#adsense-bottom',
  '[data-ad-slot]', '[data-ad-client]', '[data-gpt-ad]', '[data-dfp]',
  'div[id^="div-gpt-ad"]', 'div[id^="google_ads_iframe"]',
  // Huecos de Google Publisher Tag: la ruta de la unidad la declara la web y
  // data-google-query-id lo pone GPT al servir el anuncio.
  '[data-ad-unit-path]', '[data-google-query-id]',
  // Anuncios de Amazon (APE/SafeFrame): IMDb, Amazon y webs con su red.
  '[data-ad-details]', 'div[id^="ape_"][id$="_placement"]', 'iframe[id^="ape_"][id$="_iframe"]',
  // Marcado de componentes (React/Next): BBC, The Guardian, etc.
  '[data-testid="ad-unit"]', '[data-testid="ad-slot"]', '[data-component="ad-slot"]',
  '[data-component="ad-unit"]', '[data-component="advert"]',
  '.dfp-ad', '.dfp-slot', '.dfp-unit',
  // iframes de redes publicitarias
  'iframe[src*="doubleclick"]', 'iframe[src*="googlesyndication"]',
  'iframe[src*="adnxs"]', 'iframe[src*="taboola"]', 'iframe[src*="outbrain"]',
  'iframe[src*="criteo"]', 'iframe[src*="//media.net"]', 'iframe[src*=".media.net/"]',
  'iframe[id*="google_ads"]',
  // Redes de contenido patrocinado
  '.trc_rbox',
  // Etiquetas accesibles explícitas
  'div[aria-label="Ads"]', 'div[aria-label="Anuncios"]',
  'div[aria-label="Sponsored"]', 'div[aria-label="Patrocinados"]',
  // Widgets de recomendación pagada, por su nombre EXACTO. Las variantes por
  // subcadena ([class*="taboola"]…) van a la lista con guarda: Le Figaro
  // llama "comments-taboola" al bloque de comentarios de los lectores.
  '.taboola', '[id^="taboola-"]', '.trc_related_container', '.trc_rbox_container',
  '.OUTBRAIN', '.ob-widget', '[id^="outbrain_widget"]', '.criteo', '[id^="criteo_"]',
  '.rc-widget', '[id^="rc-widget"]',
];

// ── Selectores ambiguos: sólo tras pasar la guardia isSafeToHide() ───────────
// Nombres como .ad, #ads o .sponsored aparecen también en contenido legítimo
// (direcciones, secciones de tienda, artículos), así que aquí no se ocultan a
// ciegas y nunca se meten en la hoja de estilo.
const WEAK_SELECTORS = [
  '[id*="taboola"]', '[class*="taboola"]', '[id*="outbrain"]', '[class*="outbrain"]', '[id*="criteo"]', '[class*="criteo"]', '[id*="revcontent"]', '[class*="rc-widget"]',
  // Etiqueta de accesibilidad del hueco (Twitch, webs con buena a11y). Con
  // guarda: solo si dentro hay iframe, imagen o enlace.
  '[aria-label="Advertisement"]', '[aria-label="Advertising"]', '[aria-label="Publicidad"]',
  '[aria-label="Anuncio"]', '[aria-label="Werbung"]', '[aria-label="Publicité"]',
  '[data-a-target$="-ad-slot"]',
  '#ad', '#ads', '#ad-top', '#ad-bottom', '#ad-left', '#ad-right',
  '#ad-wrap', '#ad-wrapper', '#ad-container', '#ad-header', '#ad-footer',
  '#ads-top', '#ads-bottom', '#top-ad', '#bottom-ad', '#right-ad', '#left-ad',
  '#sidebar-ad', '#banner-ad', '#leaderboard-ad', '#rectangle-ad',
  '#ad_top', '#ad_bottom', '#ad_left', '#ad_right', '#ad_banner', '#ad_box',
  '#ad_container', '#ad_wrapper', '#ad_unit', '#ad_slot', '#ad_frame',
  '#advertisement', '#advertisement-top', '#advertisement-bottom',
  '#sponsored-links',
  '.ad', '.ads', '.ad-unit', '.ad-slot', '.ad-container', '.ad-wrapper',
  '.ad-block', '.ad-box', '.ad-banner', '.ad-top', '.ad-bottom',
  '.ad-left', '.ad-right', '.ad-sidebar', '.ad-header', '.ad-footer',
  '.ad-zone', '.ad-space', '.ad-area', '.ad-frame', '.ad-inner',
  '.advertisement', '.advertisement-top', '.advertisement-bottom',
  '.advertising', '.advertorial',
  '.banner-ad', '.banner-ads', '.banner-advertisement',
  '.leaderboard-ad', '.billboard-ad', '.sidebar-ad', '.sidebar-ads',
  '.sponsored-content', '.sponsored-links', '.sponsored-post',
  '.promo-ad', '.promo-banner',
  '.native-ad', '.native-ads', '.native-advertisement',
  '.text-ad', '.text-ads', '.display-ad', '.display-ads',
  '.adsense-ad', '.adsense-wrapper',
  '.advert', '.adverts', '.advert-banner', '.advert-block',
  '.sticky-ad', '.sticky-ads', '.fixed-ad', '.floating-ad', '.adhesion',
  'iframe[id*="ad_"]',
  '[data-ad]', '[data-ads]', '[data-ad-unit]', '[data-ad-type]',
  '[data-ad-size]', '[data-ad-id]', '[data-advertisement]',
  '[data-sponsored]', '[data-sponsor]', '[data-native-ad]',
];

// Resultados patrocinados de buscadores: inequívocos dentro de su dominio.
const GOOGLE_SELECTORS = [
  '[data-text-ad]', '.uEierd', '#tads', '#tadsb', '#bottomads', '#tvcap',
  '.commercial-unit-desktop-top', '.commercial-unit-desktop-rhs',
  '.commercial-unit-mobile-top', '.commercial-unit-mobile-bottom',
  '.cu-container', '.pla-unit', '.mnr-c.pla-unit', '.V3FYCf', '.ads-ad',
  '.shopping-carousel-container', '#shop-carousel',
];

const BING_SELECTORS = [
  '.sb_add', '.b_adLastChild', '#b_results .b_ad',
  '.b_adBottom', '.b_adSlug', '.product-ad',
  '.b_adcaret', '.b_adlabel', '[data-bm="20"]',
  '.ad_sc', '.sb_adsN', '.sb_adsNv2', '#b_adsa', '#b_adsb',
];

const DDG_SELECTORS = [
  '[data-testid="ad"]', '.badge--ad', '.result--ad',
  '.result__sponsored', '.result--sponsored',
];

const YAHOO_SELECTORS = [
  '.dd.ads', '.layoutMiddle .ads', '#rhs_ads', '.sp-i',
  '#ysm_ad', '#ystAboveResultsAdBlock',
];

const YOUTUBE_SELECTORS = [
  '.ytp-ad-module', '#player-ads', '#masthead-ad',
  '.ytd-banner-promo-renderer', 'ytd-promoted-sparkles-web-renderer',
  'ytd-display-ad-renderer', 'ytd-promoted-video-renderer',
  '.video-ads', 'ytd-ad-slot-renderer', '.ytd-companion-slot-renderer',
  'ytd-promoted-sparkles-text-search-renderer',
  'ytd-search-pyv-renderer', 'ytd-in-feed-ad-layout-renderer',
  'ytd-action-companion-ad-renderer', '#offer-module',
  'ytd-statement-banner-renderer', '.ytp-ad-overlay-container',
  '.ytp-ad-image-overlay', '.ytp-ad-text-overlay',
  'ytd-shopping-companion-ad-renderer',
];

// Scripts de redes publicitarias a retirar del DOM.
// 'ads.js' va como expresión regular: con includes() también casaba con
// downloads.js, uploads.js o threads.js.
const AD_SCRIPT_PATTERNS = [
  'adsbygoogle', 'googlesyndication', 'doubleclick', 'adservice.google',
  'adnxs.com', 'taboola.com', 'outbrain.com', 'criteo.com', '//media.net', '.media.net/',
  'pubmatic.com', 'rubiconproject.com', 'openx.net', 'smartadserver.com',
  'appnexus.com', 'teads.tv', 'adform.net', 'sizmek.com', 'undertone.com',
  'mgid.com', 'revcontent.com', 'mouseflow.com', 'hotjar.com',
  'luckyorange.com', 'freshmarketer.com',
  '/widget/ads.', '/pagead.js',
  'adcolony.com', 'unityads.unity3d.com',
  // Analítica y experimentación
  // analytics.js y gtag ya los corta la red; retirar aquí la etiqueta impedía
  // que guard.js viera el fallo y contestase por ellos (atenderAnalitica).
  'google-analytics.com/ga.js',
  'optimizely.com', 'vwo.com', 'abtasty.com', 'ab-tasty.com',
  'kameleoon.com', 'convertexperiments.com',
  'fingerprintjs.com', 'fpjscdn.net',
  'coinhive.com', 'crypto-loot.com', 'cryptoloot.pro',
  'skimlinks.com', 'viglink.com',
];

const AD_SCRIPT_RE = /(^|[\/._-])ads\.js(\?|$)/i;

// Solo nombres que dicen "anuncio" de forma inequívoca. '/banners/' o
// 'advertisement' a secas se llevaban por delante los banners legítimos de
// tiendas y portadas (hero, promociones propias).
const BANNER_IMG_PATTERNS = [
  'pr_advertising', 'ads_banner', 'ad_banner', 'banner_ad',
];

const AD_IFRAME_SELECTOR =
  'iframe[src*="imasdk.googleapis"],iframe[src*="fwmrm.net"],' +
  'iframe[src*="springserve"]';

// ── Compilación de selectores ────────────────────────────────────────────────
// Un querySelectorAll con la lista unida por comas en lugar de uno por
// selector: mismo resultado, una fracción del coste.
function compile(list) {
  const valid = [];
  for (const sel of list) {
    try { document.createDocumentFragment().querySelector(sel); valid.push(sel); }
    catch (_) { /* selector no soportado por este Chrome */ }
  }
  return valid.join(',');
}

let strongQuery = '';
let weakQuery   = '';

function buildQueries() {
  const strong = [...STRONG_SELECTORS];
  const weak   = [...WEAK_SELECTORS];
  if (IS_GOOGLE_SEARCH)                    strong.push(...GOOGLE_SELECTORS);
  if (hostMatches('bing.com'))             strong.push(...BING_SELECTORS);
  if (hostMatches('duckduckgo.com'))       strong.push(...DDG_SELECTORS);
  if (hostMatches('yahoo.com'))            strong.push(...YAHOO_SELECTORS);
  if (hostMatches('youtube.com'))          strong.push(...YOUTUBE_SELECTORS);
  strongQuery = compile(strong);
  weakQuery   = compile(weak);
}

// ── Resultados patrocinados por etiqueta ─────────────────────────────────────
// Los buscadores rotan las clases de sus anuncios (#tads, .uEierd… llevan años
// caducando), así que los selectores fijos dejan de valer. Lo que no cambia es
// la etiqueta legal visible: "Patrocinado", "Sponsored", "Anuncio". Se busca ese
// texto y se oculta el bloque de resultado que lo contiene.
// Sólo el buscador: con /(^|\.)google\./ entraban también mail.google.com,
// drive.google.com y docs.google.com, que no tienen resultados que filtrar y
// sí clases ofuscadas que pueden coincidir por casualidad.
const IS_GOOGLE_SEARCH = /^google\.[a-z.]+$/.test(HOST);

const IS_SEARCH =
  IS_GOOGLE_SEARCH || hostMatches('bing.com') ||
  hostMatches('duckduckgo.com')       || hostMatches('yahoo.com') ||
  hostMatches('ecosia.org')           || hostMatches('search.brave.com') ||
  hostMatches('startpage.com')        || hostMatches('qwant.com');

const SPONSOR_LABELS = new Set([
  'patrocinado', 'patrocinada', 'patrocinados', 'patrocinadas',
  'resultados patrocinados', 'resultado patrocinado',
  'sponsored', 'sponsored result', 'sponsored results',
  'anuncio', 'anuncios', 'publicidad',
  'werbung', 'gesponsert', 'annonce', 'annonces', 'sponsorisé',
  'sponsorizzato', 'ad', 'ads',
]);

// Contenedores donde puede vivir la etiqueta. Limitarlo a la zona de resultados
// evita recorrer toda la página.
const LABEL_ROOTS =
  '#center_col,#rso,#tads,#tadsb,#bottomads,#tvcap,#b_content,#b_results,' +
  '#links,#web,#main,[role="main"]';

// Ancestros que delimitan "un resultado". El orden importa: closest() devuelve
// el primero que encuentra subiendo, así que los envoltorios concretos van
// antes que [data-hveid], que en Google llega a envolver la página entera.
const RESULT_BLOCK =
  '.MjjYud,.g,[data-text-ad],li.b_ad,li.b_algo,article,' +
  '[data-testid="result"],.result,li,[data-hveid]';

// Contenedores estructurales: si el bloque resuelto es uno de estos, la
// etiqueta estaba suelta y ocultarlo se llevaría la página por delante.
const FORBIDDEN_BLOCKS = new Set([
  'rso', 'search', 'center_col', 'rcnt', 'main', 'cnt',
  'appbar', 'top_nav', 'botstuff', 'b_content', 'b_results', 'links', 'web',
]);

function hideSponsoredResults() {
  if (!IS_SEARCH) return 0;
  let n = 0;
  let roots;
  try { roots = document.querySelectorAll(LABEL_ROOTS); } catch (_) { return 0; }

  for (const root of roots) {
    let nodes;
    try {
      nodes = root.querySelectorAll(
        'span:not([data-sx-lbl]),div:not([data-sx-lbl]),' +
        'a:not([data-sx-lbl]),b:not([data-sx-lbl]),cite:not([data-sx-lbl])'
      );
    } catch (_) { continue; }

    for (const el of nodes) {
      // Sólo hojas de texto: la etiqueta nunca envuelve a otros elementos.
      if (el.children.length !== 0) continue;
      el.setAttribute('data-sx-lbl', '1');

      const t = normalizeText(el.textContent);
      if (!t || t.length > 26 || !SPONSOR_LABELS.has(t)) continue;

      const block = el.closest(RESULT_BLOCK);
      if (!block || block.hasAttribute('data-sx')) continue;

      // No tirar de todo el contenedor de resultados por una etiqueta suelta.
      if (FORBIDDEN_BLOCKS.has(block.id)) continue;
      if ((block.textContent || '').length > 4000) continue;
      if (block.querySelector('input,textarea,form')) continue;
      if (block.querySelectorAll('.MjjYud,.b_algo').length > 1) continue;
      // Un anuncio de buscador lleva la etiqueta en la cabecera. Si delante
      // hay texto de sobra, la etiqueta es de algo anidado (la tarjeta de
      // producto dentro del resumen de IA de Bing mientras aún se escribe) y
      // ocultar el bloque se llevaría la respuesta entera.
      try {
        const r = document.createRange();
        r.setStart(block, 0);
        r.setEndBefore(el);
        if (normalizeText(r.toString()).length > 120) continue;
      } catch (_) {}

      hide(block);
      n++;
    }
  }
  return n;
}

// ── Guardia contra falsos positivos ──────────────────────────────────────────
// Evita que un `.ad` o un `#ads` legítimo se lleve por delante media página.
const STRUCTURAL = new Set([
  'HTML', 'BODY', 'MAIN', 'ARTICLE', 'HEADER', 'FOOTER', 'NAV',
  'SECTION', 'FORM', 'TABLE', 'TBODY', 'UL', 'OL', 'VIDEO', 'AUDIO'
]);

// Formatos publicitarios estándar (IAB). Un hueco con estas medidas es un
// anuncio aunque esté vacío; una caja de cualquier otro tamaño, no tanto.
const AD_SIZES = [
  [300, 250], [336, 280], [728, 90], [970, 90], [970, 250], [320, 50], [320, 100],
  [300, 600], [160, 600], [120, 600], [300, 100], [468, 60], [250, 250], [200, 200],
];

function tieneMedidaDeAnuncio(r) {
  return AD_SIZES.some(([w, h]) =>
    Math.abs(r.width - w) <= 2 && Math.abs(r.height - h) <= 2);
}

function isSafeToHide(el) {
  if (STRUCTURAL.has(el.tagName)) return false;

  // Un anuncio no lleva párrafos de texto: si los lleva, es contenido.
  // textContent no fuerza reflow, a diferencia de innerText.
  const texto = (el.textContent || '').trim();
  if (texto.length > 600) return false;

  // Ni formularios, ni reproductores, ni navegación principal.
  if (el.querySelector('video,audio,input,textarea,select,nav,main,article')) return false;

  // Ni nada que ocupe media pantalla.
  const r = el.getBoundingClientRect();
  const viewport = (window.innerWidth || 1) * (window.innerHeight || 1);
  if (r.width * r.height > viewport * 0.5) return false;

  // Y una frase suelta no es un anuncio. Los nombres de esta lista (.promo-banner,
  // .ad-box…) los usan también los avisos de la propia web —«tu pedido se ha
  // guardado»— y ocultarlos deja al usuario sin enterarse de nada. Un anuncio de
  // verdad trae algo que enseñar (imagen, iframe, enlace), tiene medidas de
  // formato publicitario, o está vacío del todo.
  const tieneCarga = !!el.querySelector('img,iframe,picture,canvas,svg,a[href],ins');
  if (!tieneCarga && !tieneMedidaDeAnuncio(r) && texto.length > 25) return false;

  // Autopromoción: con texto propio, todos sus enlaces a la propia web y nada
  // servido de fuera (iframe, <ins>) es la web hablando de sí misma —la
  // tarjeta regalo de Decathlon bajo .promo-banner—, no publicidad.
  if (texto.length > 25 && !el.querySelector('iframe,ins,[data-ad-client],[data-google-query-id]')) {
    let enlaces = [];
    try { enlaces = el.querySelectorAll('a[href]'); } catch (_) {}
    if (enlaces.length) {
      let propios = true;
      for (const a of enlaces) {
        let h = '';
        try { h = new URL(a.href, location.href).hostname; } catch (_) {}
        if (!h || baseDomain(h) !== baseDomain(HOST)) { propios = false; break; }
      }
      if (propios) return false;
    }
  }

  return true;
}

// ── Ocultado / restauración ──────────────────────────────────────────────────
// El estado se marca en el propio nodo (data-sx) en lugar de guardarlo en un
// Set: así no se retienen nodos eliminados en páginas de vida larga.
//   data-sx="1" → oculto por ShieldX     data-sx="0" → visto y descartado
const HIDE_PROPS = ['display', 'visibility', 'height', 'min-height', 'overflow'];
const HIDE_STORE = new WeakMap();   // nodo -> estilos en línea que tenía antes

function hide(el) {
  // Se guarda lo que la página ya tenía en línea: restaurar borrando la
  // propiedad se llevaba también el height/display originales del sitio.
  if (!HIDE_STORE.has(el)) {
    const st = el.style;
    const leer = typeof st.getPropertyValue === 'function';
    HIDE_STORE.set(el, HIDE_PROPS.map(p =>
      [p, leer ? st.getPropertyValue(p) : '', leer ? st.getPropertyPriority(p) : '']));
  }
  el.setAttribute('data-sx', '1');
  el.style.setProperty('display', 'none', 'important');
  el.style.setProperty('visibility', 'hidden', 'important');
  el.style.setProperty('height', '0', 'important');
  el.style.setProperty('min-height', '0', 'important');
  el.style.setProperty('overflow', 'hidden', 'important');
}

// Un elemento vacío colocado fuera de la página (left:-1000px) no lo ve nadie:
// ocultarlo no quita ningún anuncio. Suele ser el cebo con el que una web mira
// si hay bloqueador (Bild echaba a otra página por esto). No se marca: si más
// tarde se llena o entra en pantalla, la siguiente pasada lo oculta.
function vacioFueraDePantalla(el) {
  try {
    if (el.children.length || (el.textContent || '').trim()) return false;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    if (r.right + (window.scrollX || 0) > 0 && r.bottom + (window.scrollY || 0) > 0) return false;
    const p = getComputedStyle(el).position;
    return p === 'absolute' || p === 'fixed';
  } catch (_) { return false; }
}
// Lo mismo para la hoja de estilos, que no puede medir: solo posiciones de -999 o más.
const CSS_NO_FUERA = ':not(:empty[style*="-999"]):not(:empty[style*="-1000"])';

function unhide(el) {
  const prev = HIDE_STORE.get(el);
  for (const p of HIDE_PROPS) el.style.removeProperty(p);
  if (prev) {
    for (const [p, v, prio] of prev) if (v) el.style.setProperty(p, v, prio);
    HIDE_STORE.delete(el);
  }
  el.removeAttribute('data-sx');
}

function restoreAll() {
  document.querySelectorAll('[data-sx="1"]').forEach(unhide);
  document.querySelectorAll('[data-sx="0"]').forEach(el => el.removeAttribute('data-sx'));
}

// ── Barrido ──────────────────────────────────────────────────────────────────
let domReady = document.readyState !== 'loading';
let pendingDelta = 0;
let reportTimer = null;

function report(n) {
  pendingDelta += n;
  if (reportTimer) return;
  reportTimer = setTimeout(() => {
    const delta = pendingDelta;
    pendingDelta = 0;
    reportTimer = null;
    if (delta > 0) {
      try {
        chrome.runtime.sendMessage({ type: 'BLOCKED', delta }, () => void chrome.runtime.lastError);
      } catch (_) { /* contexto de extensión invalidado tras recargarla */ }
    }
  }, 400);
}

function sweep() {
  if (!isActive()) return;
  let removed = 0;
  traducirSelectores();

  if (strongQuery) {
    for (const el of document.querySelectorAll(strongQuery)) {
      if (el.hasAttribute('data-sx') || vacioFueraDePantalla(el)) continue;
      hide(el);
      if (domReady) paso(() => plegarCajas(el));
      removed++;
    }
  }

  // Los ambiguos esperan al DOM parseado: en document_start un contenedor
  // legítimo aún está vacío y la guardia lo confundiría con un anuncio.
  if (domReady && weakQuery) {
    for (const el of document.querySelectorAll(weakQuery)) {
      if (el.hasAttribute('data-sx') || vacioFueraDePantalla(el)) continue;
      if (isSafeToHide(el)) { hide(el); paso(() => plegarCajas(el)); removed++; }
      else el.setAttribute('data-sx', '0');
    }
  }

  // Scripts de redes publicitarias
  for (const el of document.querySelectorAll('script[src]:not([data-sx])')) {
    const src = el.getAttribute('src') || '';
    if (AD_SCRIPT_PATTERNS.some(p => src.includes(p)) || AD_SCRIPT_RE.test(src)) {
      el.setAttribute('data-sx', '1');
      el.remove();
      removed++;
    } else {
      el.setAttribute('data-sx', '0');
    }
  }

  // Imágenes de banner servidas desde el propio sitio
  for (const img of document.querySelectorAll('img[src]:not([data-sx])')) {
    const src = img.getAttribute('src') || '';
    if (BANNER_IMG_PATTERNS.some(p => src.includes(p))) {
      img.setAttribute('data-sx', '1');
      img.style.setProperty('display', 'none', 'important');
      img.removeAttribute('src');
      removed++;
    } else {
      img.setAttribute('data-sx', '0');
    }
  }

  // Flash: ningún Chrome actual lo ejecuta, así que un .swf en la página es
  // siempre un hueco muerto (y casi siempre un anuncio de los de antes). Igual
  // con un <object>/<embed> que apunte a una ruta de banner.
  for (const el of document.querySelectorAll('object:not([data-sx]),embed:not([data-sx])')) {
    const src = el.getAttribute('data') || el.getAttribute('src') || '';
    const tipo = (el.getAttribute('type') || '').toLowerCase();
    if (tipo.includes('shockwave') || /\.swf(\?|#|$)/i.test(src) ||
        BANNER_IMG_PATTERNS.some(p => src.includes(p))) {
      hide(el);
      if (domReady) paso(() => plegarCajas(el));
      removed++;
    } else {
      el.setAttribute('data-sx', '0');
    }
  }

  // iframes de anuncios de vídeo
  for (const el of document.querySelectorAll(AD_IFRAME_SELECTOR)) {
    if (el.hasAttribute('data-sx')) continue;
    hide(el);
    removed++;
  }

  // Banners pintados dentro de un iframe SIN src (about:blank rellenado por
  // script): así sirven sus anuncios las redes de dominios rotativos
  // (Adsterra, PropellerAds…), que cambian de dominio a diario para esquivar
  // las listas. Se reconocen por la forma, no por el dominio: medida estándar
  // de anuncio (IAB), dentro solo imagen/enlace y nada de texto propio.
  if (domReady) removed += iframesDeBanner();
  if (ocultosPorVacio.size) revisarOcultosPorVacio();

  // Huecos reservados para un anuncio que nunca llegó (lo cortó la red): la
  // caja con su etiqueta "Advertisement" y su min-height sigue ahí, vacía.
  if (cajasVaciasDesde && Date.now() >= cajasVaciasDesde) {
    removed += plegarCajasVacias();
    removed += iframesDeAnuncioVacios();
    if (pasadasCajasNombradas < 3 && Date.now() >= cajasVaciasDesde + pasadasCajasNombradas * 4000) {
      pasadasCajasNombradas++;
      removed += cajasDeAnuncioVacias();
    }
  }

  // Webs con el DOM cifrado: lo que el traductor de la página casó con
  // nuestros selectores (lo marca guard.js, ver traducirSelectores).
  removed += ocultarMarcadosPorTraductor();

  // Resultados patrocinados de buscadores (por etiqueta, no por clase)
  if (domReady) removed += hideSponsoredResults();

  if (removed > 0) report(removed);
}

// ── Webs que cifran las clases de su DOM ─────────────────────────────────────
// Fandom (y quien use el mismo sistema) guarda en el DOM real "adsbygoogle"
// como "gvtfammntvngc6owvuuvca" y parchea querySelectorAll para traducir. Los
// selectores de aquí no casan con nada. guard.js, que vive en el mundo de la
// página, detecta el parche y ejecuta nuestros selectores con el traductor de
// la página; marca lo hallado con data-sx-m (s fuerte, w ambiguo, c cookies).
let selectoresPublicados = false;
function traducirSelectores() {
  const raiz = document.documentElement;
  if (!raiz) return;
  try { window.dispatchEvent(new CustomEvent('__shieldx_traducir')); } catch (_) { return; }
  if (raiz.getAttribute('data-sx-cifrado') !== '1' || selectoresPublicados) return;
  // Solo en webs cifradas se dejan los selectores a la vista de la página.
  selectoresPublicados = true;
  try {
    if (strongQuery) raiz.setAttribute('data-sx-qs', strongQuery);
    if (weakQuery) raiz.setAttribute('data-sx-qw', weakQuery);
    raiz.setAttribute('data-sx-qc', COOKIE_QUERY);
    window.dispatchEvent(new CustomEvent('__shieldx_traducir'));
  } catch (_) {}
}

function ocultarMarcadosPorTraductor() {
  let n = 0;
  let nodos;
  try { nodos = document.querySelectorAll('[data-sx-m="s"]:not([data-sx]),[data-sx-m="w"]:not([data-sx])'); }
  catch (_) { return 0; }
  for (const el of nodos) {
    if (vacioFueraDePantalla(el)) continue;
    if (el.getAttribute('data-sx-m') === 's' || (domReady && isSafeToHide(el))) {
      hide(el); paso(() => plegarCajas(el)); n++;
    } else if (domReady) el.setAttribute('data-sx', '0');
  }
  return n;
}

function iframesDeBanner() {
  let n = 0;
  let marcos;
  try { marcos = document.querySelectorAll('iframe:not([data-sx])'); } catch (_) { return 0; }
  for (const f of marcos) {
    const src = (f.getAttribute('src') || '').trim();
    if (src && !/^(about:blank|javascript:)/i.test(src)) continue;   // con src: lo deciden las reglas de red
    if (f.hasAttribute('srcdoc')) { f.setAttribute('data-sx', '0'); continue; }  // contenido propio de la web
    let r;
    try { r = f.getBoundingClientRect(); } catch (_) { continue; }
    if (r.width < 2 || r.height < 2) continue;          // aún sin pintar: otra pasada
    if (!tieneMedidaDeAnuncio(r)) { f.setAttribute('data-sx', '0'); continue; }
    let doc;
    try { doc = f.contentDocument; } catch (_) { continue; }
    if (!doc || !doc.body) continue;
    // Un editor de texto, un formulario o un widget con texto no es un banner.
    if (doc.body.isContentEditable || doc.querySelector('input,textarea,select,[contenteditable="true"]')) {
      f.setAttribute('data-sx', '0'); continue;
    }
    const texto = (doc.body.innerText || '').trim();
    const carga = doc.querySelector('img,a[href],picture,video,canvas,iframe');
    if (!carga) continue;                                // vacío por ahora: se mira luego
    if (texto.length > 40) { f.setAttribute('data-sx', '0'); continue; }
    hide(f);
    paso(() => plegarCajas(f));
    n++;
  }
  return n;
}

// ── Capas que roban el primer clic ───────────────────────────────────────────
// En las webs de descarga y streaming pirata hay una capa transparente encima
// de todo: pulses donde pulses, el clic se lo come ella y abre otra pestaña.
// En vez de recorrer el DOM se mira qué hay justo bajo el centro de la pantalla,
// que es donde está el botón que el usuario cree estar pulsando.
function isClickTrap(el) {
  if (!el || el === document.body || el === document.documentElement) return false;
  if (STRUCTURAL.has(el.tagName)) return false;
  // Nunca dentro de un diálogo: eso es un modal que alguien quiere ver.
  try { if (el.closest && el.closest('dialog,[role="dialog"],[role="alertdialog"]')) return false; }
  catch (_) {}

  const r = el.getBoundingClientRect();
  const vw = window.innerWidth || 1, vh = window.innerHeight || 1;
  if (r.width * r.height < vw * vh * 0.85) return false;      // no cubre la pantalla

  if ((el.textContent || '').trim().length > 10) return false; // tiene contenido
  if (el.querySelector('img,video,canvas,svg,input,form')) return false;

  const s = getComputedStyle(el);
  if (s.position !== 'fixed' && s.position !== 'absolute') return false;

  // Debe ser algo pulsable: un backdrop de modal legítimo no lo es.
  const pulsable = el.tagName === 'A' || s.cursor === 'pointer' ||
                   el.hasAttribute('onclick') || el.hasAttribute('href');
  return pulsable;
}

function killOverlays(force) {
  // Igual que con las cookies: dentro de un iframe, la "capa a pantalla
  // completa" es el propio contenido del iframe, no una trampa.
  if (!isActive() || !IS_TOP_FRAME) return 0;
  // Tras un clic del usuario, la capa que acaba de aparecer suele ser el
  // backdrop de SU modal (un pop-up de configuración, un lightbox). Solo se
  // actúa en caliente cuando viene del guard, que sí tiene la prueba del
  // delito: la trampa acaba de intentar abrir una ventana.
  if (!force && recentGesture(1500)) return 0;
  const vw = window.innerWidth || 1, vh = window.innerHeight || 1;
  let n = 0;
  // Varias pasadas: suelen venir apiladas de dos en dos.
  for (let i = 0; i < 3; i++) {
    let el;
    try { el = document.elementFromPoint(Math.round(vw / 2), Math.round(vh / 2)); }
    catch (_) { break; }
    if (!isClickTrap(el)) break;
    try { el.remove(); } catch (_) { hide(el); }
    n++;
  }
  if (n > 0) report(n);
  return n;
}

// ── Muros de "desactiva tu bloqueador" ───────────────────────────────────────
// Distinto de un muro de pago: aquí no se pide dinero ni una cuenta, se tapa el
// contenido hasta que apagues el bloqueador. Se retira la capa y se devuelve el
// scroll, que es lo único que hace falta; NO se pulsa ningún botón suyo ni se
// finge que no hay bloqueador.
//
// El listón es alto a propósito: tiene que hablar de bloqueadores de anuncios
// (un artículo SOBRE adblockers no vale: lo que cuenta es un aviso corto) y
// además estar tapando la página o haber dejado el scroll bloqueado.
const ANTIADBLOCK_RE =
  /(ad\s?-?block|adblocker|bloqueador\s+de\s+anuncios|bloqueadores\s+de\s+anuncios|desactiva\w*\s+(tu|el)\s+bloqueador|werbeblocker|bloqueur\s+de\s+publicit)/i;
const ANTIADBLOCK_PEDIDO_RE =
  /(desactiv|desactív|deshabilit|desconect|apag|disable|turn\s+off|whitelist|lista\s+blanca|permitir\s+anuncios|allow\s+ads|pause\s+it|desbloquea)/i;

function scrollBloqueado() {
  try {
    for (const el of [document.documentElement, document.body]) {
      if (!el) continue;
      const s = getComputedStyle(el);
      if (s.overflow === 'hidden' || s.position === 'fixed') return true;
    }
  } catch (_) {}
  return false;
}

function killAntiAdblock() {
  if (!isActive() || !IS_TOP_FRAME || !domReady || !antiAdblockWalls) return 0;

  let candidatos;
  try {
    candidatos = document.querySelectorAll(
      'div:not([data-sx-aab]),section:not([data-sx-aab]),' +
      'aside:not([data-sx-aab]),dialog:not([data-sx-aab])');
  } catch (_) { return 0; }

  const vw = window.innerWidth || 1, vh = window.innerHeight || 1;
  let n = 0;

  for (const el of candidatos) {
    if (el.hasAttribute('data-sx')) continue;
    const texto = (el.textContent || '').trim();
    // Un aviso es corto. Un artículo sobre bloqueadores, no.
    if (texto.length < 15 || texto.length > 700) continue;
    if (!ANTIADBLOCK_RE.test(texto) || !ANTIADBLOCK_PEDIDO_RE.test(texto)) continue;

    el.setAttribute('data-sx-aab', '1');   // visto: no volver a mirarlo

    let s;
    try { s = getComputedStyle(el); } catch (_) { continue; }
    const flotante = s.position === 'fixed' || s.position === 'absolute' || s.position === 'sticky';
    if (!flotante) continue;

    const r = el.getBoundingClientRect();
    const tapaLaPagina = r.width * r.height > vw * vh * 0.35;

    // El fondo oscuro suele ser el padre inmediato: a pantalla completa,
    // flotante y sin más contenido que el propio aviso. Un muro modal centrado
    // no tapa la pantalla por sí mismo, pero su fondo sí — y sin mirarlo, el
    // caso más común de todos se escapaba.
    let backdrop = null;
    const padre = el.parentElement;
    if (padre && padre !== document.body && padre !== document.documentElement) {
      try {
        const rp = padre.getBoundingClientRect();
        const sp = getComputedStyle(padre);
        if (rp.width * rp.height > vw * vh * 0.8 &&
            (sp.position === 'fixed' || sp.position === 'absolute') &&
            (padre.textContent || '').trim().length <= texto.length + 40) {
          backdrop = padre;
        }
      } catch (_) {}
    }

    // Te tapa la pantalla, tiene fondo que la tapa, o te ha dejado sin scroll.
    // Si no hace ninguna de las tres, es un aviso discreto y se queda.
    if (!tapaLaPagina && !backdrop && !scrollBloqueado()) continue;

    if (backdrop) hide(backdrop);
    hide(el);
    marcarLimpieza(backdrop || el);
    unlockScroll();
    n++;
  }

  if (n > 0) report(n);
  return n;
}

// ── Meta refresh hacia otro dominio ──────────────────────────────────────────
// El <meta http-equiv="refresh"> que te lleva solo a otra web es un vector
// clásico de redirección forzada, y location es inparcheable desde script.
// Dentro del mismo sitio se respeta (hay webs legítimas que lo usan para
// recargarse); hacia otro dominio se retira antes de que dispare.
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
function baseDomain(h) { return dominioBase(h); }

// Páginas cuyo ÚNICO trabajo es mandarte a otro sitio: google.com/url, los
// rastreadores de clics de los correos, l.facebook.com, out.reddit.com, t.co…
// Al abrir un enlace desde fuera (otra app, el correo, un resultado copiado)
// llegas a ellas, y quitarles el refresh te dejaba atascado en una página en
// blanco. Se reconocen por el refresh inmediato y por no tener contenido, o
// por la ruta típica de redirector. Lo que se sigue quitando es el refresh
// con retardo metido en una página con contenido: el anuncio que te arrastra
// a otra web mientras lees.
const RUTA_REDIRECTORA_RE =
  /^\/(url|redirect|redir|out|outbound|go|goto|away|exit|external|link|links|l\.php|r|click|track|trk|ls\/click|safelink|leaving)(\/|$|\?|\.)/i;

function esPaginaRedirectora(content) {
  const retardo = parseFloat(String(content).split(/[;,]/)[0]) || 0;
  if (retardo > 5) return false;
  if (RUTA_REDIRECTORA_RE.test(location.pathname)) return true;
  if (/[?&](url|u|q|dest|destination|target|to|redirect|redirect_uri|link)=https?/i.test(location.search)) return true;
  // Sin cuerpo cargado todavía (document_start) o casi vacío: una pasarela.
  const texto = document.body ? (document.body.textContent || '').trim() : '';
  return retardo <= 1 && texto.length < 600;
}

function stripMetaRefresh() {
  if (!isActive()) return;
  let nodes;
  try { nodes = document.querySelectorAll('meta[http-equiv="refresh" i]:not([data-sx])'); }
  catch (_) { return; }
  for (const m of nodes) {
    m.setAttribute('data-sx', '0');
    const c = m.getAttribute('content') || '';
    const match = c.match(/url\s*=\s*['"]?([^'";]+)/i);
    if (!match) continue;   // refresh sin URL: recarga de la propia página
    try {
      const dest = new URL(match[1].trim(), location.href);
      if (dest.protocol !== 'http:' && dest.protocol !== 'https:') continue;
      if (baseDomain(dest.hostname) === baseDomain(location.hostname)) continue;
      if (esPaginaRedirectora(c)) continue;
      m.setAttribute('data-sx', '1');
      m.remove();
      report(1);
    } catch (_) {}
  }
}

// ── CSS inyectado (sólo selectores inequívocos) ──────────────────────────────
const CSS_ID = 'shieldx-css';

function injectCSS() {
  if (document.getElementById(CSS_ID)) return;
  const style = document.createElement('style');
  style.id = CSS_ID;
  style.textContent = strongQuery
    ? ':is(' + strongQuery + ')' + CSS_NO_FUERA + '{display:none!important;visibility:hidden!important;' +
      'height:0!important;min-height:0!important;overflow:hidden!important;' +
      'pointer-events:none!important}'
    : '';
  (document.head || document.documentElement).appendChild(style);
}

function removeCSS() {
  const el = document.getElementById(CSS_ID);
  if (el) el.remove();
}

// ── Observador único, con coalescing ─────────────────────────────────────────
// Un solo observer para anuncios y cookies. Las mutaciones se agrupan y se
// procesan como mucho cada MIN_INTERVAL ms; antes cada mutación disparaba un
// barrido completo y en sitios con DOM vivo eso bloqueaba el hilo principal.
const MIN_INTERVAL = 250;
let observer   = null;
let scheduled  = false;
let lastRun    = 0;

// Cada pasada va aislada: si una falla, las demás siguen. Antes, un fallo en
// cualquier punto se llevaba por delante el resto de la pasada Y —cuando
// ocurría en la primera, la de start()— impedía crear el observer, dejando el
// bloqueador mudo el resto de la vida de la página.
function paso(fn) {
  try { fn(); } catch (_) { /* una pasada rota no puede tumbar a las demás */ }
}

function runPasses() {
  scheduled = false;
  // Una pasada ya programada puede disparar DESPUÉS de pausar o excluir el sitio:
  // sin esta guardia reinyectaba el CSS y volvía a ocultar cosas con ShieldX apagado.
  if (!isActive() || !started) return;
  lastRun = performance.now();
  // Una web puede reemplazar el documento entero con document.write (las de
  // descarga y streaming lo hacen a menudo): se lleva por delante la hoja de
  // estilo inyectada. Reponerla cuesta un getElementById por pasada.
  paso(injectCSS);
  paso(reponerCustomCSS);
  paso(sweep);
  paso(stripMetaRefresh);
  paso(skipCookies);
  paso(killAntiAdblock);
  paso(limpiarBarreras);
  paso(activarModoSinAnuncios);
  if (domReady) paso(killOverlays);
}

function schedule() {
  if (scheduled || !isActive()) return;
  scheduled = true;
  const wait = Math.max(0, MIN_INTERVAL - (performance.now() - lastRun));
  setTimeout(() => {
    // requestAnimationFrame NO dispara en una pestaña oculta: si se abre un
    // enlace en segundo plano (Ctrl+clic) el barrido se quedaba esperando un
    // frame que no llega, y la pestaña seguía sin limpiar. Con la página
    // oculta no hay que sincronizarse con nada: se corre y punto.
    if (document.visibilityState === 'hidden') runPasses();
    else requestAnimationFrame(runPasses);
  }, wait);
}

// Y al volver a ella, un repaso inmediato.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && isActive()) schedule();
});

function start() {
  if (started) return;   // idempotente: antes cada activación añadía un observer más
  started = true;
  paso(buildQueries);
  paso(injectCSS);
  // El observer PRIMERO: es lo que mantiene vivo el bloqueo durante toda la
  // vida de la página. Si se crea después de la primera pasada, cualquier
  // tropiezo en esa pasada deja la página sin vigilancia.
  observer = new MutationObserver(schedule);
  // Se observa `document`, no `document.documentElement`: si la página se
  // reescribe con document.write, el <html> es OTRO nodo y un observer atado al
  // antiguo se queda ciego para siempre. `document` no cambia nunca.
  observer.observe(document, { childList: true, subtree: true });
  runPasses();
}

function stop() {
  if (!started) return;
  started = false;
  if (observer) { observer.disconnect(); observer = null; }
  removeCSS();
  deshacerBarreras();
  desactivarModoSinAnuncios();
  restoreAll();   // pausar ahora devuelve la página a su estado original
}

document.addEventListener('DOMContentLoaded', () => {
  domReady = true;
  if (isActive()) schedule();
});

window.addEventListener('load', () => {
  if (!isActive()) return;
  // Los CMP de cookies suelen aparecer con retraso.
  setTimeout(schedule, 400);
  setTimeout(schedule, 1500);
  setTimeout(schedule, 3500);
  // Bloqueos sin dueño (scroll o clics muertos sin nada a la vista): una sola
  // revisión, cuando el CMP ya ha tenido tiempo de aparecer y desaparecer.
  huerfanasDesde = Date.now() + 4000;
  setTimeout(schedule, 4100);
  cajasVaciasDesde = Date.now() + 3000;
});

// ── Banners de cookies ───────────────────────────────────────────────────────
// Política (decisión del usuario): ShieldX NO pulsa botones en su nombre.
// El banner se oculta y se libera el scroll, exactamente como borrar el nodo
// a mano en las herramientas de desarrollo. La web queda sin respuesta de
// consentimiento, así que el banner puede volver en la próxima visita — y se
// volverá a ocultar antes de que se vea.

const COOKIE_SELECTORS = Object.freeze([
  '#onetrust-banner-sdk', '#cookiebanner', '#cookie-banner', '#cookie-notice',
  '#cookie-consent', '#gdpr-banner', '#gdpr-cookie-notice', '#consent-banner',
  '#consent-popup', '#consent-manager', '#cookie-law-info-bar',
  '.cookie-banner', '.cookie-notice', '.cookie-consent', '.cookie-bar',
  '.cookie-popup', '.cookie-alert', '.gdpr-banner', '.consent-banner',
  '#didomi-popup', '.didomi-popup-container',
  '#CybotCookiebotDialog', '.qc-cmp2-container',
  '#axeptio_overlay', '.axeptio_widget',
  '#truste-consent-content',
  '[data-testid="uc-banner"]', '#usercentrics-root',
  '#iubenda-cs-banner', '#borlabs-cookie',
  '#cmplz-cookiebanner', '.cky-consent-container',
  '.cc-window', '.cc-banner',
  '#cookieConsent', '.cookieConsent', '.cookie_consent',
]);

const COOKIE_QUERY = COOKIE_SELECTORS.join(',');

// Detección genérica: verificado en vivo que los selectores fijos no bastan
// (Marca usa .popup-cookies__container, ninguno casaba). Cualquier elemento
// flotante con cookie/consent en id o clase y texto de consentimiento cuenta.
const COOKIE_HINT_QUERY =
  '[id*="ookie"],[class*="ookie"],[id*="onsent"],[class*="onsent"],' +
  '[id*="gdpr"],[class*="gdpr"],[id*="cmpbox"],[class*="cmp-container"]';

const COOKIE_TEXT = /cookie|consent|gdpr|rgpd|privacidad|privacy/;

// Los diálogos genéricos exigen evidencia fuerte: mención explícita a cookies
// Y vocabulario de consentimiento. "Privacy" a secas no vale — cualquier modal
// de login o de registro enlaza la política de privacidad, y con la regla laxa
// esos modales desaparecían (verificado: era la causa de "me bloquea pop-ups").
// Banners del estándar IAB TCF: muchos no dicen "cookies" en ningún sitio
// (Fandom/OneTrust: "store and/or access information on a device", "our 900
// partners", "legitimate interest"). Ese vocabulario es igual de inequívoco.
const TCF_RE = /store and\/or access information|almacenar (?:y\/)?o acceder a (?:la )?informaci[oó]n|stocker et\/ou acc[eé]der|speichern und\/oder abrufen|legitimate interest|inter[eé]s leg[ií]timo|int[eé]r[eê]t l[eé]gitime|berechtigte[ns]? interesse|\d{2,4} (?:partners|socios|partenaires|partner)/;
const DIALOG_COOKIE_RE = /\bcookies?\b|\bgdpr\b|\brgpd\b|consentimiento/;
const DIALOG_ACTION_RE = /aceptar|acepto|accept|agree|consent|rechazar|reject|configurar|preferencias|preferences|manage/;
const BOTON_COOKIES_RE = /\b(acepta|permit|rechaz|allow|accept|reject|decline|refus|autoris|akzept|ablehn|zulassen|erlaub|accett|rifiut|consent)/;
function esFormularioDeUsuario(el) {
  try {
    if (el.querySelector('input[type="password"],input[type="email"],input[type="tel"],input[type="search"],' +
      'input[type="text"],input:not([type]),textarea')) return true;
    if (!el.querySelector('select')) return false;
    // Un desplegable solo no basta si el diálogo es la pregunta de las cookies:
    // Instagram mete en ella el selector de idioma.
    for (const b of el.querySelectorAll('button,[role="button"]')) {
      const t = normalizeText(b.innerText || b.textContent || '');
      if (t.length <= 60 && /\bcookies?\b/.test(t) && BOTON_COOKIES_RE.test(t)) return false;
    }
    return true;
  } catch (_) { return false; }
}
const BOTON_CONSENTIR_RE = /\b(aceptar|acepto|accept|agree|allow|consent|rechazar|reject|deny|decline|accepter|refuser|akzeptieren|ablehnen|accetta|rifiuta)/;

// Iframes de CMP (Sourcepoint, Quantcast, TrustArc…): el banner vive en un
// iframe y desde el marco superior se oculta el iframe entero.
const CMP_IFRAME_QUERY =
  'iframe[id^="sp_message_iframe"],iframe[src*="privacy-mgmt"],' +
  'iframe[src*="consensu.org"],iframe[src*="trustarc"],iframe[src*="consentmanager"]';

// offsetParent es null en position:fixed, que es justo como se posicionan los
// banners de cookies: hay que medir de otra forma.
function isVisible(el) {
  if (!el) return false;
  return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
}

function textoVisible(el) {
  // innerText vacío es una respuesta válida (solo hay scripts o huecos): caer
  // a textContent metería el código de los <script> como si fuera texto.
  // Solo sin innerText (fuera de un navegador) se usa textContent.
  let t;
  try { t = el.innerText; } catch (_) {}
  if (typeof t !== 'string') t = el.textContent || '';
  return normalizeText(t);
}

function normalizeText(t) {
  return (t || '').toLowerCase().trim().replace(/\s+/g, ' ');
}

// El envoltorio más alto que también sea "de cookies": ahí suele estar el
// backdrop que oscurece la página entera.
const COOKIE_WRAP_RE = /ookie|onsent|gdpr|cmpbox/i;

function cookieTopContainer(node) {
  let top = node;
  let p = node.parentElement;
  while (p && p !== document.body && p !== document.documentElement) {
    const cls = typeof p.className === 'string' ? p.className : (p.getAttribute('class') || '');
    if (COOKIE_WRAP_RE.test(cls) || COOKIE_WRAP_RE.test(p.id || '')) top = p;
    p = p.parentElement;
  }
  return top;
}

// Cerrar sin botón: ocultar el banner y devolver el scroll que suelen dejar
// bloqueado. Solo se toca overflow, y solo cuando hemos actuado sobre un CMP.
function unlockScroll() {
  for (const el of [document.documentElement, document.body]) {
    if (!el) continue;
    try {
      const s = getComputedStyle(el);
      const oy = s.overflowY || s.overflow;
      if (oy === 'hidden' || oy === 'clip') {
        guardarYPoner(el, 'overflow-y', el === document.body ? 'visible' : 'auto');
      }
    } catch (_) {}
  }
}

// La capa que envolvía el aviso. Facebook centra su tarjeta en varias cajas a
// pantalla completa sin nombre de cookies: al ocultar solo la tarjeta quedaba
// el velo gris, o una capa invisible que se comía los clics de "Iniciar sesión".
// Se sube mientras el antepasado se haya quedado sin nada que ver, y se oculta
// solo si tapa la página y hay página detrás. Si la web reutiliza esa capa para
// otro diálogo, se le devuelve.
function ocultarCapaVacia(desde) {
  try {
    let capa = null, tapa = false;
    const vw = window.innerWidth || 1, vh = window.innerHeight || 1;
    const cubre = (el) => {
      const r = el.getBoundingClientRect();
      return r.width >= vw * 0.9 && r.height >= vh * 0.85 && r.top < vh * 0.15 && r.bottom > vh * 0.85;
    };
    for (let p = desde.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      if (p.getAttribute('data-sx-cookie') === '0' || tieneContenidoVisible(p)) break;
      capa = p;
      if (cubre(p)) tapa = true;
    }
    if (!capa) return;
    if (!tapa) for (const h of capa.querySelectorAll('*')) if (isVisible(h) && cubre(h)) { tapa = true; break; }
    // Sin nada fuera de ella es la raíz de una app que aún se está pintando.
    if (!tapa || !tieneContenidoVisible(document.body)) return;
    capa.setAttribute('data-sx-cookie', '1');
    hide(capa);
    const obs = new MutationObserver((ms) => {
      if (capa.getAttribute('data-sx') !== '1') { obs.disconnect(); return; }
      const nuevo = ms.some(m => m.target.closest && m.target.closest('[data-sx="1"]') === capa &&
        [...m.addedNodes].some(n => n.nodeType === 1 && n.getAttribute('data-sx') !== '1' &&
          ((n.textContent || '').trim().length > 3 || (n.querySelector && n.querySelector('input,img,iframe,button,video')))));
      if (!nuevo) return;
      obs.disconnect();
      unhide(capa);
      capa.removeAttribute('data-sx-cookie');
    });
    obs.observe(capa, { childList: true, subtree: true });
  } catch (_) {}
}

// Oculta el banner y su backdrop, sin pulsar nada. Y no solo el nodo: muchos
// banners tienen un envoltorio a página completa con clase de cookies (Marca:
// .popup-disagreed-cookies, z-index 99999, 1009px) que no pasa los filtros por
// sí mismo — se sube al ancestro cookie-ish más alto.
function handleCookieContainer(node) {
  if (node.hasAttribute('data-sx-cookie')) return false;
  node.setAttribute('data-sx-cookie', '1');
  const top = cookieTopContainer(node);
  top.setAttribute('data-sx-cookie', '1');   // para poder restaurarlo a petición
  hide(top);
  hide(node);
  ocultarCapaVacia(top);
  marcarLimpieza(top);
  unlockScroll();
  reportCookie();
  return true;
}

// ── El usuario PIDE ver el CMP ───────────────────────────────────────────────
// Verificado en Marca: el botón "Configuración de Cookies" del footer
// re-muestra el MISMO nodo que se ocultó al cargar, y con los estilos inline
// puestos el panel no aparecía jamás. Si el clic cae en un control que habla
// de cookies, se restaura lo oculto ANTES de que corra el handler del sitio
// (vamos en captura de pointerdown) y el ocultador se aparta 30 segundos.
// (cookieSettingsUntil se declara arriba del todo, con el resto del estado.)

const COOKIE_CLICK_RE = /cookie|consent|consentimiento|privacidad|privacy|rgpd|gdpr|cmp/i;

function clickWantsCookieUI(target) {
  let n = target;
  for (let i = 0; n && n.nodeType === 1 && i < 5; i++, n = n.parentElement) {
    const texto = (n.textContent || '').trim();
    if (texto.length <= 80 && COOKIE_CLICK_RE.test(texto)) return true;
    const cls = typeof n.className === 'string' ? n.className : '';
    if (COOKIE_CLICK_RE.test(n.id || '') || COOKIE_CLICK_RE.test(cls)) return true;
  }
  return false;
}

function restoreCookieUI() {
  cookieSettingsUntil = Date.now() + 30000;
  let nodes;
  try { nodes = document.querySelectorAll('[data-sx-cookie="1"]'); } catch (_) { return 0; }
  let n = 0;
  for (const el of nodes) {
    n++;
    unhide(el);
    el.setAttribute('data-sx-cookie', '0');   // elección del usuario: no volver a tocarlo
  }
  return n;
}

// Lo que aparece justo después de un clic lo ha abierto el usuario: el panel
// de "Configurar cookies" del footer, un modal de ajustes… Un banner de verdad
// aparece solo, sin gesto de por medio. Si además trae interruptores por
// finalidad es un panel de preferencias y se respeta PARA SIEMPRE; un banner
// llano que solo coincidió en el tiempo con un clic (navegación SPA) se deja
// sin marcar y cae en la siguiente pasada.
function skipUserInvoked(n) {
  try {
    if (n.querySelector('input[type="checkbox"],input[type="radio"],[role="switch"]')) {
      n.setAttribute('data-sx-cookie', '0');
    }
  } catch (_) {}
}

// Sitios donde el aviso de consentimiento es un MURO: hasta que se responde, la
// página no funciona (YouTube no arranca el reproductor; Google no da
// resultados). Ocultarlo no equivale a quitar un banner, deja la web muerta —
// verificado en vivo con YouTube en un perfil sin consentimiento previo.
function esMuroDeConsentimiento() {
  return hostMatches('youtube.com') || hostMatches('youtube-nocookie.com') ||
         IS_GOOGLE_SEARCH || /^consent\./.test(HOST);
}

function skipCookies() {
  if (!isActive() || !IS_TOP_FRAME) return;
  if (esMuroDeConsentimiento()) return;

  const gestoReciente = recentGesture(1500) || Date.now() < cookieSettingsUntil;

  // 1) Contenedores conocidos e iframes de CMP
  const seen = new Set();
  try {
    for (const n of document.querySelectorAll(COOKIE_QUERY + ',' + CMP_IFRAME_QUERY + ',[data-sx-m="c"]')) {
      if (n.hasAttribute('data-sx-cookie') || !isVisible(n)) continue;
      if (gestoReciente) { skipUserInvoked(n); continue; }
      seen.add(n);
    }
  } catch (_) {}

  // 2) Genéricos: flotantes con pinta de banner de consentimiento
  try {
    for (const el of document.querySelectorAll(COOKIE_HINT_QUERY)) {
      if (el.hasAttribute('data-sx-cookie') || seen.has(el) || !isVisible(el)) continue;
      const s = getComputedStyle(el);
      if (s.position !== 'fixed' && s.position !== 'sticky' && s.position !== 'absolute') continue;
      // Texto VISIBLE: muchos CMP llevan dentro la lista oculta de cientos de
      // "partners" (Le Monde: 31.000 caracteres, 1.500 a la vista) y con
      // textContent parecían una página entera.
      const t = textoVisible(el);
      if (!COOKIE_TEXT.test(t) || t.length > 4000) continue;
      // Un banner de cookies no pide contraseña ni correo: eso es un formulario.
      try { if (el.querySelector('input[type="password"],input[type="email"],textarea')) continue; }
      catch (_) {}
      if (gestoReciente) { skipUserInvoked(el); continue; }
      seen.add(el);
    }
  } catch (_) {}

  // 2b) Flotantes de primer nivel con nombre ofuscado (#mrf-popup.c1jz0suq en
  //     20minutos: ni "cookie" en id/clase ni role=dialog). Se juzgan por el
  //     texto visible con la misma vara que los diálogos: cookies Y verbos de
  //     consentimiento. Solo hijos directos de <body> (o un nivel más), fijos
  //     y de tamaño de banner: un aviso pequeño de un widget no entra.
  try {
    const candidatos = [];
    for (const a of document.body ? document.body.children : []) {
      candidatos.push(a);
      for (const b of a.children) candidatos.push(b);
    }
    for (const el of candidatos) {
      if (/^(SCRIPT|STYLE|LINK|META|NOSCRIPT|TEMPLATE)$/.test(el.tagName)) continue;
      if (el.hasAttribute('data-sx-cookie') || el.getAttribute('data-sx') === '1' || seen.has(el)) continue;
      const s = getComputedStyle(el);
      if (s.position !== 'fixed' && s.position !== 'sticky') continue;
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 260 || r.height < 60) continue;
      const t = textoVisible(el);
      if (t.length > 4000 || !(DIALOG_COOKIE_RE.test(t) || TCF_RE.test(t)) || !DIALOG_ACTION_RE.test(t)) continue;
      try { if (el.querySelector('input[type="password"],input[type="email"],textarea')) continue; }
      catch (_) {}
      // Un pie fijo con un enlace "Configurar cookies" no es un banner: hace
      // falta un botón de verdad para aceptar o rechazar.
      let conBoton = false;
      try {
        for (const b of el.querySelectorAll('button,[role="button"],a,input[type="button"],input[type="submit"]')) {
          const bt = normalizeText(b.innerText || b.value || '');
          if (bt.length <= 40 && BOTON_CONSENTIR_RE.test(bt)) { conBoton = true; break; }
        }
      } catch (_) {}
      if (!conBoton) continue;
      if (gestoReciente) { skipUserInvoked(el); continue; }
      seen.add(el);
    }
  } catch (_) {}

  // 3) Diálogos: solo con evidencia fuerte de cookies, y NUNCA los que el
  //    usuario acaba de abrir — un diálogo tras un gesto es asunto suyo.
  try {
    for (const d of document.querySelectorAll('[role="dialog"],[role="alertdialog"],dialog')) {
      if (d.hasAttribute('data-sx-cookie') || seen.has(d) || !isVisible(d)) continue;
      if (gestoReciente) { d.setAttribute('data-sx-cookie', '0'); continue; }
      const t = textoVisible(d);
      if (t.length > 6000) continue;
      if (!(DIALOG_COOKIE_RE.test(t) || TCF_RE.test(t)) || !DIALOG_ACTION_RE.test(t)) continue;
      // Un formulario (login, registro, contacto) que enlaza "privacidad y
      // cookies" y tiene un "Aceptar" no es un banner: es del usuario.
      if (esFormularioDeUsuario(d)) { d.setAttribute('data-sx-cookie', '0'); continue; }
      seen.add(d);
    }
  } catch (_) {}

  for (const node of seen) {
    handleCookieContainer(node);   // solo oculta: puede procesar varios de golpe
  }
}

function reportCookie() {
  try {
    chrome.runtime.sendMessage({ type: 'COOKIE_BLOCKED' }, () => void chrome.runtime.lastError);
  } catch (_) {}
}

// ── Restos que dejan los banners y los muros ─────────────────────────────────
// Ocultar el banner no basta: muchos CMP ponen el velo oscuro como HERMANO del
// banner (OneTrust .onetrust-pc-dark-filter, Cookiebot ...BodyUnderlay,
// CookieYes .cky-overlay, Funding Choices .fc-dialog-overlay, consentmanager
// #cmpbox2, TrustArc .truste_overlay, Bootstrap .modal-backdrop) y además
// bloquean la página por su cuenta: overflow-y:hidden en html/body, body fijo
// con top negativo, pointer-events:none, inert en la app o un blur encima.
// Resultado: no hay banner pero no se puede hacer nada. Se limpia durante unos
// segundos después de cada banner/muro quitado, porque el CMP suele volver a
// poner su clase en <body> un instante después.

const VELOS_CONOCIDOS = [
  '.onetrust-pc-dark-filter', '#CybotCookiebotDialogBodyUnderlay', '.cky-overlay',
  '.cmplz-soft-cookiewall', '#cmpbox2', '.truste_overlay', '.truste_box_overlay',
  '.fc-dialog-overlay', '.didomi-popup-backdrop', '[id^="sp_message_container_"]',
  '.sp_veil', '.cookie-overlay', '.cookies-overlay', '.cookie-backdrop',
  '.consent-overlay', '.cmp-overlay', '.cmp-backdrop', '.gdpr-overlay',
  '.cc-overlay', '.qc-cmp2-backdrop', '.osano-cm-window__overlay',
].join(',');

const LIMPIEZA_MS = 10000;

function marcarLimpieza(nodo) {
  limpiezaHasta = Date.now() + LIMPIEZA_MS;
  try { if (nodo && nodo.parentElement) restosVecinos.add(nodo.parentElement); } catch (_) {}
}

function tieneContenidoVisible(el) {
  try {
    for (const x of el.querySelectorAll('*')) {
      if (x.closest('[data-sx="1"]')) continue;
      if (!isVisible(x)) continue;
      if (/^(IMG|VIDEO|IFRAME|CANVAS|SVG|INPUT|BUTTON|SELECT|TEXTAREA|A)$/i.test(x.tagName)) return true;
      // Texto propio (no heredado de hijos) visible.
      for (const t of x.childNodes) {
        if (t.nodeType === 3 && t.textContent.trim().length > 1) return true;
      }
    }
  } catch (_) { return true; }   // ante la duda, es un modal de verdad
  return false;
}

// ¿Queda en pantalla un modal que alguien quiere ver? Entonces su velo y su
// bloqueo de scroll son legítimos y no se tocan.
function hayModalVisible() {
  let nodos;
  try {
    nodos = document.querySelectorAll(
      'dialog[open],[aria-modal="true"],[role="dialog"],[role="alertdialog"]');
  } catch (_) { return false; }
  for (const d of nodos) {
    if (d.getAttribute('data-sx') === '1' || d.getAttribute('data-sx-cookie') === '1') continue;
    if (!isVisible(d)) continue;
    let r;
    try { r = d.getBoundingClientRect(); } catch (_) { continue; }
    if (r.width < 40 || r.height < 40) continue;   // popovers vacíos y similares
    try { if (getComputedStyle(d).visibility === 'hidden') continue; } catch (_) {}
    // Un <dialog open> abierto con show() (no showModal) es un widget más de
    // la página, dentro del flujo: Fandom pone así su juego diario en la
    // columna. No tapa nada y no justifica un velo. Lo mismo un role=dialog
    // que no flota sobre la página.
    try {
      if (d.tagName === 'DIALOG') { if (!d.matches(':modal')) continue; }
      else if (!/^(fixed|absolute|sticky)$/.test(getComputedStyle(d).position) &&
               !d.closest('[style*="fixed"]')) {
        let flota = false;
        for (let p = d.parentElement, i = 0; p && i < 6; p = p.parentElement, i++) {
          if (getComputedStyle(p).position === 'fixed') { flota = true; break; }
        }
        if (!flota) continue;
      }
    } catch (_) {}
    // Un "diálogo" sin nada visible dentro es la cáscara de un CMP ya oculto
    // (Sourcepoint pone role=dialog + aria-modal en su contenedor), no un
    // modal que alguien esté mirando.
    if (!tieneContenidoVisible(d)) continue;
    return true;
  }
  return false;
}

// Un velo: fijo, a pantalla (casi) completa, sin contenido propio. O tiñe la
// página (fondo semitransparente, blur) o se come los clics.
function esVelo(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el === document.body || el === document.documentElement) return false;
  if (el.getAttribute('data-sx') === '1') return false;
  if (el.getAttribute('data-sx-cookie') === '0') return false;   // lo abrió el usuario
  if ((el.textContent || '').trim().length > 3) return false;
  try {
    for (const x of el.querySelectorAll('img,video,canvas,iframe,svg,input,button,a[href],object,embed')) {
      if (!x.closest('[data-sx="1"]') && isVisible(x)) return false;
    }
  } catch (_) { return false; }
  let s, r;
  try { s = getComputedStyle(el); r = el.getBoundingClientRect(); } catch (_) { return false; }
  if (s.position !== 'fixed' && s.position !== 'absolute') return false;
  if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
  const vw = window.innerWidth || 1, vh = window.innerHeight || 1;
  if (r.width < vw * 0.9 || r.height < vh * 0.85) return false;
  // Encima del contenido: un fondo decorativo fijo (degradado a z-index -1)
  // también es "fijo, a pantalla completa y sin texto", y es de la web.
  const z = parseInt(s.zIndex, 10);
  if (!(z > 0)) return false;
  if (s.pointerEvents !== 'none') return true;   // se come los clics
  // Sin comerse clics, solo cuenta si oscurece o emborrona de verdad. Una
  // textura "grain" (background-image con pointer-events:none) es diseño.
  const m = /rgba?\(([^)]+)\)/.exec(s.backgroundColor || '');
  const alfa = m ? (m[1].split(',')[3] !== undefined ? parseFloat(m[1].split(',')[3]) : 1) : 0;
  return alfa >= 0.15 || (!!s.backdropFilter && s.backdropFilter !== 'none');
}

function guardarYPoner(el, prop, valor) {
  let v = '', prio = '';
  try { v = el.style.getPropertyValue(prop); prio = el.style.getPropertyPriority(prop); } catch (_) {}
  cambiosPagina.push([el, prop, v, prio]);
  try { el.style.setProperty(prop, valor, 'important'); } catch (_) {}
}

// Devuelve el scroll y los clics a la página. Devuelve true si tocó algo.
// Clases que los CMP y los muros ponen en <html>/<body> para congelar la
// página (Sourcepoint .sp-message-open fija el body; Didomi, Quantcast,
// OneTrust, Bootstrap .modal-open…). Quitarlas es mejor que pelear con sus
// estilos: la página vuelve EXACTAMENTE a como la diseñó la web.
const CLASE_BLOQUEO_RE = new RegExp('^(?:' + [
  'sp-message-open', 'didomi-popup-open', 'qc-cmp2?-ui-showing', 'ot-overflow-hidden',
  'cmplz-[\\w-]*(?:open|show|lock|wall)[\\w-]*', 'cky-[\\w-]*(?:open|show|lock|modal)[\\w-]*',
  '[\\w-]*cookie[\\w-]*(?:open|opened|show|shown|visible|active|lock|locked|modal|overlay|wall|banner)[\\w-]*',
  '[\\w-]*consent[\\w-]*(?:open|show|shown|visible|active|lock|locked|modal|overlay|wall)[\\w-]*',
  'cmp-?(?:open|shown|visible|active|lock|locked)', 'gdpr-[\\w-]*(?:open|show|lock)[\\w-]*',
  'fc-[\\w-]*(?:open|lock|consent)[\\w-]*', 'modal-open', 'no-?scroll', 'noscroll',
  'scroll-?lock(?:ed)?', 'lock-?scroll', 'overflow-?hidden', 'is-?locked', 'has-?modal',
  '[\\w-]*adblock[\\w-]*(?:open|show|wall|detected)[\\w-]*',
].join('|') + ')$', 'i');

function quitarClasesDeBloqueo() {
  let tocado = false;
  for (const el of [document.documentElement, document.body]) {
    if (!el) continue;
    for (const c of [...el.classList]) {
      if (!CLASE_BLOQUEO_RE.test(c)) continue;
      el.classList.remove(c);
      cambiosPagina.push([el, 'clase', c]);
      tocado = true;
    }
  }
  return tocado;
}

// ¿Hay página debajo que leer? Un juego o una app a pantalla completa tiene
// el body a 100vh con overflow:hidden POR DISEÑO: eso no se toca.
function hayPaginaDebajo() {
  const vh = window.innerHeight || 1;
  let alto = 0;
  try {
    alto = Math.max(document.documentElement.scrollHeight, document.body.scrollHeight,
                    document.body.getBoundingClientRect().height);
  } catch (_) {}
  return alto > vh * 1.3;
}

function desbloquearPagina() {
  let tocado = quitarClasesDeBloqueo();
  const raices = [document.documentElement, document.body].filter(Boolean);
  const debajo = hayPaginaDebajo();
  for (const el of raices) {
    let s;
    try { s = getComputedStyle(el); } catch (_) { continue; }
    if (debajo && (s.overflowY === 'hidden' || s.overflowY === 'clip')) {
      guardarYPoner(el, 'overflow-y', el === document.body ? 'visible' : 'auto');
      tocado = true;
    }
    if (s.pointerEvents === 'none') { guardarYPoner(el, 'pointer-events', 'auto'); tocado = true; }
    // El truco del body fijo: position:fixed + top:-<scroll> para "congelar"
    // la página. Se suelta y se devuelve al punto donde estaba.
    if (debajo && el === document.body && s.position === 'fixed') {
      const top = parseFloat(s.top) || 0;
      guardarYPoner(el, 'position', 'static');
      guardarYPoner(el, 'top', 'auto');
      try { if (top < 0) window.scrollTo(0, -top); } catch (_) {}
      tocado = true;
    }
  }
  // inert y blur sobre la app: los hijos directos de <body> y los contenedores
  // de aplicación habituales.
  let cajas = [];
  try {
    cajas = [...(document.body ? document.body.children : []),
             ...document.querySelectorAll('main,#app,#root,#__next,#__nuxt,#page,#wrapper,.site,.page')];
  } catch (_) {}
  for (const el of cajas) {
    if (el.getAttribute && el.getAttribute('data-sx') === '1') continue;
    try {
      if (el.hasAttribute('inert')) {
        cambiosPagina.push([el, 'inert']);
        el.removeAttribute('inert');
        tocado = true;
      }
      const s = getComputedStyle(el);
      if (/blur\(/.test(s.filter || '')) { guardarYPoner(el, 'filter', 'none'); tocado = true; }
      if (s.pointerEvents === 'none' && el.children.length > 0 &&
          (el.textContent || '').trim().length > 200) {
        guardarYPoner(el, 'pointer-events', 'auto');
        tocado = true;
      }
    } catch (_) {}
  }
  return tocado;
}

function ocultarVelo(el) {
  el.setAttribute('data-sx-cookie', '1');   // se restaura junto al banner si el usuario lo pide
  hide(el);
}

// Busca velos: los conocidos, los hermanos de lo que se ocultó, los hijos de
// <body> y lo que haya bajo el centro de la pantalla.
function quitarVelos(soloConocidosYCentro) {
  let n = 0;
  try {
    for (const el of document.querySelectorAll(VELOS_CONOCIDOS)) {
      if (el.hasAttribute('data-sx-cookie') || !isVisible(el)) continue;
      // Un contenedor conocido con un CMP vivo dentro (iframe visible) no es
      // un resto: lo decide skipCookies.
      if ((el.textContent || '').trim().length > 3) continue;
      const ifr = el.querySelector && el.querySelector('iframe');
      if (ifr && ifr.getAttribute('data-sx') !== '1' && isVisible(ifr)) continue;
      ocultarVelo(el); n++;
    }
  } catch (_) {}

  // Cualquier capa vacía con nombre de cookies/consentimiento: el
  // #iam-cookie-control-modal-backdrop de sede.madrid.es, el #cmpbox2…
  try {
    for (const el of document.querySelectorAll(COOKIE_HINT_QUERY)) {
      if (el.hasAttribute('data-sx-cookie')) continue;
      if (esVelo(el)) { ocultarVelo(el); n++; }
    }
  } catch (_) {}

  const candidatos = new Set();
  try {
    const vw = window.innerWidth || 1, vh = window.innerHeight || 1;
    for (const el of document.elementsFromPoint(Math.round(vw / 2), Math.round(vh / 2))) {
      if (el === document.body || el === document.documentElement) break;
      candidatos.add(el);
    }
  } catch (_) {}
  if (!soloConocidosYCentro) {
    try { for (const el of document.body.children) candidatos.add(el); } catch (_) {}
    for (const p of restosVecinos) {
      try { for (const el of p.children) candidatos.add(el); } catch (_) {}
    }
  }
  for (const el of candidatos) {
    if (el.hasAttribute && el.hasAttribute('data-sx-cookie')) continue;
    if (esVelo(el)) { ocultarVelo(el); n++; }
  }
  return n;
}

function limpiarBarreras() {
  if (!isActive() || !IS_TOP_FRAME || !document.body) return;
  if (esMuroDeConsentimiento()) return;
  // Lo que el usuario acaba de abrir es suyo, y tampoco mientras mira los
  // ajustes de cookies que pidió.
  if (recentGesture(1500) || Date.now() < cookieSettingsUntil) return;

  const enVentana = Date.now() < limpiezaHasta;
  // Fuera de la ventana solo se miran bloqueos SIN DUEÑO, y solo un rato
  // después de cargar: página bloqueada, nada a la vista que lo justifique.
  const huerfanas = !enVentana && huerfanasDesde && Date.now() >= huerfanasDesde &&
                    !recentGesture(4000);
  if (!enVentana && !huerfanas) return;
  if (hayModalVisible()) return;

  let n = 0;
  if (enVentana) {
    n += quitarVelos(false);
    if (desbloquearPagina()) n++;
  } else {
    // Huérfanas: con el listón más alto. El scroll solo se devuelve si hay
    // página de verdad debajo (una app a pantalla completa con su propio
    // scroll interno tiene el body a 100vh y no entra aquí).
    const velos = quitarVelos(true);
    n += velos;
    let bloqueado = false;
    try {
      for (const el of [document.documentElement, document.body]) {
        const s = getComputedStyle(el);
        if (s.overflowY === 'hidden' || s.overflowY === 'clip' || s.pointerEvents === 'none' ||
            (el === document.body && s.position === 'fixed')) bloqueado = true;
      }
    } catch (_) {}
    if (bloqueado && (hayPaginaDebajo() || velos > 0) && desbloquearPagina()) n++;
    huerfanasDesde = 0;   // una sola revisión por carga: no pelear con la web
  }
  if (n > 0) report(n);
}

function deshacerBarreras() {
  while (cambiosPagina.length) {
    const c = cambiosPagina.pop();
    try {
      if (c[1] === 'inert') { c[0].setAttribute('inert', ''); continue; }
      if (c[1] === 'clase') { c[0].classList.add(c[2]); continue; }
      const [el, prop, v, prio] = c;
      el.style.removeProperty(prop);
      if (v) el.style.setProperty(prop, v, prio);
    } catch (_) {}
  }
  restosVecinos.clear();
}

// ── Modo "sin anuncios" de la propia web ─────────────────────────────────────
// Muchas webs maquetan alrededor del anuncio: marco estrecho, fondo gris a los
// lados y 90–250 px reservados arriba para el "skin" o "takeover". Quitado el
// anuncio, queda el hueco gris. Pero esas mismas webs suelen traer en su CSS
// la maqueta para usuarios sin publicidad, colgada de un atributo o clase en
// <html>/<body>: `html:not([data-ad-free]) .Shell {width:1136px}` (Wuolah),
// `body.no-ads`, `html.adfree`… Se lee el CSS de la página y se activa ese
// modo. Es SU diseño sin anuncios, no un parche nuestro.
const SIN_ANUNCIOS_RE =
  /(?:^|[-_])(?:ads?[-_]?(?:free|less|off|disabled|none|hidden|blocked)|no[-_]?ads?|noads|without[-_]?ads?|hide[-_]?ads?|sin[-_]?publi(?:cidad)?)(?:$|[-_])/i;
const RAIZ_TOKEN_RE =
  /(?:^|[\s,>~+(])(html|body|:root)((?:\[[^\]]+\]|\.[\w-]+|#[\w-]+|:not\([^)]*\))*)/gi;
const TOKEN_RE = /\[\s*([\w-]+)\s*(?:[~|^$*]?=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]*)))?\s*\]|\.([\w-]+)/g;

function tokenSinAnuncios(raiz, cola, encontrados) {
  TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TOKEN_RE.exec(cola))) {
    if (m[5]) {
      if (SIN_ANUNCIOS_RE.test(m[5])) encontrados.push([raiz, 'class', m[5]]);
    } else {
      const nombre = m[1];
      const valor = m[2] != null ? m[2] : m[3] != null ? m[3] : m[4] != null ? m[4] : '';
      // [data-ads="false"] sería justo lo contrario; ni se intenta adivinar.
      if (/^(false|0|no|off)$/i.test(valor)) continue;
      if (SIN_ANUNCIOS_RE.test(nombre) || (/(?:^|[-_])ads?(?:$|[-_])/i.test(nombre) &&
          /^(off|none|disabled|hidden|free|false)$/i.test(valor))) {
        encontrados.push([raiz, 'attr', nombre, valor]);
      }
    }
  }
}

// Lo contrario: la web marca <html class="has-ads has-ad-rails"> y su CSS
// reserva las franjas. Quitando la marca, la maqueta es la de sin anuncios.
const CON_ANUNCIOS_RE =
  /^(?:has-?ads?|has-?ad-[\w-]+|ads?-?(?:enabled|active|on|loaded|visible|shown|rails?|layout)|with-?ads?|show-?ads?)$/i;

function tokenConAnuncios(raiz, cola, encontrados) {
  const positiva = cola.replace(/:not\([^)]*\)/g, '');
  const re = /\.([\w-]+)/g;
  let m;
  while ((m = re.exec(positiva))) {
    if (CON_ANUNCIOS_RE.test(m[1])) encontrados.push([raiz, 'quitar', m[1]]);
  }
}

function buscarModoSinAnuncios(reglas, encontrados) {
  for (const r of reglas) {
    if (++reglasMiradas > 40000) return;   // tope de coste por página
    if (r.cssRules && !r.selectorText) { buscarModoSinAnuncios(r.cssRules, encontrados); continue; }
    const sel = r.selectorText;
    if (!sel || !/ad|publi/i.test(sel)) continue;
    RAIZ_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = RAIZ_TOKEN_RE.exec(sel))) {
      if (!m[2]) continue;
      tokenSinAnuncios(m[1].toLowerCase(), m[2], encontrados);
      tokenConAnuncios(m[1].toLowerCase(), m[2], encontrados);
    }
  }
}

const modosDetectados = [];

function activarModoSinAnuncios() {
  if (!isActive() || !IS_TOP_FRAME || !domReady) return;
  // Hojas nuevas (las SPA cargan CSS por ruta): solo se leen una vez cada una.
  if (reglasMiradas <= 40000) {
    let hojas = [];
    try { hojas = document.styleSheets; } catch (_) {}
    for (const h of hojas) {
      if (hojasVistas.has(h)) continue;
      let reglas;
      try { reglas = h.cssRules; } catch (_) { hojasVistas.add(h); continue; }   // hoja de otro origen
      if (!reglas) continue;   // aún cargando: se mira en la siguiente pasada
      hojasVistas.add(h);
      const encontrados = [];
      try { buscarModoSinAnuncios(reglas, encontrados); } catch (_) {}
      for (const e of encontrados) {
        if (!modosDetectados.some(d => d[0] === e[0] && d[1] === e[1] && d[2] === e[2])) {
          modosDetectados.push(e);
        }
      }
    }
  }
  // Se re-aplica en cada pasada: React/Next reescriben <html> al hidratar.
  let n = 0;
  for (const [raiz, tipo, nombre, valor] of modosDetectados) {
    const el = raiz === 'body' ? document.body : document.documentElement;
    if (!el) continue;
    try {
      if (tipo === 'quitar') {
        if (!el.classList.contains(nombre)) continue;
        el.classList.remove(nombre);
      } else if (tipo === 'class') {
        if (el.classList.contains(nombre)) continue;
        el.classList.add(nombre);
      } else {
        if (el.hasAttribute(nombre)) continue;
        el.setAttribute(nombre, valor || '');
      }
      if (!modoSinAnuncios.some(x => x[0] === el && x[1] === tipo && x[2] === nombre)) {
        modoSinAnuncios.push([el, tipo, nombre]);
        n++;
      }
    } catch (_) {}
  }
  if (n > 0) report(n);
}

function desactivarModoSinAnuncios() {
  for (const [el, tipo, nombre] of modoSinAnuncios) {
    try {
      if (tipo === 'quitar') el.classList.add(nombre);
      else if (tipo === 'class') el.classList.remove(nombre);
      else el.removeAttribute(nombre);
    }
    catch (_) {}
  }
  modoSinAnuncios.length = 0;
}

// ── Contenedores de anuncio que se quedan vacíos ─────────────────────────────
// Oculto el anuncio, su caja (con min-height, fondo y la etiqueta
// "Publicidad") sigue reservando el hueco. Se pliega si su nombre dice que es
// de publicidad y ya no le queda nada visible dentro.
const CAJA_ANUNCIO_RE =
  /(?:^|[-_\s])(?:ad|ads|adv|advert\w*|adslot|adunit|adbox|adwrap\w*|banner\w*|billboard|leaderboard|skyscraper|sky|skin|takeover|megabanner|robapaginas|publi\w*|anuncio\w*|sponsor\w*|dfp|gpt|commercial)(?:$|[-_\s\d])/i;
// Nombres de CSS modules / camelCase: "DesktopAdhesionAdSlot_shell__2Z9Nh",
// "TopAdContainer". "Ad" con mayúscula entre palabras (no "Add", "Admin").
const CAJA_ANUNCIO_CAMEL_RE = /(?:^|[a-z_\s-])(?:Ad|Ads|Adhesion|Advert\w*)(?=[A-Z_\s-]|$)/;
function nombreDeAnuncio(nombre) {
  return CAJA_ANUNCIO_RE.test(nombre) || CAJA_ANUNCIO_CAMEL_RE.test(nombre) || /(?:^|[-_\s])adhesion/i.test(nombre);
}
// El botón "×" de la propia caja del anuncio no es contenido que salvar.
function esBotonCerrar(h) {
  const b = (h.tagName === 'BUTTON' || h.getAttribute('role') === 'button') ? h
    : (h.children.length === 1 && (h.children[0].tagName === 'BUTTON' || h.children[0].getAttribute('role') === 'button')) ? h.children[0] : null;
  if (!b) return false;
  let t = '';
  try { t = (b.innerText || '').trim(); } catch (_) {}
  const etiqueta = (b.getAttribute('aria-label') || b.getAttribute('title') || '').toLowerCase();
  return t.length <= 1 || /^(close|cerrar|×|x|✕)$/i.test(t) || /close|cerrar|dismiss|fermer|schlie/.test(etiqueta);
}
const ETIQUETA_ANUNCIO_RE = /^(publicidad|anuncio|advertisement|advertising|ad|ads|sponsored|patrocinado|werbung|publicité)$/i;

function sinNadaVisible(el) {
  for (const h of el.children) {
    if (h.getAttribute('data-sx') === '1') continue;
    if (h.tagName === 'SCRIPT' || h.tagName === 'STYLE' || h.tagName === 'NOSCRIPT') continue;
    if (!isVisible(h)) continue;
    if (esBotonCerrar(h)) continue;
    // Texto visible: un <script> en línea dentro del hueco no es contenido.
    let t = '';
    try { t = typeof h.innerText === 'string' ? h.innerText : (h.textContent || ''); } catch (_) {}
    t = t.trim();
    if (t && !ETIQUETA_ANUNCIO_RE.test(t)) return false;
    if (h.querySelector && h.querySelector('img,video,iframe,canvas,picture,svg,input,a[href]')) {
      // ¿Algo visible ahí dentro que no hayamos ocultado ya?
      for (const x of h.querySelectorAll('img,video,iframe,canvas,picture,svg,input,a[href]')) {
        if (isVisible(x) && !x.closest('[data-sx="1"]')) return false;
      }
    }
  }
  return true;
}

// SafeFrames y huecos de subasta (Prebid/GPT): un <iframe> about:blank del
// tamaño exacto de un formato publicitario IAB que, pasada la carga, sigue
// vacío porque la red cortó el anuncio. Por el tamaño y el vacío, sin nombres.
const TAMANOS_IAB = new Set(['728x90', '970x90', '970x250', '300x250', '336x280', '300x600',
  '160x600', '120x600', '320x50', '320x100', '468x60', '250x250', '300x50', '980x120']);
function iframesDeAnuncioVacios() {
  let n = 0;
  let nodos;
  try { nodos = document.querySelectorAll('iframe:not([data-sx])'); } catch (_) { return 0; }
  for (const f of nodos) {
    const src = f.getAttribute('src') || '';
    if (src && !/^about:blank/i.test(src) && !/^javascript:/i.test(src)) continue;
    let ancho = 0, alto = 0;
    try { const r = f.getBoundingClientRect(); ancho = Math.round(r.width); alto = Math.round(r.height); } catch (_) { continue; }
    if (!TAMANOS_IAB.has(ancho + 'x' + alto)) continue;
    let vacio = false;
    try {
      const d = f.contentDocument;
      if (!d || !d.body) continue;
      // Ni texto ni nada visible: solo los <script> que iban a pedir el anuncio.
      vacio = !(d.body.innerText || '').trim() &&
        ![...d.body.querySelectorAll('img,video,canvas,iframe,svg,a[href],input,button')]
          .some(x => x.getBoundingClientRect().width > 2);
    } catch (_) { continue; }   // de otro origen: no se puede mirar, no se toca
    if (!vacio) continue;
    hide(f);
    paso(() => plegarCajas(f));
    n++;
  }
  return n;
}

// Cajas con nombre INEQUÍVOCO de anuncio ("v-adv", "ad-slot", "publicidad",
// "AdContainer") que, pasada la carga, no enseñan nada: el anuncio no llegó y
// solo queda el hueco con su altura reservada (ABC). Lista más estricta que
// CAJA_ANUNCIO_RE: sin "banner", "sky", "skin", "sponsor"… que también usan
// los bloques de la web.
const CAJA_ANUNCIO_ESTRICTA_RE =
  /(?:^|[-_\s])(?:ad|ads|adv|advert|adverts|advertisement|advertising|adslot|ad-slot|adunit|ad-unit|adbox|ad-box|adwrap|ad-wrap|ad-container|ad-wrapper|publicidad|anuncio|anuncios|dfp|gpt-ad)(?:$|[-_\s\d])/i;
function cajasDeAnuncioVacias() {
  let n = 0;
  let nodos;
  try {
    nodos = document.querySelectorAll('div[class*="ad" i]:not([data-sx]),div[id*="ad" i]:not([data-sx]),' +
      'aside[class*="ad" i]:not([data-sx]),div[class*="publi" i]:not([data-sx]),div[class*="anuncio" i]:not([data-sx])');
  } catch (_) { return 0; }
  for (const el of nodos) {
    const nombre = (el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '');
    if (!CAJA_ANUNCIO_ESTRICTA_RE.test(nombre) && !CAJA_ANUNCIO_CAMEL_RE.test(nombre)) continue;
    if (el.closest('[data-sx="1"]')) continue;
    let r;
    try { r = el.getBoundingClientRect(); } catch (_) { continue; }
    if (r.height < 50 || r.width < 50 || r.height > 1200) continue;
    if (textoVisible(el).length > 15) continue;          // como mucho la etiqueta "Publicidad"
    if (el.querySelector('input,textarea,select,button,video')) continue;
    if (!sinNadaVisible(el) || vacioFueraDePantalla(el)) continue;
    ocultarPorVacio(el);
    paso(() => plegarCajas(el));
    n++;
  }
  return n;
}

function plegarCajasVacias() {
  let n = 0;
  let cifrado = false;
  try { cifrado = document.documentElement.getAttribute('data-sx-cifrado') === '1'; } catch (_) {}
  let nodos;
  try { nodos = document.querySelectorAll('span,div,p,small,em,strong,label,b,i'); } catch (_) { return 0; }
  for (const e of nodos) {
    if (e.children.length || e.hasAttribute('data-sx')) continue;
    const t = (e.textContent || '').trim();
    if (!t || t.length > 15 || !ETIQUETA_ANUNCIO_RE.test(t)) continue;
    e.setAttribute('data-sx', '0');   // mirada una vez: no se repite en cada pasada
    let p = e.parentElement;
    for (let i = 0; p && i < 4; i++, p = p.parentElement) {
      if (p === document.body || p === document.documentElement || STRUCTURAL.has(p.tagName)) break;
      if (p.getAttribute('data-sx') === '1') break;
      const nombre = (p.id || '') + ' ' + (typeof p.className === 'string' ? p.className : '');
      // En una web con el DOM cifrado los nombres no se pueden leer: basta la
      // etiqueta "Advertisement" y una caja sin nada más dentro.
      if (!nombreDeAnuncio(nombre) && !cifrado) continue;
      // Texto VISIBLE: el <script> en línea que pide el anuncio no cuenta.
      if (textoVisible(p).length > 40) break;
      let alto = 0;
      try { alto = p.getBoundingClientRect().height; } catch (_) {}
      if (alto < 30) continue;             // el envoltorio de la etiqueta: se sigue subiendo
      if (!sinNadaVisible(p)) break;
      ocultarPorVacio(p);
      paso(() => plegarCajas(p));          // y el envoltorio que reservaba el hueco
      n++;
      break;
    }
  }
  return n;
}

// Lo que se ocultó por VACÍO (cajas plegadas, huecos con etiqueta, cajas con
// nombre de anuncio) se vigila: si después la web mete contenido de verdad
// —React hidratando los "relacionados" de HuffPost dentro del hueco que solo
// tenía el anuncio—, se devuelve y no se vuelve a tocar. Un anuncio que llega
// tarde (iframe, imagen) no tiene texto ni enlaces propios: sigue oculto.
const ocultosPorVacio = new Set();
function ocultarPorVacio(el) {
  hide(el);
  ocultosPorVacio.add(el);
}
function ganoContenido(el) {
  let texto = 0, propios = 0;
  try {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: n => {
        const pe = n.parentElement;
        if (!pe || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(pe.tagName)) return 2;
        const o = pe.closest('[data-sx="1"]');
        return o && o !== el ? 2 : 1;
      } });
    while (w.nextNode()) { texto += w.currentNode.nodeValue.trim().length; if (texto > 80) return true; }
    for (const a of el.querySelectorAll('a[href]')) {
      const o = a.closest('[data-sx="1"]');
      if (o && o !== el) continue;
      let h = '';
      try { h = new URL(a.href, location.href).hostname; } catch (_) {}
      if (h && baseDomain(h) === baseDomain(HOST) && ++propios >= 2) return true;
    }
  } catch (_) {}
  return false;
}
function revisarOcultosPorVacio() {
  for (const el of ocultosPorVacio) {
    if (!el.isConnected || el.getAttribute('data-sx') !== '1') { ocultosPorVacio.delete(el); continue; }
    if (ganoContenido(el)) {
      unhide(el);
      el.setAttribute('data-sx', '0');   // contenido de la web: ya no se toca
      ocultosPorVacio.delete(el);
    }
  }
}

function soloRestosDeAnuncio(p) {
  for (const c of p.children) {
    if (/^(SCRIPT|STYLE|NOSCRIPT|LINK|TEMPLATE)$/.test(c.tagName)) continue;
    if (c.getAttribute('data-sx') === '1') continue;
    let sub = 0;
    try { sub = c.getElementsByTagName('*').length; } catch (_) { return false; }
    if (sub > 2) return false;
  }
  return true;
}

function plegarCajas(oculto) {
  let cifrado = false;
  try { cifrado = document.documentElement.getAttribute('data-sx-cifrado') === '1'; } catch (_) {}
  let p = oculto.parentElement;
  for (let i = 0; p && i < 6; i++, p = p.parentElement) {
    if (p === document.body || p === document.documentElement || STRUCTURAL.has(p.tagName)) return;
    if (p.hasAttribute('data-sx')) return;
    const nombre = (p.id || '') + ' ' + (typeof p.className === 'string' ? p.className : '');
    // Envoltorio neutro ("nas-slot", "cornerstone_slot" de IMDb): si dentro
    // ya solo queda el anuncio oculto más etiquetas, scripts o fondos vacíos,
    // existía para reservarle el hueco y se pliega con él. Con tamaño de
    // anuncio: una sección grande que aún no ha cargado no se toca.
    // Y solo si sus hijos son lo ya oculto, scripts, o piezas sueltas sin
    // estructura (un fondo vacío, la etiqueta): una sección que aún no ha
    // pintado su contenido perezoso también "no enseña nada", pero tiene un
    // subárbol entero dentro (The Verge, verificado en el barrido headless).
    if (!nombreDeAnuncio(nombre) && !cifrado) {
      let r = null;
      try { r = p.getBoundingClientRect(); } catch (_) {}
      if (!r || r.height > 700 || r.width > 1300 || !soloRestosDeAnuncio(p)) continue;
    }
    if (textoVisible(p).length > 40) return;
    if (!sinNadaVisible(p)) return;
    ocultarPorVacio(p);
  }
}

// ── Selectores personales (picker) ───────────────────────────────────────────
// Lo que el usuario señaló con "Ocultar elemento". Viven en storage por host y
// se aplican por hoja de estilo, así que retirar la hoja lo restaura todo.
const CUSTOM_CSS_ID = 'shieldx-custom-css';

// Lo último que pidió el usuario, para poder reponerlo si la página se
// reescribe entera y se lleva la hoja por delante.
let ultimoCustomHidden = null;

function reponerCustomCSS() {
  if (!ultimoCustomHidden) return;
  if (document.getElementById(CUSTOM_CSS_ID)) return;
  applyCustomCSS(ultimoCustomHidden);
}

function applyCustomCSS(customHidden) {
  const old = document.getElementById(CUSTOM_CSS_ID);
  if (old) old.remove();
  ultimoCustomHidden = customHidden || null;
  if (!globalEnabled || siteExcluded) return;
  const map = customHidden && typeof customHidden === 'object' ? customHidden : {};
  const sels = Array.isArray(map[HOST]) ? map[HOST].filter(s => typeof s === 'string') : [];
  if (!sels.length) return;
  const valid = sels.filter(s => {
    try { document.createDocumentFragment().querySelector(s); return true; }
    catch (_) { return false; }
  });
  if (!valid.length) return;
  const style = document.createElement('style');
  style.id = CUSTOM_CSS_ID;
  style.textContent = valid.join(',') + '{display:none!important}';
  (document.head || document.documentElement).appendChild(style);
}

// ── Picker: señalar y ocultar ────────────────────────────────────────────────
function cssEscapeSafe(s) {
  try { return CSS.escape(s); }
  catch (_) { return String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&'); }
}

// Un selector estable para el elemento: id único > tag+clases estables únicas >
// ruta con nth-of-type. Las clases con pinta autogenerada (hashes, css-in-js)
// se descartan: cambian en cada build y el selector moriría mañana.
function selectorFor(el) {
  if (el.id && document.querySelectorAll('#' + cssEscapeSafe(el.id)).length === 1) {
    return '#' + cssEscapeSafe(el.id);
  }
  const stable = [...el.classList]
    .filter(c => c.length < 30 && !/\d{3,}|^js-|^css-|^sc-|^_/.test(c))
    .slice(0, 3);
  if (stable.length) {
    const s = el.tagName.toLowerCase() + stable.map(c => '.' + cssEscapeSafe(c)).join('');
    try { if (document.querySelectorAll(s).length === 1) return s; } catch (_) {}
  }
  // Ruta anclada con :nth-child en CADA nivel hasta un id único o el body:
  // única por construcción. Una ruta laxa (nth-of-type solo a veces, 5 niveles)
  // llegó a empatar con 91 artículos de una portada — habría ocultado todos.
  const parts = [];
  let n = el;
  while (n && n !== document.documentElement && parts.length < 20) {
    if (n.id && document.querySelectorAll('#' + cssEscapeSafe(n.id)).length === 1) {
      parts.unshift('#' + cssEscapeSafe(n.id));
      return parts.join(' > ');
    }
    const par = n.parentElement;
    if (!par) break;
    const idx = [...par.children].indexOf(n) + 1;
    parts.unshift(n.tagName.toLowerCase() + ':nth-child(' + idx + ')');
    if (par === document.body) { parts.unshift('body'); break; }
    n = par;
  }
  return parts.join(' > ');
}

let picking = false;

function startPick() {
  if (picking || window !== window.top) return;
  picking = true;

  const box = document.createElement('div');
  box.style.cssText =
    'position:fixed;z-index:2147483647;pointer-events:none;' +
    'outline:2px solid #00FF88;background:rgba(0,255,136,.14);' +
    'transition:all .06s linear;left:0;top:0;width:0;height:0';
  const tip = document.createElement('div');
  tip.style.cssText =
    'position:fixed;z-index:2147483647;left:50%;top:12px;' +
    'transform:translateX(-50%);background:#080B0F;color:#00FF88;' +
    'border:1px solid rgba(0,255,136,.35);border-radius:4px;padding:5px 8px 5px 12px;' +
    'font:600 11px/1.4 Consolas,monospace;letter-spacing:.08em;' +
    'display:flex;align-items:center;gap:10px';

  const texto = document.createElement('span');
  texto.textContent = 'SHIELDX — CLIC: OCULTAR · ESC O CLIC DERECHO: SALIR';
  texto.style.pointerEvents = 'none';

  // Botón de salida de verdad. El ESC dependía de que la página tuviera el
  // foco del teclado, y al abrir el picker desde el popup el foco se queda en
  // la interfaz del navegador: el usuario pulsaba ESC y no pasaba nada.
  const salir = document.createElement('button');
  salir.textContent = 'SALIR';
  salir.style.cssText =
    'all:unset;cursor:pointer;padding:2px 8px;border:1px solid rgba(0,255,136,.5);' +
    'border-radius:3px;color:#00FF88;font:600 11px/1.4 Consolas,monospace';

  tip.append(texto, salir);
  document.documentElement.append(box, tip);

  // Y además se recupera el foco, que es la causa de raíz.
  try { window.focus(); } catch (_) {}
  try {
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    document.documentElement.setAttribute('tabindex', '-1');
    document.documentElement.focus({ preventScroll: true });
    document.documentElement.removeAttribute('tabindex');
  } catch (_) {}

  let target = null;

  function onMove(e) {
    const el = e.target;
    if (!el || el === box || el === tip || el === document.body ||
        el === document.documentElement) { target = null; return; }
    target = el;
    const r = el.getBoundingClientRect();
    box.style.left = r.left + 'px';
    box.style.top = r.top + 'px';
    box.style.width = r.width + 'px';
    box.style.height = r.height + 'px';
  }

  function stopPick() {
    if (!picking) return;
    picking = false;
    box.remove(); tip.remove();
    for (const [t, f] of pares) window.removeEventListener(t, f, true);
    document.removeEventListener('keydown', onKey, true);
  }

  function onClick(e) {
    e.preventDefault(); e.stopPropagation();
    // El botón SALIR del propio cartel no selecciona nada.
    if (e.target === salir || (e.composedPath && e.composedPath().includes(salir))) {
      stopPick();
      return;
    }
    const chosen = target;
    stopPick();
    if (!chosen) return;
    const sel = selectorFor(chosen);
    chrome.storage.local.get(['customHidden'], (data) => {
      const map = data.customHidden && typeof data.customHidden === 'object' ? data.customHidden : {};
      const list = Array.isArray(map[HOST]) ? map[HOST] : [];
      if (!list.includes(sel)) list.push(sel);
      map[HOST] = list;
      // storage.onChanged reconstruye la hoja de estilo y lo oculta.
      chrome.storage.local.set({ customHidden: map });
    });
  }

  // Escape, en mayúscula o minúscula, y también con la tecla Esc antigua.
  function onKey(e) {
    if (e.key === 'Escape' || e.key === 'Esc' || e.keyCode === 27) {
      e.preventDefault(); e.stopPropagation();
      stopPick();
    }
  }
  // El clic derecho también sale: es la salida que el usuario encuentra sola.
  function onContext(e) { e.preventDefault(); e.stopPropagation(); stopPick(); }
  function swallow(e) { e.preventDefault(); e.stopPropagation(); }

  const pares = [
    ['mousemove', onMove], ['click', onClick], ['keydown', onKey],
    ['keyup', onKey],
    ['mousedown', swallow], ['mouseup', swallow], ['contextmenu', onContext],
  ];
  for (const [t, f] of pares) window.addEventListener(t, f, true);
  // Doble red: si el foco acaba en el documento y no en la ventana, el
  // keydown llega por aquí. (Quitar el picker retira ambos.)
  document.addEventListener('keydown', onKey, true);
}


// ── Aviso de descarga retenida, dentro de la página ──────────────────────────
// El service worker retiene una descarga que el usuario no pidió y pide aquí la
// decisión. Todo vive en un shadow root cerrado (la página no puede leerlo ni
// pulsar sus botones) y solo cuentan los clics reales (isTrusted).
// Una descarga: una tarjeta. Varias: un mazo (tarjeta delantera + capas detrás)
// que se despliega en una lista compacta con "Cancelar todas".
const dlCola = [];             // { id, nombre, detalle } por orden de llegada
let dlHost = null, dlRaiz = null, dlExpandido = false;

const DL_CSS = `
  /* Liquid Glass (Apple, 2025): vidrio claro que refracta lo que hay detrás
     (backdrop-filter con un filtro SVG de desplazamiento #sx-lg + poco
     desenfoque), filos de luz especulares, cápsulas de vidrio como botones y un
     tinte rojo muy suave de aviso. Con "reducir transparencia" se vuelve opaco. */
  :host{all:initial}
  *{box-sizing:border-box}
  .zona{position:fixed;top:16px;right:16px;width:360px;max-width:calc(100vw - 24px);
    font:14px/1.4 -apple-system,BlinkMacSystemFont,"SF Pro Text","SF Pro Display","Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;
    -webkit-font-smoothing:antialiased;color:var(--tx);
    --tx:#1d1d1f;--tx2:rgba(29,29,31,.74);--sep:rgba(120,30,30,.16);
    --tinte:rgba(250,250,252,.62);--tinte2:rgba(255,255,255,.22);
    --brillo:rgba(255,255,255,.85);--brillo2:rgba(255,255,255,.28);
    --sombra:0 24px 60px rgba(90,10,10,.24),0 6px 18px rgba(0,0,0,.10);
    --tonal:rgba(255,255,255,.42);--tonalH:rgba(255,255,255,.62);--rojo:#d70015;--rojoT:#c41a12;
    --capsula:rgba(255,255,255,.66);--capsulaH:rgba(255,255,255,.8)}
  .zona.oscuro{
    --tx:#ffffff;--tx2:rgba(255,255,255,.76);--sep:rgba(255,140,130,.18);
    --tinte:rgba(24,24,28,.62);--tinte2:rgba(255,255,255,.07);
    --brillo:rgba(255,255,255,.38);--brillo2:rgba(255,255,255,.10);
    --sombra:0 26px 64px rgba(0,0,0,.55),0 6px 18px rgba(0,0,0,.35);
    --tonal:rgba(255,255,255,.12);--tonalH:rgba(255,255,255,.2);--rojo:#ff6961;--rojoT:#ffb4ab;
    --capsula:rgba(22,22,26,.5);--capsulaH:rgba(22,22,26,.62)}

  .mazo{position:relative}
  .capa,.tarjeta,.lista{position:relative;border-radius:28px;isolation:isolate;
    background:linear-gradient(160deg,var(--tinte2),transparent 55%),var(--tinte);
    -webkit-backdrop-filter:blur(26px) saturate(170%);
    backdrop-filter:blur(26px) saturate(170%);
    backdrop-filter:url(#sx-lg) blur(22px) saturate(170%) brightness(1.02);
    box-shadow:var(--sombra),
      inset 0 1px 0 var(--brillo),            /* filo de luz superior */
      inset 0 -1px 1px var(--brillo2),         /* reflejo inferior */
      inset 1px 0 0 var(--brillo2), inset -1px 0 0 var(--brillo2),
      inset 0 0 0 .5px rgba(255,255,255,.22)}
  /* brillo especular: una luz curva arriba a la izquierda, como el cristal */
  .capa::before,.tarjeta::before,.lista::before{content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;z-index:-1;
    background:radial-gradient(120% 70% at 12% -10%,rgba(255,255,255,.55),rgba(255,255,255,0) 55%),
               radial-gradient(80% 60% at 110% 120%,rgba(255,255,255,.14),rgba(255,255,255,0) 60%)}
  .oscuro .capa::before,.oscuro .tarjeta::before,.oscuro .lista::before{
    background:radial-gradient(120% 70% at 12% -10%,rgba(255,255,255,.16),rgba(255,255,255,0) 55%),
               radial-gradient(80% 60% at 110% 120%,rgba(255,255,255,.06),rgba(255,255,255,0) 60%)}
  @media (prefers-reduced-transparency:reduce){
    .capa,.tarjeta,.lista{backdrop-filter:none;-webkit-backdrop-filter:none;background:#fff3f2}
    .oscuro .capa,.oscuro .tarjeta,.oscuro .lista{background:#2c1516}}

  .capa{position:absolute;left:0;right:0;top:0;height:100%;pointer-events:none;transition:transform .45s cubic-bezier(.34,1.56,.64,1),opacity .3s}
  .capa.c1{transform:translateY(10px) scale(.95);opacity:.75}
  .capa.c2{transform:translateY(20px) scale(.9);opacity:.45}
  .tarjeta{padding:16px 16px 14px;animation:entra .55s cubic-bezier(.34,1.56,.64,1) both}
  .tarjeta.sale{animation:sale .22s ease-in both}
  @keyframes entra{from{opacity:0;transform:translateY(-14px) scale(.92)}to{opacity:1;transform:none}}
  @keyframes sale{to{opacity:0;transform:translateY(-8px) scale(.96)}}

  .cab{display:flex;gap:12px;align-items:flex-start}
  .ico{flex:none;width:42px;height:42px;border-radius:14px;display:grid;place-items:center;
    color:var(--rojo);background:var(--capsula);
    box-shadow:inset 0 0 0 1px rgba(255,255,255,.35),inset 0 1px 0 rgba(255,255,255,.6),0 4px 12px rgba(0,0,0,.08)}
  .ico svg{width:22px;height:22px}
  .txt{min-width:0;flex:1}
  .tit{margin:2px 0 0;font-weight:700;font-size:11px;letter-spacing:.09em;text-transform:uppercase;color:var(--rojoT)}
  .nom{margin-top:3px;font-weight:700;font-size:17px;line-height:1.22;letter-spacing:-.012em;overflow-wrap:anywhere;
    text-shadow:0 1px 0 rgba(255,255,255,.35)}
  .oscuro .nom,.oscuro .lcab b{text-shadow:0 1px 2px rgba(0,0,0,.45)}
    .oscuro .det,.oscuro .tit{text-shadow:0 1px 2px rgba(0,0,0,.35)}
  .det{margin-top:2px;color:var(--tx2);font-size:12.5px;white-space:pre-line;overflow-wrap:anywhere}

  .acc{display:flex;gap:8px;margin-top:14px}
  button{all:unset;box-sizing:border-box;cursor:pointer;text-align:center;font-weight:600;font-size:14px;letter-spacing:.005em;
    border-radius:999px;padding:10px 16px;min-height:40px;display:inline-flex;align-items:center;justify-content:center;
    transition:background .2s,transform .25s cubic-bezier(.34,1.56,.64,1),box-shadow .2s,filter .2s}
  button:focus-visible{outline:2px solid var(--rojo);outline-offset:3px}
  button:active{transform:scale(.95)}
  .acc button{flex:1}
  /* botón principal: lleno, como el filled button de M3 */
  .peligro{background:var(--capsula);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);color:var(--rojo);font-weight:700;box-shadow:inset 0 0 0 1px rgba(255,255,255,.35),inset 0 1px 0 rgba(255,255,255,.55)}
  .peligro:hover{background:var(--capsulaH)}
  /* secundario: píldora de vidrio, como el tonal button */
  .tonal{background:var(--capsula);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);color:var(--tx);box-shadow:inset 0 0 0 1px rgba(255,255,255,.35),inset 0 1px 0 rgba(255,255,255,.55)}
  .tonal:hover{background:var(--capsulaH)}

  .pie{display:flex;justify-content:space-between;align-items:center;margin-top:12px;padding-top:10px;border-top:1px solid var(--sep);color:var(--tx2);font-size:12.5px}
  .enlace{color:var(--rojoT);font-weight:600;min-height:0;padding:4px 10px;margin:-4px -10px;border-radius:999px;font-size:13px}
  .enlace:hover{background:rgba(255,255,255,.18)}

  .lista{padding:8px 8px 10px;animation:entra .45s cubic-bezier(.34,1.56,.64,1) both}
  .lcab{display:flex;align-items:center;justify-content:space-between;padding:8px 10px 8px 14px}
  .lcab b{font-weight:700;font-size:14.5px}
  .filas{max-height:min(46vh,320px);overflow:auto;scrollbar-width:thin}
  .fila{display:flex;align-items:center;gap:10px;padding:10px 10px 10px 14px;border-radius:20px;transition:background .2s}
  .fila:hover{background:rgba(255,255,255,.16)}
  .fila+.fila{margin-top:2px}
  .fila .txt{flex:1}.fila .nom{font-size:14.5px;font-weight:700;margin-top:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .fila .det{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .mini{flex:none;width:36px;height:36px;min-height:36px;border-radius:50%;padding:0;font-size:16px}
  .mini.si{background:var(--capsula);color:var(--tx);box-shadow:inset 0 0 0 1px rgba(255,255,255,.35)}.mini.si:hover{background:var(--tonalH)}
  .mini.no{background:var(--capsula);color:var(--rojo);box-shadow:inset 0 0 0 1px rgba(255,255,255,.35)}.mini.no:hover{background:var(--tonalH)}
  .lpie{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 14px 4px}
  .todas{display:flex;gap:14px;flex:none}
  .enlace.suave{color:var(--tx)}.enlace.suave:hover{background:rgba(255,255,255,.2)}
  /* ── Notificación estilo macOS + pila estilo Sonner ── */
  .zona{font-size:13px;line-height:1.35}
  .pila{position:relative;transition:height .4s cubic-bezier(.32,.72,0,1)}
  .notif{position:absolute;left:0;right:0;top:0;padding:11px 14px 12px;border-radius:22px;transform-origin:top center;
    transition:transform .45s cubic-bezier(.32,.72,0,1),opacity .3s}
  .pila:not(.abierta) .notif:not(:first-child)>*{opacity:0}
  .notif>*{transition:opacity .25s}
  .ncab{display:flex;align-items:center;gap:7px;margin-bottom:7px}
  .ncab .ico{width:20px;height:20px;border-radius:6px;box-shadow:inset 0 0 0 1px rgba(255,255,255,.3)}
  .ncab .ico svg{width:13px;height:13px}
  .napp{font-size:12px;font-weight:500;color:var(--tx2);letter-spacing:.01em}
  .nhora{margin-left:auto;font-size:12px;color:var(--tx2)}
  .ntit{font-size:13.5px;font-weight:600;line-height:1.3;color:var(--tx)}
  .nnom{font-size:13.5px;font-weight:400;line-height:1.3;color:var(--tx);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ndet{font-size:12px;color:var(--tx2);margin-top:1px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .oscuro .ntit,.oscuro .nnom{text-shadow:0 1px 1px rgba(0,0,0,.3)}
  .notif .acc{margin-top:10px;gap:8px}
  .notif .acc button{min-height:32px;padding:6px 12px;font-size:13px;font-weight:500}
  .notif .acc .peligro{font-weight:600}
  .barra{display:none;align-items:center;gap:6px;margin-top:10px;padding:5px 5px 5px 14px;border-radius:999px;animation:none}
  .barra.visible{display:flex}
  .bnum{flex:1;font-size:12px;color:var(--tx2);white-space:nowrap}
  .mini2{min-height:28px;padding:4px 12px;font-size:12.5px;font-weight:500}
  /* ── Tarjeta: mezcla (nombre grande, botones grandes, pesos ligeros) + volteo ── */
  .volteable{padding:15px 16px 13px;border-radius:26px}
  .volteable.varias{cursor:pointer}
  .caras{position:relative;perspective:1100px;transition:height .5s cubic-bezier(.32,.72,0,1)}
  .cara{position:absolute;top:0;left:0;right:0;backface-visibility:hidden;-webkit-backface-visibility:hidden;
    transform-origin:center center;transition:transform .6s cubic-bezier(.32,.72,0,1),opacity .35s ease}
  .cara.detras{transform:rotateY(180deg);opacity:0;pointer-events:none}
  .cara.entra-der{animation:entraDer .38s cubic-bezier(.32,.72,0,1) both}
  .cara.entra-izq{animation:entraIzq .38s cubic-bezier(.32,.72,0,1) both}
  .cara.sale-izq{animation:saleIzq .3s cubic-bezier(.4,0,1,1) both;pointer-events:none}
  .cara.sale-der{animation:saleDer .3s cubic-bezier(.4,0,1,1) both;pointer-events:none}
  @keyframes entraDer{from{opacity:0;transform:translateX(40px)}to{opacity:1;transform:none}}
  @keyframes entraIzq{from{opacity:0;transform:translateX(-40px)}to{opacity:1;transform:none}}
  @keyframes saleIzq{to{opacity:0;transform:translateX(-40px)}}
  @keyframes saleDer{to{opacity:0;transform:translateX(40px)}}
  .volteada .cara.delante{transform:rotateY(-180deg);opacity:0;pointer-events:none}
  .volteada .cara.detras{transform:rotateY(0);opacity:1;pointer-events:auto}
  .vcab{display:flex;gap:12px;align-items:flex-start}
  .vcab .ico{width:40px;height:40px;border-radius:12px}
  .vfila{display:flex;align-items:baseline;gap:10px;min-width:0}
  .vfila .vnom{flex:1;min-width:0;margin-top:1px;font-size:15.5px;font-weight:600;line-height:1.25;letter-spacing:-.01em;
    overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .vdetalles{flex:none;font-size:12.5px;font-weight:500;color:var(--tx2)}
  .varias:hover .vdetalles{color:var(--tx)}
  .vsub{margin-top:3px;font-size:12.5px;color:var(--tx2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .vrojo{color:var(--rojo);font-weight:600}
  .vchips{display:flex;flex-wrap:wrap;gap:5px;margin-top:8px}
  .vchip{font-size:11.5px;font-weight:600;padding:2px 9px;border-radius:999px;background:var(--capsula);color:var(--tx);
    box-shadow:inset 0 0 0 1px rgba(255,255,255,.3)}
  .vsup{display:flex;align-items:center;gap:8px;min-height:22px}
  .vtit{font-size:12.5px;font-weight:600;color:var(--rojoT)}
  .vnav{margin-left:auto;display:flex;align-items:center;gap:2px}
  .vcuenta{font-size:12px;color:var(--tx2);white-space:nowrap}
  .flecha{width:24px;height:24px;min-height:24px;padding:0;border-radius:50%;font-size:17px;line-height:1;color:var(--tx)}
  .flecha:hover{background:var(--capsula)}
  .flecha:disabled{opacity:.28;cursor:default;background:none}
  .vtipos{margin-top:1px;font-size:12px;font-weight:600;color:var(--tx);opacity:.85;letter-spacing:.01em}
  .vnom{margin-top:2px;font-size:16px;font-weight:600;line-height:1.25;letter-spacing:-.01em;color:var(--tx);overflow-wrap:anywhere}
  .vdet{margin-top:2px;font-size:12.5px;color:var(--tx2);overflow-wrap:anywhere}
  .oscuro .vnom{text-shadow:0 1px 1px rgba(0,0,0,.3)}
  .volteable .acc{margin-top:13px}
  .volteable .acc button{font-weight:500}
  .volteable .acc .peligro{font-weight:600}
  .vpista{margin-top:10px;text-align:center;font-size:11.5px;color:var(--tx2)}
  .detras .lcab{padding:0 2px 8px}
  .detras .lcab b{font-weight:600;font-size:14px}
  .detras .filas{margin:0 -6px}
  .vpie{display:flex;gap:8px;margin-top:10px}
  .vpie button{flex:1;min-height:36px;padding:7px 12px;font-size:13px;font-weight:500}
  .vpie .peligro{font-weight:600}
  @media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;

const DL_ICONO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M12 3 4.5 6v5.5c0 4.6 3.1 8.2 7.5 9.5 4.4-1.3 7.5-4.9 7.5-9.5V6L12 3Z"/>'
  + '<path d="M12 8.2v4.4"/><path d="M12 15.9v.1"/></svg>';

function dlEl(tag, cls, texto) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (texto !== undefined) e.textContent = texto;
  return e;
}

function dlBoton(txt, cls, onClick) {
  const b = dlEl('button', cls, txt);
  b.addEventListener('click', (e) => { if (e.isTrusted) onClick(); });   // un clic fabricado por la página no vale
  return b;
}

function dlOrdenadas() {
  const aqui = location.origin;
  return dlCola.slice().sort((a, b) =>
    ((a.origen === aqui ? 0 : 1) - (b.origen === aqui ? 0 : 1)) || (b.t - a.t));
}

function dlDecidir(id, permitir) {
  // Si la extensión se recargó, esta copia de la página quedó desconectada
  // ("Extension context invalidated"): sus avisos ya no sirven; se quitan y se
  // pide recargar la página, sin lanzar errores.
  let enviado = false;
  try {
    if (chrome.runtime && chrome.runtime.id) {
      chrome.runtime.sendMessage({ type: 'DL_DECISION', id, permitir }, () => void chrome.runtime.lastError);
      enviado = true;
    }
  } catch (_) {}
  if (!enviado) {
    dlCola.length = 0;
    dlRender(false);
    try { dlToast('ShieldX se ha actualizado: recarga la página para decidir sobre la descarga.'); } catch (_) {}
    return;
  }
  dlCerrar(id);
}

function dlCancelarTodas() {
  for (const it of dlCola.slice()) dlDecidir(it.id, false);
}

function dlPermitirTodas() {
  for (const it of dlCola.slice()) dlDecidir(it.id, true);
}

function sxFiltroCristal() {
  // Refracción tipo Liquid Glass: ruido suave que desplaza lo que hay detrás del vidrio.
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('width', '0'); svg.setAttribute('height', '0');
  svg.setAttribute('style', 'position:absolute;width:0;height:0');
  svg.setAttribute('aria-hidden', 'true');
  const f = document.createElementNS(NS, 'filter');
  f.setAttribute('id', 'sx-lg'); f.setAttribute('x', '0%'); f.setAttribute('y', '0%');
  f.setAttribute('width', '100%'); f.setAttribute('height', '100%');
  const turb = document.createElementNS(NS, 'feTurbulence');
  turb.setAttribute('type', 'fractalNoise'); turb.setAttribute('baseFrequency', '0.008 0.012');
  turb.setAttribute('numOctaves', '2'); turb.setAttribute('seed', '7'); turb.setAttribute('result', 'ruido');
  const suave = document.createElementNS(NS, 'feGaussianBlur');
  suave.setAttribute('in', 'ruido'); suave.setAttribute('stdDeviation', '2'); suave.setAttribute('result', 'mapa');
  const desp = document.createElementNS(NS, 'feDisplacementMap');
  desp.setAttribute('in', 'SourceGraphic'); desp.setAttribute('in2', 'mapa');
  desp.setAttribute('scale', '26'); desp.setAttribute('xChannelSelector', 'R'); desp.setAttribute('yChannelSelector', 'G');
  f.append(turb, suave, desp); svg.append(f);
  return svg;
}


function dlAsegurarZona() {
  if (dlHost && dlHost.isConnected) return;
  dlHost = document.createElement('div');
  dlHost.style.cssText = 'all:initial;position:fixed;top:0;right:0;z-index:2147483647;';
  dlRaiz = dlHost.attachShadow({ mode: 'closed' });
  const css = document.createElement('style');
  css.textContent = DL_CSS;
  dlRaiz.append(css);
  dlRaiz.append(sxFiltroCristal());
  (document.documentElement || document.body).appendChild(dlHost);
}

// Cara delantera, limpia:
//  - una:    [escudo] Factura.pdf
//                     Descarga bloqueada · dominio
//  - varias: [escudo] 3 descargas bloqueadas        Detalles ›
//                     dominio
//            (.pdf) (.zip) (.docx)
//  y debajo los dos botones (para todas si son varias).
function dlCaraDelante(items) {
  const n = items.length;
  const it = items[0];
  const cara = dlEl('div', 'cara delante');
  const cab = dlEl('div', 'vcab');
  const ico = dlEl('div', 'ico'); ico.innerHTML = DL_ICONO;   // constante propia
  const txt = dlEl('div', 'txt');
  const dominio = (it.origen || '').replace(/^https?:\/\//, '') ||
    ((it.detalle.match(/Desde:\s*([^\n·]+)/) || [])[1] || '').trim();
  const fila = dlEl('div', 'vfila');
  if (n > 1) {
    fila.append(dlEl('div', 'vnom', n + ' descargas bloqueadas'), dlEl('span', 'vdetalles', 'Detalles ›'));
    txt.append(fila);
    if (dominio) txt.append(dlEl('div', 'vsub', dominio));
    const chips = dlEl('div', 'vchips');
    const tipos = [...new Set(items.map(x => (String(x.nombre).match(/\.[a-z0-9]{1,5}$/i) || ['archivo'])[0].toLowerCase()))];
    for (const tp of tipos) chips.append(dlEl('span', 'vchip', tp));
    txt.append(chips);
  } else {
    const nom = dlEl('div', 'vnom', it.nombre); nom.title = it.nombre;
    fila.append(nom);
    txt.append(fila);
    const sub = dlEl('div', 'vsub');
    sub.append(dlEl('span', 'vrojo', 'Descarga bloqueada'));
    if (dominio) sub.append(document.createTextNode(' · ' + dominio));
    txt.append(sub);
  }
  cab.append(ico, txt);
  const acc = dlEl('div', 'acc');
  if (n > 1) {
    acc.append(dlBoton('Borrar todas', 'peligro', dlCancelarTodas),
               dlBoton('Permitir todas', 'tonal', dlPermitirTodas));
  } else {
    acc.append(dlBoton('Borrar', 'peligro', () => dlDecidir(it.id, false)),
               dlBoton('Permitir', 'tonal', () => dlDecidir(it.id, true)));
  }
  cara.append(cab, acc);
  return cara;
}

// Cara trasera: todas en lista, con ✓/✕ y "Permitir todas · Borrar todas".
function dlCaraDetras(items) {
  const cara = dlEl('div', 'cara detras');
  const cab = dlEl('div', 'lcab');
  cab.append(dlEl('b', '', items.length + ' descargas bloqueadas'), dlEl('span', 'vcuenta', 'Toca para volver'));
  const filas = dlEl('div', 'filas');
  for (const it of items) {
    const f = dlEl('div', 'fila');
    const txt = dlEl('div', 'txt');
    const nom = dlEl('div', 'nom', it.nombre); nom.title = it.nombre;
    txt.append(nom, dlEl('div', 'det', it.detalle.replace(/\n/g, ' · ')));
    const si = dlBoton('✓', 'mini si', () => dlDecidir(it.id, true)); si.title = 'Permitir';
    const no = dlBoton('✕', 'mini no', () => dlDecidir(it.id, false)); no.title = 'Cancelar y borrar';
    f.append(txt, si, no);
    filas.append(f);
  }
  cara.append(cab, filas);
  return cara;
}

// Con varias descargas, un clic en la tarjeta (fuera de los botones) la voltea.
// El vidrio no se mueve: dentro giran las dos caras (ya pintadas las dos) y la
// altura pasa suavemente de la de una cara a la de la otra.
function dlAjustarAltura(caras, animar) {
  const visible = caras.querySelector(dlExpandido ? '.detras' : '.delante');
  if (!visible) return;
  if (!animar) caras.style.transition = 'none';
  caras.style.height = visible.offsetHeight + 'px';
  if (!animar) { void caras.offsetHeight; caras.style.transition = ''; }
}

function dlRender(animar) {
  if (!dlCola.length) { if (dlHost) { dlHost.remove(); dlHost = null; dlRaiz = null; } dlExpandido = false; return; }
  dlAsegurarZona();
  for (const viejo of dlRaiz.querySelectorAll('.zona')) viejo.remove();
  const zona = dlEl('div', 'zona' + (matchMedia('(prefers-color-scheme: dark)').matches ? ' oscuro' : ''));
  dlRaiz.append(zona);
  const items = dlOrdenadas();
  const n = items.length;
  if (n < 2) dlExpandido = false;
  const t = dlEl('div', 'tarjeta volteable' + (n > 1 ? ' varias' : '') + (dlExpandido ? ' volteada' : ''));
  t.setAttribute('role', 'alert');
  if (!animar) t.style.animation = 'none';
  const caras = dlEl('div', 'caras');
  caras.append(dlCaraDelante(items));
  if (n > 1) caras.append(dlCaraDetras(items));
  t.append(caras);
  zona.append(t);
  dlAjustarAltura(caras, false);
  if (n > 1) {
    t.title = dlExpandido ? 'Toca para volver' : 'Toca para ver todas en lista';
    t.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      if (e.composedPath().some(x => x && x.tagName === 'BUTTON')) return;   // los botones hacen lo suyo
      dlExpandido = !dlExpandido;
      t.classList.toggle('volteada', dlExpandido);
      t.title = dlExpandido ? 'Toca para volver' : 'Toca para ver todas en lista';
      dlAjustarAltura(caras, true);
    });
  }
}

// ── Globito de bloqueo (redirecciones, ventanas emergentes) ───────────────────
// Mismo vidrio que los avisos de descarga. Arriba al centro, se agrupan (×N) y
// se va solo.
const SX_TEXTOS = {
  popup: 'Ventana emergente bloqueada',
  notificaciones: 'Petición de notificaciones parada',
  anchor: 'Redirección bloqueada',
  form: 'Envío a otra pestaña bloqueado',
  tabunder: 'Esta pestaña iba a cambiar de web',
};
const GLOBO_CSS = `
  .gzona{position:fixed;top:14px;left:50%;right:auto;width:auto;max-width:none;transform:translateX(-50%);display:flex;flex-direction:column;gap:8px;align-items:center;
    font:14px/1.35 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;color:var(--tx)}
  .globo{display:flex;align-items:center;gap:10px;padding:8px 8px 8px 10px;border-radius:999px;max-width:min(460px,calc(100vw - 24px));
    animation:gentra .5s cubic-bezier(.34,1.56,.64,1) both}
  .globo.fuera{animation:gsale .25s ease-in both}
  @keyframes gentra{from{opacity:0;transform:translateY(-16px) scale(.9)}to{opacity:1;transform:none}}
  @keyframes gsale{to{opacity:0;transform:translateY(-10px) scale(.95)}}
  .globo .ico{width:32px;height:32px;border-radius:50%}
  .globo .ico svg{width:18px;height:18px}
  .gtxt{min-width:0;display:flex;flex-direction:column}
  .gtit{font-weight:700;font-size:13.5px;white-space:nowrap}
  .gsub{font-size:12px;color:var(--tx2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .gnum{font-weight:700;font-size:12px;color:var(--rojo);margin-left:2px}
  .gir{flex:none;white-space:nowrap;height:28px;padding:0 12px;border-radius:999px;font-size:12.5px;font-weight:600;
    background:var(--capsula);color:var(--tx);box-shadow:inset 0 0 0 1px rgba(255,255,255,.35)}
  .gir:hover{background:var(--tonalH)}
  .gcerrar{width:28px;height:28px;min-height:28px;padding:0;border-radius:50%;font-size:14px;flex:none}
  .oscuro .gtit{text-shadow:0 1px 2px rgba(0,0,0,.45)}
`;
let sxGloboHost = null, sxGloboZona = null;
const sxGlobos = new Map();   // kind -> { el, n, timer }

function sxGlobo(kind, url) {
  if (!IS_TOP_FRAME) return;
  if (!sxGloboHost || !sxGloboHost.isConnected) {
    sxGloboHost = document.createElement('div');
    sxGloboHost.style.cssText = 'all:initial;position:fixed;top:0;left:0;z-index:2147483647;';
    const raiz = sxGloboHost.attachShadow({ mode: 'closed' });
    const css = document.createElement('style');
    css.textContent = DL_CSS + GLOBO_CSS;
    sxGloboZona = document.createElement('div');
    sxGloboZona.className = 'zona gzona' + (matchMedia('(prefers-color-scheme: dark)').matches ? ' oscuro' : '');
    raiz.append(css, sxFiltroCristal(), sxGloboZona);
    (document.documentElement || document.body).appendChild(sxGloboHost);
  }
  let destino = '';
  try { destino = new URL(url, location.href).hostname; } catch (_) {}
  const ya = sxGlobos.get(kind);
  if (ya) {
    ya.n++;
    ya.num.textContent = '×' + ya.n;
    if (destino && kind !== 'notificaciones') ya.sub.textContent = 'Hacia ' + destino;
    try {
      const abs = new URL(String(url || ''), location.href).href;
      if (ya.estado && /^https?:/i.test(abs)) { ya.estado.url = abs; ya.estado.boton.title = abs.slice(0, 200); }
    } catch (_) {}
    clearTimeout(ya.timer);
    ya.timer = setTimeout(() => sxQuitarGlobo(kind), 5000);
    return;
  }
  const el = dlEl('div', 'globo tarjeta');
  el.setAttribute('role', 'status');
  const ico = dlEl('div', 'ico'); ico.innerHTML = DL_ICONO;   // constante propia
  const txt = dlEl('div', 'gtxt');
  const tit = dlEl('div', 'gtit', SX_TEXTOS[kind] || 'Bloqueo de ShieldX');
  const num = dlEl('span', 'gnum', '');
  tit.append(num);
  const sub = dlEl('div', 'gsub', kind === 'notificaciones'
    ? 'La web la pidió sin que pulsaras nada'
    : (destino ? 'Hacia ' + destino : 'ShieldX lo ha parado por ti'));
  txt.append(tit, sub);
  const cerrar = dlBoton('✕', 'mini si gcerrar', () => sxQuitarGlobo(kind));
  cerrar.title = 'Cerrar';
  // Pestaña rezagada: la web cambió esta pestaña por otra mientras abría una
  // nueva. Se devolvió a donde estabas; si de verdad querías ir, un botón.
  let ir = null;
  // Ventana, enlace o formulario parado: si era lo que querías, "Abrir" lo
  // abre en una pestaña nueva desde ShieldX (sin opener: la web no la toca).
  // Sin esto un falso positivo era un botón que "avisa pero no hace nada".
  let absoluta = '';
  try { absoluta = new URL(String(url || ''), location.href).href; } catch (_) {}
  let estado = null;
  if (kind !== 'tabunder' && kind !== 'notificaciones' && /^https?:/i.test(absoluta)) {
    estado = { url: absoluta, boton: null };
    ir = dlBoton('Abrir', 'gir', () => {
      sxQuitarGlobo(kind);
      try { chrome.runtime.sendMessage({ type: 'POPUP_OPEN', url: estado.url }, () => void chrome.runtime.lastError); } catch (_) {}
    });
    ir.title = absoluta.slice(0, 200);
    estado.boton = ir;
  }
  if (kind === 'tabunder' && /^https?:/i.test(String(url || ''))) {
    ir = dlBoton('Ir igualmente', 'gir', () => {
      sxQuitarGlobo(kind);
      try { chrome.runtime.sendMessage({ type: 'TABUNDER_ALLOW', url: String(url) }, () => void chrome.runtime.lastError); } catch (_) {}
    });
    ir.title = String(url).slice(0, 200);
  }
  el.append(ico, txt);
  if (ir) el.append(ir);
  el.append(cerrar);
  sxGloboZona.append(el);
  const espera = kind === 'tabunder' ? 9000 : 5000;   // da tiempo a leerlo al volver
  const item = { el, n: 1, num, sub, timer: null, estado };
  sxGlobos.set(kind, item);
  // En segundo plano nadie lo ve: la cuenta atrás empieza al volver a la pestaña.
  const arrancar = () => { item.timer = setTimeout(() => sxQuitarGlobo(kind), espera); };
  if (document.hidden) {
    const alVolver = () => {
      if (document.hidden) return;
      document.removeEventListener('visibilitychange', alVolver);
      if (sxGlobos.get(kind) === item) arrancar();
    };
    document.addEventListener('visibilitychange', alVolver);
  } else arrancar();
}

function sxQuitarGlobo(kind) {
  const it = sxGlobos.get(kind);
  if (!it) return;
  sxGlobos.delete(kind);
  clearTimeout(it.timer);
  it.el.classList.add('fuera');
  setTimeout(() => it.el.remove(), 260);
}

function dlMostrar(id, nombre, detalle, origen) {
  if (!IS_TOP_FRAME) return;
  if (dlCola.some(x => x.id === id)) return;
  dlCola.push({ id, nombre, detalle, origen: String(origen || ''), t: Date.now() });
  dlRender(dlCola.length === 1 || !dlExpandido);   // la animación de entrada solo para la primera
}

function dlCerrar(id) {
  const i = dlCola.findIndex(x => x.id === id);
  if (i < 0) return;
  dlCola.splice(i, 1);
  if (dlCola.length < 2) dlExpandido = false;
  dlRender(false);
}


// Aviso corto y discreto (un mensaje de resultado), con el mismo cristal que el recuadro.
function dlToast(texto) {
  const host = document.createElement('div');
  host.style.cssText = 'all:initial;position:fixed;right:18px;bottom:18px;z-index:2147483647;';
  const raiz = host.attachShadow({ mode: 'closed' });
  const css = document.createElement('style');
  css.textContent = `
    .t{max-width:340px;padding:11px 16px;border-radius:14px;font:13px/1.4 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;
      color:#2a1415;background:rgba(255,246,245,.82);border:1px solid rgba(255,69,58,.28);
      -webkit-backdrop-filter:blur(24px) saturate(180%);backdrop-filter:blur(24px) saturate(180%);
      box-shadow:0 14px 40px rgba(120,20,20,.25);animation:e .35s cubic-bezier(.2,.9,.25,1.05) both}
    @media (prefers-color-scheme:dark){.t{color:#fdeeee;background:rgba(46,22,24,.78);border-color:rgba(255,99,88,.34)}}
    @keyframes e{from{opacity:0;transform:translateY(10px) scale(.97)}to{opacity:1;transform:none}}
    @media (prefers-reduced-motion:reduce){.t{animation:none}}`;
  const t = document.createElement('div'); t.className = 't'; t.textContent = texto;
  raiz.append(css, t);
  (document.documentElement || document.body).appendChild(host);
  setTimeout(() => { t.style.transition = 'opacity .3s'; t.style.opacity = '0'; setTimeout(() => host.remove(), 320); }, 6000);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) return;
  if (typeof msg !== 'object' || msg === null) return;
  if (msg.type === 'PICK_START') startPick();
  if (msg.type === 'DL_PROMPT' && IS_TOP_FRAME) {
    dlMostrar(msg.id, String(msg.nombre || ''), String(msg.detalle || ''), msg.origen);
    sendResponse({ ok: true });
  }
  if (msg.type === 'DL_CLOSE') dlCerrar(msg.id);
  if (msg.type === 'DL_TOAST' && IS_TOP_FRAME) {
    dlToast(String(msg.texto || ''));
    sendResponse({ ok: true });
  }
  if (msg.type === 'DL_REPLAY' && IS_TOP_FRAME) {
    // El usuario pulsó Permitir: se repite la descarga del blob desde la propia página.
    // fetch comprueba antes que el blob sigue vivo (si la página lo revocó, falla).
    fetch(msg.url).then((r) => r.blob()).then(() => {
      const a = document.createElement('a');
      a.href = msg.url; a.download = String(msg.nombre || 'descarga'); a.style.display = 'none';
      (document.documentElement || document.body).appendChild(a);
      a.click(); a.remove();
      sendResponse({ ok: true });
    }).catch(() => sendResponse({ ok: false }));
    return true;   // respuesta asíncrona
  }
  if (msg.type === 'SX_GLOBO' && IS_TOP_FRAME) {
    sxGlobo(String(msg.kind || 'tabunder'), String(msg.url || ''));
  }
  if (msg.type === 'COOKIE_SHOW' && IS_TOP_FRAME) {
    sendResponse({ restaurados: restoreCookieUI() });
  }
});

// Al cargar la página: si hay descargas bloqueadas pendientes (también las que
// sobrevivieron a cerrar Chrome o reiniciar la extensión), se muestran aquí.
if (IS_TOP_FRAME && /^(https?|file):/i.test(location.protocol)) {
  try {
    chrome.runtime.sendMessage({ type: 'DL_LIST' }, (res) => {
      void chrome.runtime.lastError;
      for (const p of (res && res.lista) || []) dlMostrar(p.id, String(p.nombre || ''), String(p.detalle || ''), p.origen);
    });
  } catch (_) {}
}
