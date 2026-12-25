# Real Life – README

Guida all'installazione e all'avvio del gioco **Real Life** (MapLibre 3D + three.js + multiplayer WebSocket).

---

## 1. Prerequisiti

- **Node.js** 18 LTS o superiore (consigliata 20 LTS) – <https://nodejs.org>
- **npm** (incluso con Node.js)
- Browser moderno con **WebGL2** (Chrome, Edge, Firefox, Safari recenti)
- Connessione a Internet (tile e DEM online: \`tiles.openfreemap.org\`, \`s3.amazonaws.com\`)

Verifica:

\`\`\`bash
node -v
npm -v
\`\`\`

---

## 2. Installazione delle dipendenze

### 2.1 Inizializza il progetto (solo la prima volta)

\`\`\`bash
npm init -y
\`\`\`

### 2.2 Installa i pacchetti necessari

\`\`\`bash
npm install express ws maplibre-gl@5 three
\`\`\`

- \`express\` – server HTTP per i file statici
- \`ws\` – server WebSocket per il multiplayer
- \`maplibre-gl\` – mappa 3D (servita da \`/vendor\`)
- \`three\` – modelli 3D (serviti da \`/three\`)

### 2.3 (Opzionale) Tunnel Cloudflare per giocare su Internet

\`\`\`bash
npm install cloudflared
\`\`\`

### 2.4 Struttura attesa

\`\`\`
node_modules/
  maplibre-gl/dist/maplibre-gl.js
  maplibre-gl/dist/maplibre-gl.css
  maplibre-gl/dist/maplibre-gl-worker.mjs   ← se manca, vedi §6
  three/build/three.module.js
public/
  index.html
  game.js
server.js
package.json
\`\`\`

> \`index.html\` e \`game.js\` devono stare in \`public/\`, perché \`server.js\` serve solo quella cartella.

---

## 3. Avvio in LAN (rete di casa)

\`\`\`bash
node server.js
\`\`\`

Output tipico:

\`\`\`
Real Life su http://localhost:3000
Rete di casa:   http://192.168.1.42:3000
\`\`\`

- Stesso PC: <http://localhost:3000>
- Altri dispositivi sulla stessa Wi-Fi: \`http://<IP-del-PC>:3000\`

**Se non si connette:**

- Windows: Firewall di Windows Defender → Consenti app → aggiungi \`node.exe\`
- macOS: Sicurezza e Privacy → Firewall → consenti \`node\`
- Linux: \`sudo ufw allow 3000/tcp\`
- Telefono e PC devono essere sulla stessa sottorete

> I sensori del telefono (inclinazione) funzionano solo in HTTPS. In LAN via \`http://\` il browser li blocca: usa il tunnel Cloudflare (§4).

---

## 4. Avvio su Internet (tunnel Cloudflare)

\`\`\`bash
node server.js -internet
\`\`\`

Output:

\`\`\`
Internet:       https://xxxx-yyyy-zzzz.trycloudflare.com
\`\`\`

Condividi quel link \`https://…trycloudflare.com\` con gli amici. Nessuna apertura di porte sul router, nessun IP statico, nessun certificato.

Note:

- Il link cambia a ogni riavvio.
- \`Ctrl+C\` chiude server e tunnel insieme.
- Con il tunnel attivo i sensori del telefono funzionano (HTTPS).

---

## 5. Comandi in gioco

| Azione | Tasto predefinito |
|---|---|
| Muoversi | \`W\` \`A\` \`S\` \`D\` o frecce |
| Sprint (a piedi) | \`Shift\` |
| Sali/scendi dal veicolo | \`F\` |
| Sali/scendi di quota (aereo/elicottero) | \`Spazio\` / \`C\` |
| Apri/chiudi chat | \`F1\` |
| Scrivi in chat (chat aperta) | \`Invio\` |
| Zoom | \`+\` / \`-\` |
| Teletrasporto: Milano / Valdilana / Como | \`1\` / \`2\` / \`3\` |
| Menu | \`Esc\` |
| Guardarsi intorno col mouse | Clic sulla mappa (pointer lock) |

- **Telefono/tablet**: joystick a sinistra, pulsanti azione a destra, trascina sulla mappa per guardarti intorno, due dita per lo zoom. Sensori di inclinazione dal menu → Controlli.
- **Controller**: levetta sinistra muove, destra guarda, \`A\` sale/scende, \`X\` sprint, \`RB\`/\`LB\` quota, \`Y\` chat, \`Start\` menu.

Tutti i tasti sono rimappabili dal menu → Tastiera. Le impostazioni sono salvate in \`localStorage\`.

---

## 6. Risoluzione dei problemi

### Schermo blu / mappa che non appare

1. F12 → Console: cerca \`maplibregl is not defined\`, \`404\`, \`WebGL\`, \`Failed to fetch\`.
2. F12 → Network: \`maplibre-gl.js\`, \`maplibre-gl.css\`, \`maplibre-gl-worker.mjs\` devono restituire **200**.
3. Se manca il worker (MapLibre 4+/6):

   \`\`\`bash
   cp node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs public/vendor/
   cp node_modules/maplibre-gl/dist/maplibre-gl-shared.mjs public/vendor/
   \`\`\`

   e in cima a \`game.js\`, prima di \`new maplibregl.Map\`, aggiungi:

   \`\`\`js
   maplibregl.setWorkerUrl('/vendor/maplibre-gl-worker.mjs');
   \`\`\`

4. Se lo stile remoto non risponde, prova temporaneamente:

   \`\`\`js
   style: 'https://demotiles.maplibre.org/style.json'
   \`\`\`

5. Verifica WebGL2 nella console:

   \`\`\`js
   document.createElement('canvas').getContext('webgl2')
   \`\`\`

   Se restituisce \`null\`, abilita l'accelerazione hardware.

### Il gioco va a scatti

Menu → Video → preset **Media** o **Bassa**. Riduci anche Risoluzione, Limite FPS, Distanza a cui si vedono gli altri.

### Un altro giocatore non lo vedo

- Stesso server (stesso link/IP:porta).
- In alto a destra deve dire \`● Online: N\`. Se dice \`○ Connessione…\`, il WebSocket non è connesso: guarda la Console.
- Dietro tunnel Cloudflare usa il link \`https://…trycloudflare.com\`, non \`http://IP-di-casa\`.

### La chat non invia

- Max 120 caratteri.
- Anti-flood: 1 messaggio ogni 400 ms.
- Il server fa solo relay: nessuna cronologia salvata.

---

## 7. Struttura dei file

\`\`\`
server.js      server HTTP + WebSocket (protocollo binario a delta)
public/
  index.html   interfaccia (HUD, menu, chat, comandi touch)
  game.js      logica client (mappa, three.js, fisica, rete)
package.json
\`\`\`

Protocollo di rete in cima a \`server.js\`: frame binari little-endian quantizzati. Client → server: \`POS\` / \`ENTER\` / \`EXIT\` / \`CHAT\`. Server → client: \`HELLO\` / \`VEHS\` / \`PADD\` / \`PDEL\` / \`DELTA\` / \`ENTER_OK\` / \`ENTER_FAIL\` / \`CHAT\`.

---

## 8. Riepilogo rapido

\`\`\`bash
# 1. installa
npm init -y
npm install express ws maplibre-gl three
npm install cloudflared          # solo se vuoi il tunnel

# 2. avvia in LAN
node server.js

# 3. oppure avvia su Internet
node server.js -internet
\`\`\`

Buon divertimento!
