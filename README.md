<p align="center"><img src="docs/img/logo.svg" width="112" alt=""></p>
<h1 align="center">ShieldX</h1>
<p align="center">Quita anuncios, avisos de cookies, ventanas trampa y descargas que no has pedido.<br>Para Chrome, Edge, Brave y Opera.</p>
<p align="center">
  <a href="#instalación"><b>Instalar</b></a> ·
  <a href="docs/como-funciona.md">Cómo funciona</a> ·
  <a href="#si-algo-falla">Si algo falla</a> ·
  <a href="README.en.md">English</a>
</p>

<p align="center"><img src="docs/img/portada.webp" alt="El escudo de ShieldX, en cuatro piezas, apartando ventanas emergentes"></p>

## Antes y después

La misma página, sin ShieldX y con ShieldX. Es un periódico inventado, pero lo que se ve es la extensión funcionando.

<p align="center"><img src="docs/img/antes-despues.gif" alt="Una página tapada por anuncios y un aviso de cookies queda limpia"></p>

## Qué quita

| | |
|---|---|
| **Anuncios y rastreadores** | 448 reglas de red, más los huecos vacíos que dejan y los resultados patrocinados de los buscadores |
| **Anuncios de YouTube** | En vídeos y directos, sin tocar controles, subtítulos ni historial |
| **Avisos de cookies** | Se ocultan sin aceptar ni rechazar nada por ti |
| **Ventanas y saltos trampa** | Un clic solo abre lo que has pulsado |
| **Descargas sin permiso** | Se paran y te pregunta antes de dejarlas pasar |
| **Muros contra bloqueadores** | Quita la capa y te devuelve el scroll |
| **Rastreo en los enlaces** | `utm_*`, `gclid`, `fbclid` y similares |
| **Lo que tú señales** | `Alt+Mayús+X`, pulsas el elemento y no vuelve a salir en ese sitio |

## El panel

El escudo es el mando: cada pieza es una defensa. Púlsala y se apaga y se separa, así que de un vistazo sabes qué está protegiendo y qué no.

<p align="center"><img src="docs/img/panel.gif" width="368" alt="Las piezas del escudo se separan al apagar cada defensa"></p>

Tema claro y oscuro: sigue el del sistema o el que elijas.

<p align="center"><img src="docs/img/panel.webp" width="736" alt="El panel en tema claro y en tema oscuro"></p>

## Instalación

No está en la Chrome Web Store: se carga desde una carpeta.

1. Descarga el código con **Code → Download ZIP** y descomprímelo en una carpeta que no vayas a mover ni borrar. O usa Git:
   ```
   git clone https://github.com/VortexJer/ShieldX.git
   ```
2. Abre `chrome://extensions` (`edge://`, `brave://` u `opera://extensions`) y activa el **Modo de desarrollador**.
3. Pulsa **Cargar descomprimida** y elige la carpeta que tiene `manifest.json` dentro.
4. Recarga las pestañas que ya tenías abiertas.

**Actualizar:** `git pull` (o reemplaza el contenido de la carpeta con el ZIP nuevo), pulsa la flecha circular de ShieldX en `chrome://extensions` y recarga las pestañas. Tus ajustes se conservan.

Firefox, Safari y Chrome para Android no están soportados.

## Atajos

| | |
|---|---|
| `Alt+Mayús+P` | Abrir el panel |
| `Alt+Mayús+S` | Apagar o encender ShieldX en este sitio |
| `Alt+Mayús+X` | Señalar algo para ocultarlo |

Se cambian en `chrome://extensions/shortcuts`.

## Si algo falla

- **Una web se rompe.** `Alt+Mayús+S` la excluye. Si nos cuentas cuál en un *issue*, mejor.
- **Necesitas contestar al aviso de cookies.** Panel → Aviso de cookies → **Mostrar**.
- **YouTube tarda más de 5 segundos en arrancar, siempre.** Habrá cambiado algo; [así funciona esa parte](docs/como-funciona.md#youtube).
- **Cambias el código y no se nota.** Chrome tiene cargada otra copia: mira **Detalles → Cargada desde**.
- **Salen dos ShieldX en la lista.** Hay dos carpetas cargadas; quita una.

## Qué no hace

- No se salta muros de pago ni suscripciones.
- No responde a los avisos de cookies por ti.
- No toca los patrocinados de Google Maps.
- No actúa dentro de tu correo (Gmail, Outlook, Proton…): ocultar algo ahí sería esconderte un mensaje.
- No oculta el aviso de cookies donde la web no funciona hasta que respondes, como YouTube o Google.

## Privacidad

No hay servidor, ni cuenta, ni estadísticas de uso. Los contadores, los sitios excluidos y lo que ocultas se guardan en tu navegador, y puedes exportarlos a un fichero desde el panel.

En YouTube, ShieldX hace una petición extra a la propia YouTube para pedir el vídeo sin anuncios. No contacta con nadie más.

## Pruebas

```
node tests/run.js                 # 680 comprobaciones, sin dependencias
node dev/serve.mjs                # páginas de prueba, para las dos siguientes
python dev/e2e_cookies.py         # Chromium de verdad: cookies, cebos, Facebook, Instagram
python dev/e2e_descargas.py       # Chromium de verdad: qué descargas llegan y cuáles no
```

El logo y las imágenes de esta página se regeneran con los scripts de `dev/marca/`.
