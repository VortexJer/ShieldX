// ShieldX Guard v1 – anti pop-under y anti redirección forzada
// Corre en world MAIN y en todos los frames, en document_start: tiene que
// envolver window.open ANTES de que el script de la página guarde una copia.
//
// El truco de las webs de descarga y streaming pirata es siempre el mismo: el
// primer clic en cualquier sitio (aunque sea el botón de play) dispara un
// window.open o el envío de un formulario a otra pestaña. Como hay un clic real
// de por medio, el bloqueador de ventanas de Chrome lo da por bueno.
//
// Aquí la regla es más estricta: una ventana nueva por gesto, sólo si el gesto
// ocurrió sobre un enlace o botón de verdad y hace menos de un segundo.
'use strict';

(function ShieldXGuard() {
  if (window.__shieldxGuard) return;   // no envolver dos veces
  window.__shieldxGuard = true;

  function enabled() {
    return document.documentElement.getAttribute('data-shieldx-guard') !== '0';
  }

  // ── Webs que cifran su DOM ────────────────────────────────────────────────
  // Algunas webs (Fandom, verificado 2026-12) sustituyen querySelectorAll,
  // getAttribute, className, innerHTML… por versiones propias y guardan las
  // clases e ids CIFRADOS en el DOM real: "adsbygoogle" es de verdad
  // "gvtfammntvngc6owvuuvca". La página se entiende con su traductor; un
  // bloqueador que mira el DOM real no casa ni un selector. Como este script
  // vive en el mismo mundo que la página, puede preguntarle al traductor de la
  // página: content.js deja sus selectores en un atributo, aquí se ejecutan con
  // el querySelectorAll de la página y lo encontrado se marca con el
  // setAttribute ORIGINAL (guardado antes de que la página lo cambie), para que
  // content.js lo vea en el DOM real y lo trate con sus guardias de siempre.
  let nativo = null;
  try {
    nativo = {
      qsa: Document.prototype.querySelectorAll,
      getAttr: Element.prototype.getAttribute,
      setAttr: Element.prototype.setAttribute,
      hasAttr: Element.prototype.hasAttribute,
    };
  } catch (_) {}
  function domCifrado() {
    try { return !!nativo && Document.prototype.querySelectorAll !== nativo.qsa; } catch (_) { return false; }
  }
  function marcarConTraductor() {
    const raiz = document.documentElement;
    if (!raiz || !domCifrado()) return;
    try { nativo.setAttr.call(raiz, 'data-sx-cifrado', '1'); } catch (_) {}
    for (const [atributo, valor] of [['data-sx-qs', 's'], ['data-sx-qw', 'w'], ['data-sx-qc', 'c']]) {
      let q = null;
      try { q = nativo.getAttr.call(raiz, atributo); } catch (_) {}
      if (!q) continue;
      let hallados = [];
      try { hallados = document.querySelectorAll(q); } catch (_) { continue; }   // el de la página
      for (const el of hallados) {
        try { if (!nativo.hasAttr.call(el, 'data-sx-m')) nativo.setAttr.call(el, 'data-sx-m', valor); } catch (_) {}
      }
    }
  }
  window.addEventListener('__shieldx_traducir', marcarConTraductor);

  // ── Registro del último gesto real del usuario ────────────────────────────
  let lastGesture   = 0;
  let gestureTarget = null;
  let gesturePath   = null;
  let openedInGesture = 0;
  let lastGestureId = 0;
  let fuerzaGesto = null;

  function onGesture(e) {
    if (!e.isTrusted) return;          // los clics sintéticos no cuentan
    lastGesture   = Date.now();
    // Dentro de un shadow DOM, e.target se re-apunta al host del componente:
    // el botón real queda invisible y su ventana salía bloqueada (verificado
    // con un <button> dentro de un shadow root). composedPath() sí lo da.
    gesturePath   = (typeof e.composedPath === 'function') ? e.composedPath() : null;
    gestureTarget = (gesturePath && gesturePath[0]) || e.target;
    openedInGesture = 0;
    lastGestureId++;
    // Se mide AHORA: los menús se desmontan al pulsar, y fuera del documento un
    // <div> ya no tiene ni cursor ni tamaño (parecía un clic en la nada).
    fuerzaGesto = null;
    if (e.type !== 'keydown') { try { fuerzaGesto = medirFuerza(); } catch (_) {} }
  }

  // En captura, para verlo antes que los handlers de la página.
  for (const type of ['pointerdown', 'mousedown', 'click', 'keydown', 'touchstart']) {
    window.addEventListener(type, onGesture, true);
  }

  // ¿El gesto fue sobre algo que de verdad abre una ventana?
  // No basta con <a>/<button>: media web moderna hace los botones con un <div>
  // y un handler, y con la lista corta esos botones parecían muertos (el
  // pop-up de OAuth o de configuración salía bloqueado).
  const LEGIT_QUERY =
    'a[href],button,input,select,textarea,label,summary,option,' +
    '[role="button"],[role="link"],[role="menuitem"],[role="menuitemradio"],' +
    '[role="option"],[role="tab"],[role="switch"],[role="checkbox"],[onclick]';

  // Botón hecho con <div>: cursor pointer. Pero la trampa clásica pone el
  // pointer en una capa a pantalla completa (o en el body entero), así que se
  // sube hasta la RAÍZ del pointer —el ancestro más alto que sigue en
  // pointer— y se exige que tenga tamaño de control, no de página.
  function pointerRootIsControl(el) {
    try {
      if (typeof getComputedStyle !== 'function') return false;
      if (getComputedStyle(el).cursor !== 'pointer') return false;
      let root = el;
      while (root.parentElement &&
             getComputedStyle(root.parentElement).cursor === 'pointer') {
        root = root.parentElement;
      }
      if (root === document.body || root === document.documentElement) return false;

      // El "play" de las webs de streaming es un div a tamaño del reproductor
      // con cursor pointer: si eso contara como botón, el pop-under entraría
      // por la puerta grande. Un control de verdad no lleva un vídeo dentro.
      if (root.querySelector && root.querySelector('video,iframe,embed,object')) return false;

      const r = root.getBoundingClientRect();
      const vw = window.innerWidth || 1, vh = window.innerHeight || 1;
      // Un cuarto de pantalla ya es enorme para un botón (320x200 en 1280x800).
      return r.width * r.height < vw * vh * 0.25;
    } catch (_) { return false; }
  }

  // 0 = no fue sobre nada pulsable · 1 = heurística de cursor · 2 = control real
  function gestureStrength() {
    if (fuerzaGesto === null) fuerzaGesto = medirFuerza();
    return fuerzaGesto;
  }
  function medirFuerza() {
    // El camino compuesto atraviesa las fronteras de shadow DOM, que es
    // justo donde closest() se detiene.
    if (gesturePath) {
      for (let i = 0; i < gesturePath.length && i < 40; i++) {
        const n = gesturePath[i];
        if (!n || n.nodeType !== 1 || !n.matches) continue;
        try { if (n.matches(LEGIT_QUERY)) return 2; } catch (_) {}
      }
    }
    if (!gestureTarget || !gestureTarget.closest) return 0;
    if (gestureTarget.closest(LEGIT_QUERY)) return 2;
    return pointerRootIsControl(gestureTarget) ? 1 : 0;
  }

  // Un gesto sólo autoriza si es reciente Y cayó sobre algo pulsable. Que el
  // usuario haya hecho clic en el reproductor o en el fondo de la página no es
  // permiso para nada: ese clic es precisamente el que secuestran.
  //
  // El margen depende de sobre qué se pulsó. Un <a>/<button> de verdad da 5 s:
  // las pasarelas de pago y los inicios de sesión con Google abren su ventana
  // DESPUÉS de hablar con el servidor, y con un margen corto el usuario ve que
  // "no pasa nada" al pulsar. Un pop-under, en cambio, dispara en el acto y
  // además sigue limitado a una ventana por gesto. Para la heurística del
  // cursor (un div que parece botón) el margen se queda en 1,5 s.
  const MARGEN = { 2: 5000, 1: 1500, 0: 0 };

  function gestureAuthorizes() {
    const fuerza = gestureStrength();
    if (!fuerza) return false;
    return Date.now() - lastGesture <= MARGEN[fuerza];
  }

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

  // ¿Adónde va? 'mismo' (mismo sitio), 'blanco' (about:blank / vacío: se
  // rellenará luego) u 'otro'. Un pop-under SIEMPRE manda a otro sitio: la
  // ventana del propio sitio (vista de impresión, el visor del PDF, "abrir en
  // pestaña nueva" de su propio menú) no es el vector y bloquearla solo deja
  // botones muertos.
  function destino(url) {
    const u = String(url == null ? '' : url).trim();
    if (!u || /^about:blank$/i.test(u)) return 'blanco';
    try {
      const d = new URL(u, location.href);
      if (d.protocol === 'blob:' || d.protocol === 'data:') return 'mismo';
      if (d.protocol !== 'http:' && d.protocol !== 'https:') return 'otro';
      return dominioBase(d.hostname) === dominioBase(location.hostname) ? 'mismo' : 'otro';
    } catch (_) { return 'otro'; }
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
  function destinoFiable(url) {
    try { const d = new URL(url, location.href); return d.protocol === 'https:' && DESTINO_FIABLE.test(d.hostname); }
    catch (_) { return false; }
  }

  // La propia marca del navegador: ¿hay activación de usuario ahora mismo?
  function activacionNavegador() {
    try { return !!(navigator.userActivation && navigator.userActivation.isActive); }
    catch (_) { return false; }
  }

  function allowNewWindow(url) {
    if (!enabled()) return true;
    const a = destino(url);
    // Mismo sitio: basta con que haya habido un gesto tuyo reciente, sobre lo
    // que sea (una tarjeta, una fila de tabla…). Sin gesto ninguno, no.
    if (a === 'mismo') {
      return Date.now() - lastGesture <= MARGEN[2] || activacionNavegador();
    }
    // El botón de pago o de "Entrar con…" suele vivir en un iframe: el clic cae
    // allí y la ventana la abre esta página. La activación del navegador sí lo sabe.
    if (destinoFiable(url)) return Date.now() - lastGesture <= MARGEN[2] || activacionNavegador();
    if (openedInGesture >= 1) return false;   // ráfaga de ventanas
    return gestureAuthorizes();
  }

  // window.open con destino _self/_top/_parent (o el nombre de esta misma
  // ventana) NO abre nada: navega aquí. No es un pop-up.
  function esMismaVentana(name) {
    const n = String(name == null ? '' : name).trim().toLowerCase();
    if (n === '_self' || n === '_top' || n === '_parent') return true;
    try { if (n && n === String(window.name || '').toLowerCase()) return true; } catch (_) {}
    // window.open(url, 'nombreDeUnIframe') navega ese iframe: no abre ventana.
    return marcoExistente(String(name == null ? '' : name).trim());
  }

  function report(kind, url) {
    try {
      // El detail de un CustomEvent no cruza del mundo de la página al de la
      // extensión: se deja también en un atributo para que el aviso sepa qué fue.
      document.documentElement.setAttribute('data-sx-bloqueo',
        JSON.stringify({ kind, url: String(url || '').slice(0, 300), t: Date.now() }));
    } catch (_) {}
    try {
      window.dispatchEvent(new CustomEvent('__shieldx_guard_block', {
        detail: { kind, url: String(url || '').slice(0, 300) }
      }));
    } catch (_) {}
  }

  // ── Ventana falsa ─────────────────────────────────────────────────────────
  // Devolver null hace que muchos scripts de pop-under reintenten con otro
  // método o rompan la página. Se les devuelve un objeto inerte.
  function fakeWindow() {
    const noop = () => {};
    const stub = {
      closed: false, opener: null, name: '',
      focus: noop, blur: noop, close() { stub.closed = true; },
      postMessage: noop, moveTo: noop, resizeTo: noop, print: noop,
      alert: noop, confirm: () => false, prompt: () => null,
      location: { href: 'about:blank', assign: noop, replace: noop, reload: noop },
      document: { write: noop, writeln: noop, close: noop, open: () => stub.document,
                  body: null, documentElement: null },
    };
    return stub;
  }

  // ── window.open ───────────────────────────────────────────────────────────
  const nativeOpen = window.open;
  try {
    Object.defineProperty(window, 'open', {
      configurable: true, writable: true,
      value: function open(url, name, features) {
        if (esMismaVentana(name)) {
          try { return nativeOpen.apply(window, arguments); } catch (_) { return null; }
        }
        if (!allowNewWindow(url)) { report('popup', url); return fakeWindow(); }
        if (destino(url) !== 'mismo') openedInGesture++;
        try { return nativeOpen.apply(window, arguments); }
        catch (_) { return fakeWindow(); }
      }
    });
  } catch (_) {}

  // ── Destino efectivo de un enlace o formulario ────────────────────────────
  // target del propio elemento (o formtarget del botón que envía) y, si no
  // tiene, el <base target> de la página: los pop-under ponen un
  // <base target="_blank"> un instante para que un enlace "normal" abra
  // pestaña nueva.
  function targetDe(el, boton) {
    let t = '';
    try {
      const ft = boton && boton.getAttribute ? boton.getAttribute('formtarget') : null;
      const pt = el && el.getAttribute ? el.getAttribute('target') : null;
      if (ft != null) t = ft;
      else if (pt != null) t = pt;
      else {
        const b = document.querySelector && document.querySelector('base[target]');
        if (b) t = b.getAttribute('target') || '';
      }
    } catch (_) {}
    return String(t).trim().toLowerCase();
  }
  // ¿El nombre es el de un marco que YA existe? Un target con nombre no abre
  // nada si ya hay un iframe con ese nombre: el formulario o el enlace se
  // carga ahí. Así trabajan el selector de cuentas de Google (Gemini, Gmail:
  // el widget sincroniza la sesión con formularios a un iframe), las subidas
  // de ficheros "sin recargar", muchos inicios de sesión y el 3-D Secure de
  // los pagos. Tratarlos como ventana nueva los rompía en silencio.
  function marcoExistente(nombre) {
    const n = String(nombre || '');
    if (!n) return false;
    try {
      const esc = n.replace(/["\\]/g, '\\$&');
      if (document.querySelector && document.querySelector('iframe[name="' + esc + '"],frame[name="' + esc + '"]')) return true;
    } catch (_) {}
    // Marcos con ese nombre más arriba en la jerarquía. Solo cuentan si este
    // marco es del MISMO origen que la ventana donde está: es la regla del
    // navegador para dejar que un marco cargue algo en otro. Si no, el
    // navegador no lo encuentra y ABRE UNA VENTANA NUEVA (verificado con
    // dev/fixture/marcos.html): un iframe de anuncio podría usar el nombre
    // de un iframe ajeno para colar un pop-up.
    const vistos = [];
    try { vistos.push(window.parent, window.top); } catch (_) {}
    for (const w of vistos) {
      try {
        if (!w || w === window) continue;
        if (w.location.origin !== location.origin) continue;   // lanza si es de otro origen
        const f = w[n];
        if (f && f !== w && f.window === f) return true;
      } catch (_) {}
    }
    try { const f = window[n]; if (f && f !== window && f.window === f) return true; } catch (_) {}
    return false;
  }
  function esVentanaNueva(t) {
    if (!t) return false;
    if (t === '_self' || t === '_top' || t === '_parent') return false;
    try { if (t === String(window.name || '').toLowerCase()) return false; } catch (_) {}
    if (marcoExistente(t)) return false;
    return true;
  }
  function esDescargaLocal(a) {
    const href = String(a.href || '');
    return (a.hasAttribute('download') || href.startsWith('blob:') || href.startsWith('data:')) &&
           Date.now() - lastGesture < 2500;
  }
  // Devuelve true si hay que cortar el clic programático sobre `el`.
  function clicProgramaticoAbreAnuncio(el) {
    if (!enabled() || !el) return false;
    let a = null, boton = null;
    try {
      a = (typeof HTMLAnchorElement !== 'undefined' && el instanceof HTMLAnchorElement) ? el
        : (el.closest ? el.closest('a[href],area[href]') : null);
      if (!a && el.closest) boton = el.closest('button,input[type=submit],input[type=image]');
    } catch (_) {}
    if (a) {
      if (!esVentanaNueva(targetDe(a))) return false;
      if (allowNewWindow(a.href) || esDescargaLocal(a)) return false;
      report('anchor', a.href);
      return true;
    }
    if (boton) {
      const tipo = String(boton.getAttribute('type') || 'submit').toLowerCase();
      const form = boton.form;
      if (!form || (tipo !== 'submit' && tipo !== 'image')) return false;
      const accion = boton.getAttribute('formaction') ? boton.formAction : form.action;
      if (!esVentanaNueva(targetDe(form, boton))) return false;
      if (allowNewWindow(accion)) return false;
      report('form', accion);
      return true;
    }
    return false;
  }

  // ── Clics sintéticos ──────────────────────────────────────────────────────
  // El clásico: crear un <a target="_blank"> al vuelo y llamar a .click().
  // Un <a> SIN target nuevo navega en esta pestaña (botones "Descargar" o
  // "Continuar" que primero hablan con el servidor) y no se toca.
  const nativeClick = HTMLElement.prototype.click;
  try {
    HTMLElement.prototype.click = function click() {
      if (clicProgramaticoAbreAnuncio(this)) return;
      return nativeClick.apply(this, arguments);
    };
  } catch (_) {}
  // La variante: el mismo enlace, pero con dispatchEvent(new MouseEvent('click')).
  // Solo mira eventos 'click' que no vienen del usuario: los de verdad no
  // pasan por aquí.
  try {
    const nativeDispatch = EventTarget.prototype.dispatchEvent;
    EventTarget.prototype.dispatchEvent = function dispatchEvent(ev) {
      if (ev && ev.type === 'click' && this && this.nodeType === 1 &&
          clicProgramaticoAbreAnuncio(this)) {
        return false;
      }
      return nativeDispatch.apply(this, arguments);
    };
  } catch (_) {}

  // ── Formularios a otra pestaña ────────────────────────────────────────────
  function envioBloqueado(form, boton) {
    if (!enabled()) return false;
    if (!esVentanaNueva(targetDe(form, boton))) return false;
    const accion = boton && boton.getAttribute && boton.getAttribute('formaction') ? boton.formAction : form.action;
    if (allowNewWindow(accion)) return false;
    report('form', accion);
    return true;
  }
  const nativeSubmit = HTMLFormElement.prototype.submit;
  try {
    HTMLFormElement.prototype.submit = function submit() {
      if (envioBloqueado(this, null)) return;
      return nativeSubmit.apply(this, arguments);
    };
  } catch (_) {}
  try {
    const nativeRequestSubmit = HTMLFormElement.prototype.requestSubmit;
    if (nativeRequestSubmit) {
      HTMLFormElement.prototype.requestSubmit = function requestSubmit(boton) {
        if (envioBloqueado(this, boton || null)) return;
        return nativeRequestSubmit.apply(this, arguments);
      };
    }
  } catch (_) {}

  // ── Permiso de notificaciones sin pedirlo tú ──────────────────────────────
  // Las redes de "push ads" piden el permiso nada más cargar (o lo esconden
  // tras un "pulsa Permitir para ver el vídeo") y luego te mandan anuncios al
  // escritorio aunque cierres la web. Solo se deja pedir tras un clic tuyo
  // sobre un control real (el botón "Activar avisos" de tu correo o de tu
  // banco). Si no, la página recibe "default", como si hubieras cerrado el
  // cuadro, y nada se rompe.
  function enMarcoAjeno() {
    if (window === window.top) return false;
    try { return window.top.location.origin !== location.origin; } catch (_) { return true; }
  }
  function permisoPedidoPorTi() {
    if (!enabled()) return true;
    // En un iframe de otro sitio Chrome ya no enseña el cuadro: no hay nada que
    // parar, y avisar de ello era ruido (el Meet que Gmail lleva dentro).
    if (enMarcoAjeno()) return true;
    return gestureStrength() >= 1 && Date.now() - lastGesture <= MARGEN[2];
  }
  try {
    if (window.Notification && typeof Notification.requestPermission === 'function') {
      const nativoPermiso = Notification.requestPermission;
      Notification.requestPermission = function requestPermission(cb) {
        if (!permisoPedidoPorTi()) {
          report('notificaciones', location.href);
          const r = Notification.permission === 'granted' ? 'granted' : 'default';
          if (typeof cb === 'function') { try { cb(r); } catch (_) {} }
          return Promise.resolve(r);
        }
        return nativoPermiso.apply(this, arguments);
      };
    }
  } catch (_) {}
  try {
    if (window.PushManager && PushManager.prototype.subscribe) {
      const nativoSub = PushManager.prototype.subscribe;
      PushManager.prototype.subscribe = function subscribe() {
        // Con el permiso ya concedido antes no hay cuadro que colar: se deja.
        let concedido = false;
        try { concedido = Notification.permission === 'granted'; } catch (_) {}
        if (!concedido && !permisoPedidoPorTi()) {
          report('notificaciones', location.href);
          return Promise.reject(new DOMException('Registration failed - permission denied', 'NotAllowedError'));
        }
        return nativoSub.apply(this, arguments);
      };
    }
  } catch (_) {}

  // ── Botones que esperan a Google Analytics ────────────────────────────────
  // Hay enlaces que navegan dentro de hitCallback / event_callback ("apunta el
  // clic y luego llévame"), y formularios que se envían cuando ga() está listo.
  // Con Analytics bloqueado esa respuesta no llega y el botón no hace nada.
  // Solo si su script falla de verdad se contesta en su lugar. No se envía nada.
  const nada = () => {};
  function sustituirGa() {
    const nombre = typeof window.GoogleAnalyticsObject === 'string' ? window.GoogleAnalyticsObject : 'ga';
    const previo = window[nombre];
    if (typeof previo !== 'function' || previo.loaded) return;   // no la usa, o cargó de otro sitio
    const avisar = (args) => {
      for (const a of args) {
        if (!a || typeof a !== 'object' || typeof a.hitCallback !== 'function') continue;
        const f = a.hitCallback;
        a.hitCallback = nada;                                    // una sola vez
        setTimeout(f, 0);
      }
    };
    const tracker = { get: nada, set: nada, send: (...a) => avisar(a) };
    const ga = (...args) => {
      if (typeof args[0] === 'function') { const f = args[0]; setTimeout(() => f(tracker), 0); return; }
      avisar(args);
    };
    Object.assign(ga, { create: () => tracker, getByName: () => tracker, getAll: () => [tracker],
      remove: nada, loaded: true, q: [] });
    window[nombre] = ga;
    for (const a of Array.from(previo.q || [])) { try { ga(...a); } catch (_) {} }
  }

  let gtagAtendido = false;
  function sustituirGtag() {
    const capa = window.dataLayer;
    if (gtagAtendido || !Array.isArray(capa)) return;
    gtagAtendido = true;
    const vistos = new WeakSet();
    const atender = (e) => {
      if (!e || typeof e !== 'object' || vistos.has(e)) return;
      vistos.add(e);
      let f = null;
      if (e[0] === 'event' && e[2] && typeof e[2].event_callback === 'function') f = e[2].event_callback;
      else if (e[0] === 'get' && typeof e[3] === 'function') f = e[3];
      // Si además hay un Tag Manager de verdad, contesta él.
      if (f) setTimeout(() => { if (!window.google_tag_manager) f(); }, 0);
    };
    const push = capa.push;
    capa.push = function (...x) { const r = push.apply(this, x); x.forEach(atender); return r; };
    Array.from(capa).forEach(atender);
  }

  window.addEventListener('error', (e) => {
    const s = e.target;
    if (!enabled() || !s || s.tagName !== 'SCRIPT') return;
    const src = String(s.src || '');
    try {
      if (/^https?:\/\/([\w-]+\.)?google-analytics\.com\/analytics\.js/.test(src)) sustituirGa();
      else if (/^https?:\/\/([\w-]+\.)?(googletagmanager|google-analytics)\.com\/gtag\/js/.test(src)) sustituirGtag();
    } catch (_) {}
  }, true);

  // ── Sobre la navegación forzada por location ──────────────────────────────
  // Verificado en Chrome real: location.assign/replace y el setter de href son
  // propiedades PROPIAS del objeto location, no configurables ([Unforgeable]).
  // Parchear Location.prototype compila pero no intercepta nada, así que aquí
  // no se intenta: daría una falsa sensación de protección. Esa vía se cubre
  // con las reglas de red (rules/redirect.json bloquea los dominios de destino
  // de las redes de redirección, incluido main_frame) y con la retirada de
  // meta-refresh a otro dominio en content.js.

  // Nota: no se toca onbeforeunload. Las webs de anuncios lo usan para
  // retenerte, pero también lo usan los editores y formularios legítimos para
  // avisar de cambios sin guardar, y perder eso cuesta más de lo que aporta.
})();
