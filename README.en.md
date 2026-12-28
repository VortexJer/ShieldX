<p align="center"><img src="docs/img/logo.svg" width="112" alt=""></p>
<h1 align="center">ShieldX</h1>
<p align="center">Removes ads, cookie notices, pop-up traps and downloads you never asked for.<br>For Chrome, Edge, Brave and Opera. The interface is in Spanish.</p>
<p align="center"><a href="#install"><b>Install</b></a> · <a href="README.md">Español</a></p>

<p align="center"><img src="docs/img/portada.webp" alt="The four-piece ShieldX shield pushing pop-up windows away"></p>

## Before and after

The newspaper is made up; the extension doing the cleaning is real.

<p align="center"><img src="docs/img/antes-despues.gif" alt="A page covered by ads and a cookie notice becomes clean"></p>

## What it removes

| | |
|---|---|
| **Ads and trackers** | 448 network rules, plus the empty gaps they leave and sponsored search results |
| **YouTube ads** | In videos and live streams, leaving controls, captions and history alone |
| **Cookie notices** | Hidden, without accepting or rejecting anything for you |
| **Pop-ups and forced redirects** | A click only opens what you clicked |
| **Unrequested downloads** | Stopped until you allow them |
| **Anti-adblock walls** | Removes the layer and gives scrolling back |
| **Link tracking** | `utm_*`, `gclid`, `fbclid` and the like |
| **Anything you point at** | `Alt+Shift+X`, click it, and it stays gone on that site |

## The panel

Each piece of the shield is one defence. Click a piece and it turns off and drifts apart.

<p align="center"><img src="docs/img/panel.webp" width="736" alt="The panel in light and dark themes"></p>

## Install

1. **Code → Download ZIP** and unzip it somewhere permanent, or `git clone https://github.com/VortexJer/ShieldX.git`.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and pick the folder that contains `manifest.json`.
4. Reload the tabs you already had open.

If a site breaks, `Alt+Shift+S` turns ShieldX off there.

## What it does not do

It does not bypass paywalls, answer cookie notices for you, or touch your webmail.

## Privacy

No server, no account, no usage statistics. Everything is stored in your browser. On YouTube it makes one extra request, to YouTube itself, to get the ad-free stream.
