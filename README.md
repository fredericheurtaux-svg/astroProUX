# Mon Site Pro

## THEATRONIC — télécommande du spectacle de Noël

La page `/theatronic/noel` transmet uniquement les commandes `S`, `C` et `0` au serveur UDP. Le mixage audio Web Audio est exécuté dans le navigateur du téléphone; le serveur ne lit aucun son.

Déposer progressivement les fichiers dans `public/sons/` (ils seront publiés dans `dist/sons/`) :

- `lever_soleil.mp3`
- `coucher_soleil.mp3`
- `ambiance_matin.mp3`
- `ambiance_nuit.mp3`
- `feu_bois.mp3`
- `grelots_traineau.mp3`
- `distribution.mp3`

Les fichiers absents n'empêchent pas les commandes lumière; leur erreur est journalisée dans la console du navigateur. Les pistes peuvent être remplacées par des fichiers MP3 ou WAV décodables par le navigateur en modifiant leur nom dans `NOEL_TRACKS`.

Les temps programmés connus (12 s et 17/22 s) sont déclarés dans `src/app/pages/theatronic/noel-audio.ts`. Les durées de tracé TFT ne sont pas mesurées : `nightDrawingSeconds`, `sleighDrawingSeconds` et `drawingDelaySeconds` sont des offsets indicatifs à ajuster après observation. La séquence n'est pas arrêtée automatiquement; `0` annule les sons et événements audio du scénario courant.

Pour construire puis transférer l'application sur le Raspberry Pi, remplacer les valeurs entre chevrons par les chemins et l'utilisateur déjà utilisés par le service existant :

```sh
npm run build
rsync -av dist/ <utilisateur>@<raspberry-pi>:<chemin-application>/dist/
scp server/theatronic-noel.js server/theatronic-relay.js <utilisateur>@<raspberry-pi>:<chemin-application>/server/
scp package.json package-lock.json <utilisateur>@<raspberry-pi>:<chemin-application>/
ssh <utilisateur>@<raspberry-pi> 'cd <chemin-application> && npm install --omit=dev'
ssh <utilisateur>@<raspberry-pi> 'sudo systemctl restart <nom-du-service> && sudo systemctl status <nom-du-service> --no-pager'
```

Les fichiers de `public/sons/` sont inclus dans `dist/sons/` par le build Vite. Conserver la configuration UDP et le service systemd déjà utilisés sur le Pi.

### Relais sortant Raspberry Pi → site (box sans port ouvert)

Le site n'a pas besoin de joindre le Pi : **c'est le Pi qui se connecte au site**. Le navigateur envoie toujours `S`/`C`/`0` à `POST /api/theatronic/noel/command`, le serveur les transmet au Pi par WebSocket sécurisé (`wss`) ou, si l'hébergeur bloque l'upgrade WebSocket, par long-polling HTTPS. Le Pi renvoie ensuite la commande au module Makeblock en UDP local, comme avant.

1. Générer un jeton partagé : `openssl rand -hex 32`.
2. Sur le serveur du site, définir `NOEL_RELAY_TOKEN=<jeton>` puis redémarrer le service Node. `NOEL_SIMULATION=auto` (défaut) laisse la simulation inactive dès que le relais ou l'UDP direct est configuré.
3. Sur le Pi :

```sh
sudo mkdir -p /opt/theatreonic /etc/theatreonic
sudo cp pi/theatreonic_noel_relay.py /opt/theatreonic/
sudo cp pi/relay.env.example /etc/theatreonic/relay.env
sudo nano /etc/theatreonic/relay.env      # NOEL_RELAY_URL, NOEL_RELAY_TOKEN, IP du module
sudo chmod 600 /etc/theatreonic/relay.env
sudo cp pi/theatreonic-noel-relay.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now theatreonic-noel-relay
sudo journalctl -u theatreonic-noel-relay -f
```

Le client Python n'utilise que la bibliothèque standard (pas de `pip`, pas de `pygame`). La page `/theatronic/noel` affiche l'état du relais ; sans Pi connecté, les commandes répondent `503` au lieu d'échouer silencieusement.

`NOEL_RELAY_MODE` accepte `auto` (WebSocket puis repli HTTPS), `wss` ou `poll`. `NOEL_UDP_HOST`/`NOEL_UDP_PORT` restent utilisés uniquement si le serveur Node tourne sur le même réseau que le module, et seulement avec `NOEL_ALLOW_UDP_FALLBACK=true` ; sinon un Pi déconnecté renvoie `503` au lieu d'un faux succès.


## Google Analytics (GA4)

Le tracking est integre avec une variable d'environnement Vite :

1. Copie `.env.example` vers `.env`.
2. Renseigne ton identifiant de mesure GA4 dans `VITE_GA_MEASUREMENT_ID` (format `G-XXXXXXXXXX`).
3. Relance le serveur de dev ou rebuild le site.

Le suivi des pages est envoye automatiquement a chaque changement de route (SPA).

---

# Astro Starter Kit: Minimal

```sh
npm create astro@latest -- --template minimal
```

> 🧑‍🚀 **Seasoned astronaut?** Delete this file. Have fun!

## 🚀 Project Structure

Inside of your Astro project, you'll see the following folders and files:

```text
/
├── public/
├── src/
│   └── pages/
│       └── index.astro
└── package.json
```

Astro looks for `.astro` or `.md` files in the `src/pages/` directory. Each page is exposed as a route based on its file name.

There's nothing special about `src/components/`, but that's where we like to put any Astro/React/Vue/Svelte/Preact components.

Any static assets, like images, can be placed in the `public/` directory.

## 🧞 Commands

All commands are run from the root of the project, from a terminal:

| Command                   | Action                                           |
| :------------------------ | :----------------------------------------------- |
| `npm install`             | Installs dependencies                            |
| `npm run dev`             | Starts local dev server at `localhost:4321`      |
| `npm run build`           | Build your production site to `./dist/`          |
| `npm run preview`         | Preview your build locally, before deploying     |
| `npm run astro ...`       | Run CLI commands like `astro add`, `astro check` |
| `npm run astro -- --help` | Get help using the Astro CLI                     |

## 👀 Want to learn more?

Feel free to check [our documentation](https://docs.astro.build) or jump into our [Discord server](https://astro.build/chat).
