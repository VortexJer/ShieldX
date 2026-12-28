# Cómo funciona ShieldX

Qué hace cada capa, por qué, y qué se deja en paz a propósito.

| Capa | Fichero | Cometido |
|---|---|---|
| Red | `rules/ads.json` | 448 reglas `declarativeNetRequest` contra dominios de anuncios y telemetría |
| Red | `rules/redirect.json` | 52 reglas contra redes de pop-under y redirección (PopAds, PropellerAds, ExoClick, Adsterra…), incluida la navegación principal |
| Red | `rules/cleanurl.json` | Limpia los parámetros de rastreo de las URLs al navegar (`utm_*`, `gclid`, `fbclid`, `msclkid`, `igshid`…) |
| Picker | `content.js` + menú contextual | «Ocultar elemento»: señala cualquier cosa de una página y ShieldX la oculta y la recuerda para ese sitio; restaurable desde el popup. Se sale con **Esc**, con **clic derecho** o con el botón **SALIR** del cartel |
| DOM | `content.js` | Oculta contenedores publicitarios, retira scripts de redes de anuncios, oculta banners de cookies (sin pulsar nada en nombre del usuario) y elimina las capas transparentes que roban el primer clic |
| Página | `guard.js` | Bloquea `window.open` y los saltos a otro dominio que no haya pedido el usuario |
| YouTube | `youtube.js` | Poda los anuncios en los datos antes de pintarse (reproductor, `get_watch`, Shorts, feed, búsqueda y columna lateral), oculta los renderers, y si alguno se cuela lo lleva a su final |
| Muros | `content.js` | Retira los muros de «desactiva tu bloqueador» y devuelve el scroll — sin pulsar nada suyo |
| Descargas | `background.js` | Pausa y pregunta cuando un fichero empieza a descargarse sin que lo hayas pedido |
| UI | `popup.html` · `popup.css` · `popup.js` | Interruptores, exclusión por sitio y contadores |

## Resultados patrocinados

Los buscadores rotan las clases de sus anuncios y cambian dónde los colocan
(Google ya no usa `#tads`: los intercala entre los resultados orgánicos). Por eso
no se detectan por clase sino por **la etiqueta visible** —«Resultados
patrocinados», «Sponsored», «Anuncio»—, que es lo único que no pueden quitar.

## Qué NO se toca nunca

Un bloqueador que se lleva por delante un botón o un panel de ajustes molesta
más que los anuncios. Las reglas que lo evitan, todas comprobadas navegando de
verdad:

- **Lo que abres tú.** Si acabas de hacer clic, lo que aparezca en el segundo
  siguiente es asunto tuyo: no se oculta. Y si trae interruptores por finalidad
  (un panel de preferencias), se respeta ya para siempre.
- **Ventanas que tardan en abrirse.** Una pasarela de pago o un inicio de
  sesión con Google abren su ventana *después* de hablar con el servidor. Si
  pulsaste un enlace o un botón de verdad, hay 5 segundos de margen; si sólo
  pulsaste algo que *parecía* un botón (un `<div>` con el cursor de mano), 1,5.
  Al pop-under no le sirve de nada: dispara en el mismo instante del clic y
  sigue limitado a una ventana por gesto.
- **El «play» de una web de streaming no es un botón.** Es un `<div>` enorme
  con cursor de mano encima del reproductor, y es la puerta de entrada del
  pop-under: si el elemento con cursor de mano contiene un vídeo, o pasa de un
  cuarto de la pantalla, no cuenta como intención de abrir nada.
- **Botones que no son `<button>`.** Media web moderna hace los botones con un
  `<div>`. Antes esos clics no contaban como intención y su ventana emergente
  —el `popup` de OAuth, el de configuración— salía bloqueada. Ahora también
  cuenta el control hecho a mano; la trampa clásica (el `cursor:pointer` puesto
  sobre una capa a pantalla completa o sobre el `body`) sigue sin contar.
- **Descargas que tardan o vienen de otro dominio.** Si pulsas algo que habla de
  descargar, el archivo tiene 30 minutos para llegar (5 si es un programa); con
  otro botón, 3 minutos. Se sabe de qué pestaña salió aunque venga de un CDN. En
  los sitios que excluyes no se vigila nada, y donde pulsas **Permitir** no se
  vuelve a preguntar, salvo por programas.
- **Pagos e inicios de sesión.** Las ventanas y saltos a PayPal, Stripe, Redsys,
  Cl@ve, Google, Apple, Microsoft… no se tratan como anuncios.
- **Descargas que pides.** El botón «Exportar» que crea un `<a download>` o un
  `blob:` al vuelo funciona; el pop-under que crea un `<a target="_blank">`
  hacia otro dominio, no.
- **Diálogos.** Un modal solo se toma por banner de cookies si menciona cookies
  de forma explícita **y** habla de aceptar, rechazar o configurar. Un modal de
  registro que enlaza la política de privacidad no cumple eso, y por eso ya no
  desaparece.
- **Un anuncio tiene algo que enseñar.** Los nombres de la lista ambigua
  (`.promo-banner`, `.ad-box`…) los usan también los avisos de la propia web.
  Un bloque que solo lleva una frase —«tu pedido se ha guardado», «revisa el
  número de tarjeta»— no se oculta salvo que traiga imagen, iframe o enlace, o
  tenga medidas de formato publicitario (300×250, 728×90…).
- **Dentro de un iframe no se oculta ningún banner.** El aviso de un CMP suele
  vivir en su propio iframe: vaciarlo desde dentro deja el iframe a pantalla
  completa pero en blanco, con el velo del sitio puesto y el scroll bloqueado —
  la página queda inservible, ni se lee ni se puede responder. Verificado así en
  `as.com`. Los banners solo se ocultan desde el marco superior, escondiendo el
  iframe entero; si desde ahí no se reconoce, se deja intacto a propósito.

Y si algún día quieres responder al aviso, el panel tiene **Aviso de cookies →
Mostrar**: lo devuelve a la página tal cual estaba. Hay sitios (Marca, sin ir
más lejos) donde el único acceso a «Configuración de cookies» vive dentro del
propio banner, así que ocultarlo dejaba sin salida.

## Clientes de correo

En Gmail, Outlook, Proton y cualquier host tipo `mail.*` o `webmail.*`, la capa
de ocultado **no entra nunca**. El cuerpo de un correo es HTML ajeno y
arbitrario: puede traer cualquier nombre de clase o cualquier imagen con
«banner» en la ruta, y ocultarlo significa esconderle correo al usuario. El
anti-redirección, las descargas vigiladas y la capa de red siguen funcionando
ahí con normalidad.

## YouTube

Tres capas, medidas contra el YouTube real:

1. **Poda de datos**: los anuncios se quitan del JSON antes de que YouTube lo
   pinte. En el reproductor (`ytInitialPlayerResponse`, `get_watch`, `player`,
   Shorts) se borran `adPlacements`/`playerAds` y `adSlots` se deja vacío; en
   feed, búsqueda y columna lateral (`ytInitialData`, `browse`, `search`,
   `next`) se sacan de su lista los elementos que solo son anuncio. **Jamás
   bloquea la petición**: ante cualquier error se entrega la respuesta
   original. `/player/ad_break` se deja pasar a propósito.
   Si la respuesta trae `adSlots`, quitarlos no basta: el servidor castiga el
   flujo de vídeo con 5-13 s de espera. Por eso, en paralelo a la petición
   original, se pide el flujo que YouTube da a la **previsualización** de las
   miniaturas (`params: "eAFgAQ"` en `/youtubei/v1/player`, ~85 ms), que viene
   sin anuncios y sin castigo, y se cambia **solo** el flujo de vídeo. Mismos
   formatos, mismo vídeo; controles, subtítulos, tarjetas e historial siguen
   siendo los de la respuesta original. Vale también para directos (conservan
   el retroceso). Medido el 2026-12-28: 1,4-2 s entre vídeos y ~2-3 s en una
   carga completa. Si la previsualización falla, el vídeo original se ve igual.
2. **Salto activo**: si aun así entra un anuncio, se pulsa «Saltar» si existe;
   si no (lo normal desde 2026-11), se silencia y se lleva a su final, con
   salvaguarda: si el `<video>` dura lo mismo que el vídeo real
   (`getDuration()` del reproductor), no se toca. La detección usa **solo** la
   clase del `#movie_player` (`ad-showing`): los nodos `.ytp-ad-*` persisten
   ocultos al terminar el anuncio.
3. **Cosmética y red**: los renderers de anuncio (también los nuevos
   `*-view-model` y la estantería de entradas) se eliminan del DOM y se cubren
   por CSS; las balizas de impresión (`/api/stats/ads`, `/pagead/`,
   `/ptracking`, `/pcs/activeview`) se bloquean en red.
4. **El aviso «el reproductor se bloqueará»**: YouTube detecta el bloqueo y
   planta un modal que pausa el vídeo (el `<video>` conserva su `src`: solo
   está pausado). Se retira el diálogo y se reanuda lo que estabas viendo,
   dejando de insistir en cuanto tocas algo — si la pausa la das tú, manda tu
   pausa. **No se pulsa ninguno de sus botones**: ni «Permitir anuncios» ni
   «Probar Premium». Esas son decisiones tuyas.

## Anti-redirección

La regla es que un clic sólo autoriza una ventana o un salto de dominio si cayó
sobre un enlace o botón de verdad y hace menos de un segundo. Un clic sobre el
fondo de la página o sobre el reproductor no autoriza nada: ese clic es
precisamente el que secuestran las webs de descarga y streaming.

Matiz honesto: `location.assign/replace/href` son inparcheables desde script
([Unforgeable], verificado en Chrome real), así que la redirección lanzada por
el script de primer nivel de la página no se puede interceptar ahí. Esa vía se
cubre bloqueando en red los dominios de las redes de redirección (incluido
`main_frame`) y retirando los `<meta http-equiv="refresh">` hacia otro dominio.

## Muros de «desactiva tu bloqueador»

No es lo mismo que un muro de pago: aquí no se pide dinero ni una cuenta, sólo
tapan el contenido hasta que apagues el bloqueador. Se retira la capa (y su
fondo oscuro) y se devuelve el scroll. **No se pulsa ningún botón suyo** ni se
finge que el bloqueador no está.

El listón es alto a propósito, y así se comprueba en las pruebas: tiene que
mencionar bloqueadores de anuncios **y** pedirte que lo desactives, ser corto
(un aviso, no un artículo que hable del tema) y además estar tapando la página
o haber dejado el scroll bloqueado. Un muro de pago, un banner de cookies o un
artículo sobre adblockers no cumplen eso y no se tocan. Se puede apagar desde
el panel.

## Cebos

Algunas webs ponen un elemento vacío con nombre de anuncio fuera de la pantalla
(`left:-1000px`) y miran si desaparece. ShieldX no lo oculta: no lo ve nadie, así
que no hay nada que quitar. Si más tarde se llena o entra en pantalla, se oculta
en la siguiente pasada.

## Guardián de descargas con auxiliar (opcional, Windows)

Si una página descarga algo que no pediste, ShieldX lo bloquea y te pregunta
dentro de la propia página (Permitir / Cancelar y borrar; agrupa varias).
Con el auxiliar `guard/` instalado, además el archivo **nunca existe legible en
disco** mientras decides:

- `guard/vfs.py` monta `Descargas\ShieldX-temp` como carpeta virtual con
  [WinFsp](https://github.com/winfsp/winfsp) + `winfspy` (Python 3.11). Chrome
  descarga ahí y cada trozo se guarda ya desordenado.
- Al terminar, `guard/host.py` lo lleva a una cuarentena fuera de Descargas.
  Permitir lo restaura con su nombre real; Cancelar y borrar lo elimina.
- La extensión habla con el auxiliar por *native messaging* (`com.shieldx.guard`,
  registrado en `HKCU\Software\Google\Chrome\NativeMessagingHosts`).
- Pruebas: `python guard/tests/test_host.py` y `python guard/tests/test_vfs.py`.

Sin el auxiliar, la extensión sigue bloqueando y preguntando, pero no puede
desordenar el archivo.

## Detalles que conviene saber

No toca los resultados patrocinados de **Google Maps**. Sus fichas no usan
la estructura de los resultados de búsqueda, y para ocultarlas habría que
adivinar el contenedor: si se falla, desaparece la lista entera. Preferimos
dejar un par de hoteles patrocinados a riesgo de romperle el mapa a nadie.

Y al **pausar** se restaura lo que estaba oculto, pero no vuelve lo que se
eliminó del documento (scripts de redes publicitarias, imágenes de banner,
capas que robaban el clic). Para eso hace falta recargar.
