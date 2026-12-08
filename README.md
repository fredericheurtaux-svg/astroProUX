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

Répartition actuelle des pistes musicales (`NOEL_TRACKS`) :

| Piste | Fichier | Scénario |
| --- | --- | --- |
| `sunrise-music` | `lever_soleil.mp3` | lever de soleil (`S`) |
| `morning` | `ambiance_matin.mp3` | lever de soleil, une fois le jour levé |
| `sunset-music` | `ambiance_matin.mp3` | coucher de soleil (`C`) |
| `night` | `ambiance_nuit.mp3` | coucher de soleil, à partir de la nuit |
| `fire` | `feu_bois.mp3` | coucher de soleil, en boucle |
| `sleigh-bells` | `grelots_traineau.mp3` | apparition du traîneau |
| `gifts` | `distribution.mp3` | apparition du Père Noël |

`coucher_soleil.mp3` reste dans `public/sons/` mais n'est plus joué : il servira de nouveau si un morceau de coucher distinct est fourni (il suffit alors de remettre ce nom de fichier dans `sunset-music`). Deux pistes peuvent partager le même fichier : la source n'est téléchargée et décodée qu'une fois.

Les temps programmés connus (12 s et 17/22 s) sont déclarés dans `src/app/pages/theatronic/noel-audio.ts`. Les durées de tracé TFT ne sont pas mesurées : `nightDrawingSeconds`, `sleighDrawingSeconds` et `drawingDelaySeconds` sont des offsets indicatifs à ajuster après observation. La séquence n'est pas arrêtée automatiquement; `0` annule les sons et événements audio du scénario courant.

### Déploiement sur le serveur

Le dépôt est cloné sur le serveur : le déploiement se fait par `git pull` puis build sur place. Remplacer `<service>` par le nom du service systemd Node existant.

```sh
ssh <utilisateur>@<serveur> 'cd <chemin-application> && git pull --ff-only origin main && npm install && npm run build'
ssh <utilisateur>@<serveur> 'sudo systemctl restart <service> && sudo systemctl status <service> --no-pager'
```

`npm install` est nécessaire : le relais ajoute la dépendance `ws`. `npm run build` est nécessaire aussi, car le serveur Node sert `dist/` : sans rebuild, l'ancien bundle (sans l'indicateur de relais) reste servi.

`ws` est chargé dynamiquement : si `npm install` a été oublié, le site démarre quand même et seul le transport WebSocket est désactivé (le log affiche `module « ws » introuvable … transport WebSocket désactivé`). Le long-polling HTTPS reste opérationnel. Ce n'est pas le cas normal : lancer `npm install` puis redémarrer le service.

Les fichiers de `public/sons/` sont inclus dans `dist/sons/` par le build Vite. Conserver la configuration UDP et le service systemd déjà utilisés sur le Pi.

Vérification après déploiement :

```sh
curl -s https://<domaine>/api/theatronic/noel/config | grep -o '"relay":{[^}]*}'
# doit renvoyer quelque chose comme {"configured":true,"connected":false,"transport":"none"}
curl -s -o /dev/null -w '%{http_code}\n' https://<domaine>/api/theatronic/noel/relay/poll
# doit renvoyer 401 (jeton absent) et non 404 : 404 signifie que le relais n'est pas déployé
```

### Relais sortant Raspberry Pi → site (box sans port ouvert)

Le site n'a pas besoin de joindre le Pi : **c'est le Pi qui se connecte au site**. Le navigateur envoie toujours `S`/`C`/`0` à `POST /api/theatronic/noel/command`, le serveur les transmet au Pi par WebSocket sécurisé (`wss`) ou, si l'hébergeur bloque l'upgrade WebSocket, par long-polling HTTPS. Le Pi renvoie ensuite la commande au module Makeblock en UDP local, comme avant.

1. Générer un jeton partagé : `openssl rand -hex 32`.
2. Sur le serveur du site, définir `NOEL_RELAY_TOKEN=<jeton>` puis redémarrer le service Node. `NOEL_SIMULATION=auto` (défaut) laisse la simulation inactive dès que le relais ou l'UDP direct est configuré.
3. Sur le Pi :

```sh
sudo apt install python3-websockets          # optionnel : sans lui, repli automatique sur le polling HTTPS
sudo mkdir -p /opt/theatreonic /etc/theatreonic
sudo cp pi/theatronic_relay.py /opt/theatreonic/
sudo cp pi/relay.env.example /etc/theatreonic/relay.env
sudo nano /etc/theatreonic/relay.env      # THEATRONIC_URL, THEATRONIC_TOKEN, AURIGA_HOST
sudo chmod 600 /etc/theatreonic/relay.env
sudo chown pi:pi /etc/theatreonic/relay.env
sudo cp pi/theatreonic-noel-relay.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now theatreonic-noel-relay
sudo journalctl -u theatreonic-noel-relay -f
```

Le client Python n'utilise que la bibliothèque standard (pas de `pip`, pas de `pygame`, pas de serveur supplémentaire). La page `/theatronic/noel` affiche l'état du relais ; sans Pi connecté, les commandes répondent `503` au lieu d'échouer silencieusement.

Test indépendant du site, avant même de lancer le relais :

```sh
python3 /opt/theatreonic/theatronic_relay.py --test-udp sunrise
```

`THEATRONIC_TRANSPORT` accepte `auto` (WebSocket puis repli HTTPS), `wss` ou `poll`. `NOEL_UDP_HOST`/`NOEL_UDP_PORT` restent utilisés uniquement si le serveur Node tourne sur le même réseau que le module, et seulement avec `NOEL_ALLOW_UDP_FALLBACK=true` ; sinon un Pi déconnecté renvoie `503` au lieu d'un faux succès.

Le client `pi/theatreonic_relay.py` remplace l'ancien `pi/theatreonic_noel_relay.py` (supprimé, récupérable dans l'historique git) : ne pas installer les deux, ils se disputeraient l'unique connexion au relais.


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
