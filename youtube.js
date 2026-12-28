// ShieldX – YouTube Ad Skipper v16 (ShieldX 11.9.3.70)
// Cambios v16 (idea del usuario, medida en vivo 2026-12-28):
//  - El flujo de video se pide como lo pide la PREVISUALIZACION de las
//    miniaturas, que no lleva anuncios ni la espera de castigo. Ya no hace falta
//    recargar la pagina en cada video. Ver "El flujo de video sin anuncios".
//  - Calidad: la que llena tu pantalla, nunca menos de 1080p si el video la da.
//  - El aviso de "video no disponible" / edad ya no se borra: es de verdad.
// Cambios v15 (formato nuevo de YouTube, medido en vivo 2026-11):
//  - Poda en los DATOS de todo lo que trae anuncios: reproductor (get_watch,
//    player, Shorts) y tambien feed, busqueda y columna lateral (browse,
//    search, next, ytInitialData). Los anuncios no llegan a pintarse.
//  - adSlots se deja como lista vacia en vez de borrarlo: de las variantes
//    medidas (12 navegaciones cada una) es la que antes arranca el video.
//  - Tras quitar el anuncio el servidor impone una espera (SABR backoff
//    firmado, ~10-15 s al navegar entre videos). Es del servidor: forzarla a 0
//    solo produce reintentos rechazados. Sin bloquear: 15-39 s con anuncios.
//  - Los anuncios que se cuelen ya no traen boton "Saltar": se llevan a su
//    final, con salvaguarda para no tocar nunca el video real.
// Cambios respecto a v12, verificados contra el YouTube real (2026-07):
//  - Poda de anuncios en las respuestas del reproductor. La limpieza de
//    ytInitialPlayerResponse solo cubre el PRIMER video; al navegar dentro de
//    YouTube (SPA) los datos llegan por fetch. Medido en vivo: el endpoint
//    actual es /youtubei/v1/get_watch (con el playerResponse incrustado), no
//    /player, asi que la poda es PROFUNDA: borra las claves de anuncio esten
//    donde esten del arbol (1.4 ms sobre una respuesta real de 82 KB).
//    NUNCA se bloquea la peticion (eso fue lo que rompio el player en v10):
//    ante cualquier duda o error se devuelve la respuesta original. Tampoco se
//    toca /player/ad_break: su esquema es otro y bloquearlo es detectable.
//  - Deteccion de anuncio SOLO por la clase del #movie_player (ad-showing /
//    ad-interrupting). La deteccion por presencia de .ytp-ad-preview-container
//    y compania se quedaba pegada (los nodos persisten ocultos al acabar el
//    anuncio) y el 16x se aplicaba al video de verdad: cazado en vivo con un
//    video entero reproducido a 16x.
//  - Al capturar la velocidad del usuario se descarta si es >2: si el estado
//    se resetea a mitad de anuncio (cambio de URL), el siguiente tick
//    capturaba 16 como "velocidad del usuario" y la restauracion la
//    reimplantaba.
//  - Selectores de salto ampliados a la UI 2024+ (#ytp-skip-ad button).
'use strict';

(function YouTubeBlocker() {
  if (!/(^|\.)youtube(-nocookie)?\.com$/.test(location.hostname)) return;
  if (window.__shieldxYTv13) return;   // idempotente (recargas del content script)
  window.__shieldxYTv13 = true;

  // ── Estado ────────────────────────────────────────────────────────────────
  function readAttr() {
    const v = document.documentElement.getAttribute('data-shieldx-yt');
    return v === null ? true : v !== '0';
  }

  let ytEnabled = readAttr();

  window.addEventListener('__shieldx_yt_toggle', (e) => {
    const next = (e.detail && typeof e.detail.enabled === 'boolean')
      ? e.detail.enabled
      : readAttr();
    if (next === ytEnabled) return;
    ytEnabled = next;
    applyCSS();
    if (ytEnabled) removeAdNodes(document.documentElement);
  });

  // ── CSS: oculta la interfaz de anuncios, nunca el reproductor ─────────────
  const AD_TAGS = [
    'ytd-ad-slot-renderer', 'ytd-in-feed-ad-layout-renderer',
    'ytd-promoted-video-renderer', 'ytd-promoted-sparkles-web-renderer',
    'ytd-promoted-sparkles-text-search-renderer', 'ytd-search-pyv-renderer',
    'ytd-display-ad-renderer', 'ytd-action-companion-ad-renderer',
    'ytd-statement-banner-renderer', 'ytd-banner-promo-renderer',
    'ytd-shopping-companion-ad-renderer', 'ytd-companion-slot-renderer',
    'ytd-merch-shelf-renderer', 'ytm-companion-ad-renderer',
    // vistos en vivo 2026-11
    'ytd-ticket-shelf-renderer', 'ytd-player-legacy-desktop-watch-ads-renderer',
    'ytd-ads-engagement-panel-content-renderer', 'ytd-brand-video-singleton-renderer',
    'ytd-brand-video-shelf-renderer', 'ytd-video-masthead-ad-v3-renderer',
    'ytd-primetime-promo-renderer', 'ytm-promoted-sparkles-web-renderer',
  ];

  const AD_TAG_SELECTOR = AD_TAG_SELECTOR_BUILD();
  function AD_TAG_SELECTOR_BUILD() { return AD_TAGS.join(','); }
  const AD_TAG_SET = new Set(AD_TAGS.map(t => t.toUpperCase()));

  const CSS = `
    #masthead-ad, #player-ads, #offer-module,
    ${AD_TAG_SELECTOR},
    ytd-rich-item-renderer:has(ytd-ad-slot-renderer),
    ytd-rich-section-renderer:has(ytd-statement-banner-renderer),
    ytd-rich-item-renderer:has(ad-badge-view-model),
    ytd-video-renderer:has(ad-badge-view-model),
    yt-lockup-view-model:has(ad-badge-view-model),
    ytd-reel-video-renderer:has(ytd-ad-slot-renderer),
    ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-ads"],
    .ytp-paid-content-overlay,
    .ytp-ad-overlay-container,
    .ytp-ad-image-overlay,
    .ytp-ad-text-overlay
    { display: none !important; }
  `;

  const STYLE_ID = 'shieldx-yt-css';

  function applyCSS() {
    const existing = document.getElementById(STYLE_ID);
    if (!ytEnabled) { if (existing) existing.remove(); return; }
    if (existing) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  applyCSS();

  // ── Poda de anuncios en los datos, antes de que se pinten ─────────────────
  // Dos tipos de poda, ambas profundas (get_watch incrusta el playerResponse a
  // niveles que cambian):
  //  a) Claves del reproductor: adPlacements, playerAds... se borran. adSlots se
  //     deja como lista VACIA: medido en vivo (2026-11, 12 navegaciones por
  //     variante) es lo que menos tarda en arrancar el video y no deja ver ni un
  //     fotograma de anuncio. Tras quitar el anuncio YouTube impone una espera
  //     desde el servidor (NextRequestPolicy.backoff en SABR, firmada): ponerla
  //     a 0 en el cliente solo provoca decenas de reintentos rechazados.
  //  b) Elementos de feed/busqueda/panel cuya unica razon de ser es un anuncio
  //     (adSlotRenderer, promotedSparkles..., ticketShelf...): se sacan de su
  //     lista, asi ni se pintan ni cuentan como impresion. El CSS de arriba
  //     sigue como red por si cambia el nombre de un renderer.
  const AD_KEYS = ['adPlacements', 'adSlots', 'playerAds', 'adBreakHeartbeatParams'];
  const AD_RENDERERS = new Set([
    'adSlotRenderer', 'promotedSparklesWebRenderer', 'promotedSparklesTextSearchRenderer',
    'promotedVideoRenderer', 'compactPromotedVideoRenderer', 'searchPyvRenderer',
    'displayAdRenderer', 'inFeedAdLayoutRenderer', 'statementBannerRenderer',
    'bannerPromoRenderer', 'actionCompanionAdRenderer', 'companionSlotRenderer',
    'merchandiseShelfRenderer', 'ticketShelfRenderer', 'brandVideoSingletonRenderer',
    'brandVideoShelfRenderer', 'adsEngagementPanelContentRenderer',
    'playerLegacyDesktopWatchAdsRenderer',
  ]);

  // ¿Este elemento de una lista es solo un envoltorio de anuncio?
  function isAdItem(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    for (const k in item) {
      if (AD_RENDERERS.has(k)) return true;
      // Shorts patrocinados: { command: { reelWatchEndpoint: { adClientParams: { isAd } } } }
      if (k === 'command') {
        const r = item[k] && item[k].reelWatchEndpoint;
        if (r && r.adClientParams && r.adClientParams.isAd) return true;
      }
      const v = item[k];
      // richItemRenderer / richSectionRenderer / reelItem... -> { content: { adSlotRenderer } }
      if (v && typeof v === 'object' && v.content && typeof v.content === 'object') {
        for (const c in v.content) if (AD_RENDERERS.has(c)) return true;
      }
    }
    return false;
  }

  // ── Pases de previsualizacion (segunda opcion) ───────────────────────────
  // Las miniaturas que se previsualizan traen un parametro firmado para SU
  // video ("YAHI…") que tambien da el flujo sin anuncios. Solo se guarda el que
  // YouTube ya manda en portada, busqueda y canales. NO se buscan: probado el
  // 2026-12-28, unas decenas de busquedas seguidas y Google corta la conexion
  // ("Sorry...", 403) por robot.
  const pases = new Map();                 // videoId -> parametro
  function apuntarPase(ep) {
    const w = ep && ep.watchEndpoint;
    if (!w || typeof w.videoId !== 'string' || !/^YAHI/.test(w.playerParams || '')) return;
    if (pases.size > 1500) pases.clear();
    pases.set(w.videoId, w.playerParams);
  }

  function stripAds(node, depth, emptySlots) {
    depth = depth || 0;
    if (!node || typeof node !== 'object' || depth > 40) return false;
    let changed = false;
    try {
      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
          if (isAdItem(node[i])) { node.splice(i, 1); changed = true; }
        }
      } else {
        for (const k of AD_KEYS) {
          if (!(k in node)) continue;
          if (k === 'adSlots' && emptySlots) {
            if (Array.isArray(node[k]) && node[k].length) { node[k] = []; changed = true; }
          } else { delete node[k]; changed = true; }
        }
      }
      for (const key in node) {
        const v = node[key];
        if (key === 'inlinePlaybackEndpoint') apuntarPase(v);
        if (v && typeof v === 'object' && stripAds(v, depth + 1, emptySlots)) changed = true;
      }
    } catch (_) { /* objeto sellado: se deja tal cual */ }
    return changed;
  }

  let frioListo = null;                    // datos de la previsualizacion, si ya llegaron
  let frioEspera = null;                   // datos de la pagina, si llegaron ellos antes
  function limpiarInicial(nombre, v) {
    const frio = nombre === 'ytInitialPlayerResponse' && v && Array.isArray(v.adSlots) && v.adSlots.length &&
      v.videoDetails;
    stripAds(v);
    if (!frio) return;
    if (frioListo && frioListo.videoDetails.videoId === v.videoDetails.videoId) cambiarFlujo(v, frioListo);
    else frioEspera = v;
  }

  // 1) Primera carga: ytInitialPlayerResponse (video) e ytInitialData (feed,
  //    busqueda, columna del video) los asigna un script inline.
  for (const name of ['ytInitialPlayerResponse', 'ytInitialData']) {
    try {
      let stored = window[name];
      Object.defineProperty(window, name, {
        configurable: true,
        get() { return stored; },
        set(v) { if (ytEnabled) limpiarInicial(name, v); stored = v; }
      });
      if (stored && ytEnabled) limpiarInicial(name, stored);
    } catch (_) { /* si no se puede, quedan el CSS y el salto como respaldo */ }
  }

  // 2) Lo demas llega por fetch: get_watch/player (navegacion entre videos),
  //    reel (Shorts), browse (portada, canales, continuaciones del feed),
  //    search y next (columna lateral, comentarios).
  //    Cualquier fallo -> respuesta original intacta; jamas se bloquea ni se
  //    retiene la peticion (leccion de v10). /player/ad_break NO casa con este
  //    patron y se deja pasar a proposito (bloquearlo es detectable).
  const DATA_ENDPOINT =
    /\/youtubei\/v1\/(player|get_watch|next|browse|search|reel\/reel_watch_sequence|reel\/reel_item_watch)(\?|$)/;
  const nativeFetch = window.fetch;

  // ── El flujo de video sin anuncios ────────────────────────────────────────
  // Medido 2026-12-28. El servidor manda dos clases de anuncio:
  //  - adPlacements: quitarlo no cuesta nada, el video arranca igual.
  //  - adSlots: si se quita, el flujo de video viene con 5-13 s de castigo.
  // El reproductor de previsualizacion (el de las miniaturas) recibe un flujo
  // sin anuncios ni castigo. Se pide marcando la peticion como tal:
  //   "eAFgAQ" vale para cualquier video y contesta en ~85 ms.
  // Asi que:
  //  1. La peticion ORIGINAL sale siempre, intacta y sin esperar a nada.
  //  2. En paralelo se pide el flujo de previsualizacion, que llega antes.
  //  3. Si la original trae adSlots, se le cambia SOLO el flujo de video.
  // Controles, tarjetas, sonido, historial y subtitulos son los del video
  // normal, y si algo falla la original ya esta en la mano. Los directos van
  // igual (su previsualizacion trae el mismo retroceso de 12 h).
  const MARCA_PREVIA = 'eAFgAQ';

  async function pedirFlujo(contexto, peticion, cabeceras) {
    const v = peticion.videoId;
    for (const marca of [MARCA_PREVIA, pases.get(v)]) {
      if (!marca) continue;
      const resp = await nativeFetch.call(window, '/youtubei/v1/player?prettyPrint=false', {
        method: 'POST', credentials: 'include', headers: cabeceras || { 'content-type': 'application/json' },
        body: JSON.stringify(Object.assign({ context: contexto }, peticion, { params: marca })) });
      const d = resp.ok ? await resp.json() : null;
      if (d && d.playabilityStatus && d.playabilityStatus.status === 'OK' && d.streamingData &&
          !conAnuncioEnFlujo(d) && d.videoDetails && d.videoDetails.videoId === v) return d;
    }
    return null;
  }

  // El cuerpo va comprimido (gzip) desde 2026-12.
  async function leerCuerpo(req) {
    const bytes = new Uint8Array(await req.clone().arrayBuffer());
    let texto;
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      texto = await new Response(new Blob([bytes]).stream()
        .pipeThrough(new DecompressionStream('gzip'))).text();
    } else texto = new TextDecoder().decode(bytes);
    return JSON.parse(texto);
  }

  // Datos del reproductor dentro de la respuesta, esten donde esten.
  function reproductores(o, n, lista) {
    if (!o || typeof o !== 'object' || n > 8) return lista;
    if (o.playabilityStatus && (o.videoDetails || o.playerConfig || o.streamingData)) { lista.push(o); return lista; }
    for (const k in o) reproductores(o[k], n + 1, lista);
    return lista;
  }

  function comoRespuesta(datos, resp) {
    return new Response(JSON.stringify(datos), {
      status: resp.status, statusText: resp.statusText, headers: resp.headers });
  }

  // Datos del reproductor de la previsualizacion, o null.
  async function pedirPrevia(req) {
    const datos = await leerCuerpo(req);
    const pr = datos.playerRequest || datos;
    const c = pr.playbackContext && pr.playbackContext.contentPlaybackContext;
    const cliente = datos.context && datos.context.client;
    if (!c || !cliente || cliente.clientName !== 'WEB') return null;     // solo la web normal
    if (typeof pr.videoId !== 'string' || pr.params) return null;        // ya trae los suyos
    if (/^\/shorts\//.test(c.currentUrl || '')) return null;
    const cab = new Headers(req.headers);
    cab.delete('content-encoding');
    return pedirFlujo(datos.context, pr, cab);
  }

  function conAnuncioEnFlujo(r) { return Array.isArray(r.adSlots) && r.adSlots.length > 0; }
  function esDirecto(r) {
    const v = r.videoDetails || {};
    return !!(v.isLive || v.isUpcoming || v.isPostLiveDvr || (r.playabilityStatus && r.playabilityStatus.liveStreamability));
  }

  // Cambia el flujo de video (y su configuracion firmada, que va con el).
  function cambiarFlujo(r, previa) {
    const de = previa.playerConfig && previa.playerConfig.mediaCommonConfig;
    const a = r.playerConfig && r.playerConfig.mediaCommonConfig;
    if (!de || !de.mediaUstreamerRequestConfig || !a) return false;
    if ((previa.streamingData.adaptiveFormats || []).length <
        (r.streamingData && r.streamingData.adaptiveFormats || []).length * 0.7) return false;
    r.streamingData = previa.streamingData;
    a.mediaUstreamerRequestConfig = de.mediaUstreamerRequestConfig;
    return true;
  }

  // Video al que YouTube esta navegando ahora mismo.
  let destino = null;                      // { v, href, t }

  // Carga completa: los datos vienen dentro de la pagina y un script suyo los
  // lee ~100 ms despues de llegar. Por eso el flujo limpio se pide antes, en
  // cuanto la pagina da su contexto (la cabecera llega bastante antes que los
  // datos). Si aun asi no llega a tiempo, el video arranca igual, con la espera.
  async function arranqueEnFrio() {
    if (location.hostname !== 'www.youtube.com' || location.pathname !== '/watch') return;
    const v = new URL(location.href).searchParams.get('v');
    if (!v) return;
    let contexto = null, sts = 0;
    for (let i = 0; i < 400; i++) {
      try { contexto = window.ytcfg.get('INNERTUBE_CONTEXT'); sts = window.ytcfg.get('STS'); } catch (_) {}
      if ((contexto && sts) || document.readyState === 'complete') break;
      await new Promise(r => setTimeout(r, 8));
    }
    if (!contexto || !sts || !ytEnabled || contexto.client.clientName !== 'WEB') return;
    const p = await pedirFlujo(contexto, { videoId: v, racyCheckOk: false, contentCheckOk: false,
      playbackContext: { contentPlaybackContext: { currentUrl: location.pathname + location.search,
        html5Preference: 'HTML5_PREF_WANTS', signatureTimestamp: sts } } });
    if (!p) return;
    frioListo = p;
    if (frioEspera && frioEspera.videoDetails.videoId === v) cambiarFlujo(frioEspera, p);
  }
  Promise.resolve().then(arranqueEnFrio).catch(() => {});

  async function podar(resp, previa) {
    if (!resp || !resp.ok) return resp;
    try {
      const datos = JSON.parse(await resp.clone().text());
      const lista = previa ? reproductores(datos, 0, []) : [];
      const r = lista.find(conAnuncioEnFlujo);
      let cambio = false;
      if (r) {
        const p = await Promise.race([previa, new Promise(ok => setTimeout(ok, 2500))]);
        const mismo = p && r.videoDetails && p.videoDetails.videoId === r.videoDetails.videoId;
        cambio = !!mismo && cambiarFlujo(r, p);
        // Un directo sin flujo limpio se deja tal cual lo manda YouTube.
        if (!cambio && esDirecto(r)) return resp;
        // Sin flujo limpio: una carga completa arranca antes que el castigo.
        if (!cambio && destino && r.videoDetails && destino.v === r.videoDetails.videoId &&
            Date.now() - destino.t < 15000) {
          const u = new URL(destino.href, location.href);
          destino = null;
          if (location.href === u.href) location.reload(); else location.assign(u.href);
        }
      }
      if (!stripAds(datos, 0, true) && !cambio) return resp;
      return comoRespuesta(datos, resp);
    } catch (_) { return resp; }
  }

  const VIDEO_ENDPOINT = /\/youtubei\/v1\/(player|get_watch)(\?|$)/;

  // Proxy y no una funcion: para la pagina sigue siendo el fetch nativo.
  window.fetch = new Proxy(nativeFetch, {
    apply(nativo, self, args) {
      const pedir = () => Reflect.apply(nativo, self, args);
      if (!ytEnabled) return pedir();
      let url = '';
      try {
        const i = args[0];
        url = typeof i === 'string' ? i : (i instanceof Request ? i.url : String(i || ''));
      } catch (_) { return pedir(); }
      if (!DATA_ENDPOINT.test(url)) return pedir();
      if (!VIDEO_ENDPOINT.test(url) || location.hostname !== 'www.youtube.com' ||
          location.pathname.startsWith('/embed/')) return pedir().then(r => podar(r, null));
      let copia = null;
      try { copia = new Request(args[0] instanceof Request ? args[0].clone() : args[0], args[1]); } catch (_) {}
      const original = pedir();
      const previa = copia ? pedirPrevia(copia).catch(() => null) : Promise.resolve(null);
      return original.then(r => podar(r, previa));
    }
  });

  // ── Salto activo (respaldo, y unico recurso contra anuncios cosidos) ──────
  let savedMuted = false;
  let savedRate  = 1;
  let wasInAd    = false;

  const SKIP_SELECTOR = [
    '#ytp-skip-ad button',
    '.ytp-skip-ad-button',
    '.ytp-ad-skip-button-modern .ytp-ad-skip-button-slot',
    '.ytp-ad-skip-button',
    'button.ytp-ad-skip-button-modern',
    '.ytp-ad-skip-button-text',
    '[class*="ytp-ad-skip"]',
    '[class*="ytp-skip-ad"]',
  ].join(',');

  function visible(el) {
    return !!el && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  }

  // La UNICA fuente fiable de "hay anuncio" es la clase del propio reproductor.
  // Detectar por presencia de nodos .ytp-ad-* se quedaba pegado: esos nodos
  // persisten ocultos al acabar el anuncio, inAd nunca volvia a false y el 16x
  // se aplicaba al video de verdad.
  function adIsShowing() {
    const p = document.getElementById('movie_player');
    return !!p && (p.classList.contains('ad-showing') ||
                   p.classList.contains('ad-interrupting'));
  }

  // Salvaguarda para el salto: durante el anuncio, getDuration() del
  // reproductor da la duracion del video REAL y el <video> la del anuncio
  // (medido: 375 frente a 95). Si coinciden, ese <video> ya es el contenido y
  // jamas se le salta al final, aunque la clase ad-showing siga pegada.
  function adVideoIsNotContent(video) {
    const d = video.duration;
    if (!isFinite(d) || d <= 0.5) return false;
    try {
      const p = document.getElementById('movie_player');
      const real = p && typeof p.getDuration === 'function' ? p.getDuration() : 0;
      return real > 0 && Math.abs(real - d) > 1;
    } catch (_) { return false; }
  }

  function skipAd() {
    if (!ytEnabled) return;

    const inAd = adIsShowing();
    const video = inAd || wasInAd
      ? document.querySelector('video.html5-main-video')
      : null;

    if (inAd && video) {
      if (!wasInAd) {
        savedMuted = video.muted;
        // Si el estado se reseteo a mitad de anuncio (cambio de URL), aqui se
        // capturaria el 16 de nuestro propio acelerado como "velocidad del
        // usuario". Ninguna velocidad legitima pasa de 2.
        const r = video.playbackRate || 1;
        savedRate  = r > 2 ? 1 : r;
        wasInAd    = true;
      }

      const skipBtn = document.querySelector(SKIP_SELECTOR);
      if (visible(skipBtn)) { skipBtn.click(); return; }

      // Sin boton (desde 2026-11 los anuncios vienen en tandas de 2 de hasta
      // ~3 min, sin "Saltar" ni interfaz): silenciar, acelerar y llevar el
      // anuncio a su final. Medido en vivo: el 16x real se queda en ~10x por el
      // bufer (35 s por tanda); saltando al final, <3 s. Tras el anuncio YouTube
      // impone unos segundos en negro (ad-display-override): eso es del
      // servidor y no se toca.
      video.muted = true;
      if (video.playbackRate !== 16) video.playbackRate = 16;
      if (adVideoIsNotContent(video) && video.currentTime < video.duration - 0.3) {
        video.currentTime = video.duration - 0.1;
      }
      return;
    }

    if (!inAd && wasInAd) {
      wasInAd = false;
      if (video) {
        video.muted        = savedMuted;
        video.playbackRate = savedRate || 1;
        if (video.paused && video.readyState >= 2) video.play().catch(() => {});
      }
    }

    const close = document.querySelector(
      '.ytp-ad-overlay-close-button, .ytp-ad-overlay-close'
    );
    if (visible(close)) close.click();
  }

  // ── Aviso "el reproductor se bloqueará" ───────────────────────────────────
  // YouTube detecta el bloqueo y planta un diálogo modal que pausa el vídeo
  // (medido en vivo 2026-07: ytd-enforcement-message-view-model dentro de un
  // tp-yt-paper-dialog, con backdrop; el <video> conserva su src y readyState 4,
  // así que solo está pausado).
  //
  // Se retira el diálogo y se reanuda lo que el usuario había puesto. NO se
  // pulsa ninguno de sus botones —ni "Permitir anuncios" ni "Probar Premium"—:
  // esas son decisiones suyas, igual que con los banners de cookies.
  // Solo SU mensaje. yt-playability-error-supported-renderers a secas es tambien
  // el "Video no disponible", el de edad o el de pais: borrarlo dejaba el
  // reproductor en negro sin explicar nada.
  const ENFORCE_SELECTOR = 'ytd-enforcement-message-view-model';

  // Quitar el diálogo no basta: YouTube deja el vídeo pausado (verificado en
  // vivo: readyState 4 y 36 s ya en buffer, pero paused). Hay que reanudarlo
  // durante unos segundos — y dejar de insistir en cuanto el usuario toque
  // algo, para no pelearse con su propia pausa.
  let avisoRetiradoEn = 0;
  let ultimoGestoUsuario = 0;

  for (const t of ['pointerdown', 'keydown']) {
    window.addEventListener(t, (e) => {
      if (e.isTrusted) ultimoGestoUsuario = Date.now();
    }, true);
  }

  function clearEnforcement() {
    if (!ytEnabled) return;

    let aviso = null;
    try { aviso = document.querySelector(ENFORCE_SELECTOR); } catch (_) {}

    if (aviso) {
      const dialogo = aviso.closest('tp-yt-paper-dialog') ||
        aviso.closest('yt-playability-error-supported-renderers') || aviso;
      try { dialogo.remove(); } catch (_) {}
      for (const b of document.querySelectorAll('tp-yt-iron-overlay-backdrop')) {
        try { b.remove(); } catch (_) {}
      }
      // El modal deja el scroll bloqueado en <html>.
      try {
        document.documentElement.style.removeProperty('overflow');
        if (document.body) document.body.style.removeProperty('overflow');
      } catch (_) {}
      avisoRetiradoEn = Date.now();
    }

    if (!avisoRetiradoEn) return;
    const desde = Date.now() - avisoRetiradoEn;
    if (desde > 10000) { avisoRetiradoEn = 0; return; }
    // Si el usuario ha tocado algo después del aviso, manda él. El >= importa:
    // con gesto y aviso en el mismo milisegundo, gana el usuario.
    if (ultimoGestoUsuario >= avisoRetiradoEn) { avisoRetiradoEn = 0; return; }

    const video = document.querySelector('video.html5-main-video') ||
                  document.querySelector('video');
    if (video && video.paused && video.readyState >= 2 && !adIsShowing()) {
      video.play().catch(() => {});
    }
  }

  // ── Limpieza de nodos de anuncio ──────────────────────────────────────────
  function removeAdNodes(root) {
    if (!ytEnabled || !root || !root.querySelectorAll) return;
    let nodes;
    try { nodes = root.querySelectorAll(AD_TAG_SELECTOR); } catch (_) { return; }
    for (const n of nodes) {
      const holder = n.closest('ytd-rich-item-renderer') || n;
      try { holder.remove(); } catch (_) {}
    }
  }

  // Las mutaciones se agrupan en un solo barrido por frame, y solo sobre los
  // subarboles que acaban de aparecer.
  let pending = false;
  let dirty   = [];

  function schedule(root) {
    if (!ytEnabled) return;
    if (!root || root === document.documentElement) dirty = null;
    else if (dirty !== null) dirty.push(root);
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      const roots = dirty;
      dirty = [];
      if (roots === null) removeAdNodes(document.documentElement);
      else for (const r of roots) removeAdNodes(r);
    });
  }

  new MutationObserver(mutations => {
    if (!ytEnabled) return;
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (AD_TAG_SET.has(node.nodeName)) {
          const holder = node.closest && node.closest('ytd-rich-item-renderer');
          try { (holder || node).remove(); } catch (_) {}
        } else if (node.firstElementChild) {
          schedule(node);
        }
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });

  window.addEventListener('yt-navigate-start', (e) => {
    const d = e.detail || {};
    destino = null;
    if (!ytEnabled || d.pageType !== 'watch' || typeof d.url !== 'string') return;
    try {
      const u = new URL(d.url, location.href);
      const v = u.searchParams.get('v');
      if (v) destino = { v, href: u.href, t: Date.now() };
    } catch (_) {}
  }, true);

  // ── Calidad ───────────────────────────────────────────────────────────────
  // YouTube recuerda la ultima calidad elegida y la usa aunque el reproductor
  // ocupe 2700 px: se ve borroso con 4K disponible. Se pide la que llena el
  // reproductor (contando el zoom de Windows) y como minimo 1080p. Solo se
  // sube, nunca se baja; si eliges tu una calidad en el menu, manda la tuya; y
  // si la red no da (dos parones), se devuelve a automatico.
  const ALTURAS = { highres: 4320, hd2880: 2880, hd2160: 2160, hd1440: 1440, hd1080: 1080,
                    hd720: 720, large: 480, medium: 360, small: 240, tiny: 144 };
  const CLAVE_CALIDAD = 'yt-player-quality';
  let calidadManual = false, calidadVideo = '', calidadPuesta = 0, parones = 0, calidadHora = 0;

  function calidadActiva() {
    return ytEnabled && !calidadManual &&
      document.documentElement.getAttribute('data-shieldx-ytq') !== '0';
  }

  window.addEventListener('click', (e) => {
    if (!e.isTrusted || !e.target || !e.target.closest) return;
    const op = e.target.closest('.ytp-quality-menu .ytp-menuitem');
    if (op) calidadManual = true;
  }, true);

  document.addEventListener('waiting', (e) => {
    // Los parones de los primeros segundos o al saltar en el video son normales.
    const v = e.target;
    if (!calidadPuesta || !v || v.seeking || Date.now() - calidadHora < 5000) return;
    if (++parones < 2) return;
    try { document.getElementById('movie_player').setPlaybackQualityRange('auto', 'auto'); } catch (_) {}
    calidadPuesta = Infinity;              // en este video ya no se insiste
  }, true);

  function elegirCalidad(niveles, alto) {
    const hs = niveles.map(n => ALTURAS[n]).filter(Boolean).sort((a, b) => a - b);
    if (!hs.length) return 0;
    const meta = Math.max(1080, alto * 0.9);
    return hs.find(h => h >= meta) || hs[hs.length - 1];
  }

  function ajustarCalidad() {
    if (!calidadActiva() || location.pathname !== '/watch' || adIsShowing()) return;
    const p = document.getElementById('movie_player');
    if (!p || typeof p.setPlaybackQualityRange !== 'function' || typeof p.getAvailableQualityLevels !== 'function') return;
    const info = (p.getVideoData && p.getVideoData()) || {};
    if (info.isLive) return;                                // un directo se queda en automatico
    const id = info.video_id || '';
    if (id !== calidadVideo) { calidadVideo = id; calidadPuesta = 0; parones = 0; }
    if (p.getPlayerState() !== 1) return;
    const red = navigator.connection || {};
    if (red.saveData) return;
    let alto = p.clientHeight * (window.devicePixelRatio || 1);
    if (red.downlink && red.downlink < 8) alto = 1080;     // red justa: no pasar de 1080p
    const h = elegirCalidad(p.getAvailableQualityLevels() || [], alto);
    if (!h || h <= calidadPuesta) return;
    calidadPuesta = h;
    if ((ALTURAS[p.getPlaybackQuality()] || 0) >= h) return;
    const nombre = Object.keys(ALTURAS).find(k => ALTURAS[k] === h);
    // La preferencia guardada es TUYA: se deja como estaba.
    let antes = null;
    try { antes = localStorage.getItem(CLAVE_CALIDAD); } catch (_) {}
    calidadHora = Date.now();
    p.setPlaybackQualityRange(nombre, nombre);
    try {
      if (antes === null) localStorage.removeItem(CLAVE_CALIDAD);
      else localStorage.setItem(CLAVE_CALIDAD, antes);
    } catch (_) {}
  }

  // ── Arranque ──────────────────────────────────────────────────────────────
  function start() {
    removeAdNodes(document.documentElement);
    setInterval(() => { skipAd(); clearEnforcement(); }, 200);
    setInterval(() => { try { ajustarCalidad(); } catch (_) {} }, 700);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }

  // YouTube navega sin recargar: reiniciar el estado en cada video.
  window.addEventListener('yt-navigate-finish', () => {
    wasInAd = false;
    schedule();
  });

  let lastUrl = location.href;
  setInterval(() => {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    wasInAd = false;
    schedule();
  }, 500);
})();
