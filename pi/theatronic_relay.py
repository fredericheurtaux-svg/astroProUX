#!/usr/bin/env python3
"""Relais Théâtronic — Raspberry Pi -> site web -> module Me WiFi (Auriga).

Le Pi ouvre une connexion SORTANTE vers le site : aucun port à ouvrir sur la box,
aucune IP publique à exposer. Il reçoit les commandes validées par le serveur,
vérifie qu'elles font partie de sa propre liste blanche, puis les renvoie en UDP
au module Me WiFi sur le réseau local.

Transport (choisi automatiquement) :
  * wss  — WebSocket, latence minimale      (nécessite « pip install websockets »)
  * poll — long-polling HTTPS, zéro dépendance (bibliothèque standard uniquement)

Variables d'environnement (toutes surchargeables en option de ligne de commande) :
  THEATRONIC_TOKEN  jeton partagé avec NOEL_RELAY_TOKEN du serveur  (obligatoire)
  THEATRONIC_URL    URL du site              (défaut https://frederic.heurtaux.me)
  AURIGA_HOST       IP du module Me WiFi     (défaut 192.168.1.187)
  AURIGA_PORT       port UDP du module       (défaut 1025)

Exemples :
  python3 theatronic_relay.py --test-udp sunrise     # valide le réseau local seul
  python3 theatronic_relay.py                        # relais complet (wss puis poll)
  python3 theatronic_relay.py --transport poll -v    # force le long-polling, verbeux
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import signal
import socket
import sys
import time
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen

VERSION = "1.1"

RELAY_PATH = "/api/theatronic/noel/relay"
POLL_PATH = "/api/theatronic/noel/relay/poll"
ACK_PATH = "/api/theatronic/noel/relay/ack"

# Liste blanche locale : elle doit rester alignée sur COMMANDS dans server/theatronic-noel.js.
# Le Pi refuse tout octet qui ne vient pas de ce tableau, même si le serveur l'a validé.
COMMANDS = {
    "sunrise": "S",
    "sunset": "C",
    "stop": "0",
}

MAX_DEDUPE = 200
DEDUPE_TTL_SECONDS = 300
MAX_BACKOFF_SECONDS = 30
# Certains hébergeurs (Infomaniak) terminent TLS en HTTP/2 et suppriment
# l'en-tête « Upgrade » : le handshake WebSocket n'arrive jamais à Node.
# Après ce nombre d'échecs consécutifs, on bascule sur le long-polling.
WSS_MAX_ATTEMPTS = 3

log = logging.getLogger("theatronic-relay")


# --------------------------------------------------------------------------- #
# Configuration
# --------------------------------------------------------------------------- #
class Config:
    def __init__(self, base_url: str, token: str, auriga_host: str, auriga_port: int,
                 transport: str, dry_run: bool, module: str):
        parts = urlsplit(base_url.strip())
        scheme = parts.scheme.lower()
        if scheme not in ("http", "https") or not parts.netloc:
            raise ValueError(f"URL invalide : {base_url!r} (attendu http:// ou https://)")
        self.scheme = scheme
        self.netloc = parts.netloc
        self.base_url = f"{scheme}://{parts.netloc}"
        self.token = token
        self.auriga_host = auriga_host
        self.auriga_port = auriga_port
        self.transport = transport
        self.dry_run = dry_run
        self.module = module

    @property
    def ws_url(self) -> str:
        ws_scheme = "wss" if self.scheme == "https" else "ws"
        return f"{ws_scheme}://{self.netloc}{RELAY_PATH}?token={quote(self.token, safe='')}"

    @property
    def poll_url(self) -> str:
        return f"{self.base_url}{POLL_PATH}"

    @property
    def ack_url(self) -> str:
        return f"{self.base_url}{ACK_PATH}"

    @property
    def udp_target(self) -> str:
        return f"{self.auriga_host}:{self.auriga_port}"


# --------------------------------------------------------------------------- #
# Envoi UDP vers l'Auriga
# --------------------------------------------------------------------------- #
def send_udp(host: str, port: int, byte: str, dry_run: bool = False) -> None:
    """Envoie un unique caractère. UDP n'apporte aucune confirmation d'exécution."""
    if dry_run:
        log.info("[simulation] %r vers %s:%s (rien envoyé)", byte, host, port)
        return
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.settimeout(2.0)
        sent = sock.sendto(byte.encode("ascii"), (host, port))
    if sent != 1:
        raise OSError(f"envoi partiel ({sent} octet(s))")


def resolve_command(payload: dict) -> tuple[str, str]:
    """Valide l'identifiant ET l'octet : un octet incohérent est refusé."""
    command_id = payload.get("id")
    byte = payload.get("byte")
    expected = COMMANDS.get(command_id) if isinstance(command_id, str) else None
    if expected is None:
        raise ValueError(f"commande inconnue : {command_id!r}")
    if byte != expected:
        raise ValueError(f"octet incohérent pour {command_id!r} : {byte!r} au lieu de {expected!r}")
    return command_id, expected


class Relay:
    """Exécute une commande reçue du serveur, avec anti-doublon et liste blanche."""

    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.seen: dict[str, float] = {}
        self.stopping = False

    def execute(self, payload: dict) -> tuple[bool, str]:
        request_id = payload.get("requestId")
        request_id = request_id if isinstance(request_id, str) else ""

        if request_id:
            if self.seen.get(request_id) is not None:
                log.warning("doublon ignoré : %s", request_id)
                return True, "commande déjà exécutée (doublon ignoré)"
            self.seen[request_id] = time.time()
            self.prune()

        try:
            command_id, byte = resolve_command(payload)
        except ValueError as exc:
            log.error("commande refusée : %s", exc)
            return False, str(exc)[:300]

        try:
            send_udp(self.cfg.auriga_host, self.cfg.auriga_port, byte, self.cfg.dry_run)
        except OSError as exc:
            log.error("échec de l'envoi UDP vers %s : %s", self.cfg.udp_target, exc)
            return False, f"échec de l'envoi UDP : {exc}"[:300]

        log.info("commande « %s » -> %r vers %s", command_id, byte, self.cfg.udp_target)
        if self.cfg.dry_run:
            return True, f"simulation : {byte!r} non envoyé ({command_id})"
        return True, f"{byte} transmis à {self.cfg.udp_target} (exécution non confirmée par l'Auriga)"

    def prune(self) -> None:
        if len(self.seen) <= MAX_DEDUPE:
            return
        limit = time.time() - DEDUPE_TTL_SECONDS
        for key, stamp in list(self.seen.items()):
            if stamp < limit:
                del self.seen[key]


# --------------------------------------------------------------------------- #
# Transport WebSocket
# --------------------------------------------------------------------------- #
async def handle_message(raw, send, relay: Relay) -> None:
    try:
        msg = json.loads(raw)
    except (TypeError, ValueError):
        log.warning("message illisible ignoré")
        return
    if not isinstance(msg, dict):
        return

    kind = msg.get("type")

    if kind == "ready":
        log.info("serveur prêt (serverTime=%s)", msg.get("serverTime"))
        return
    if kind == "ping":
        await send(json.dumps({"type": "pong"}))
        return
    if kind == "pong":
        return
    if kind != "command":
        log.debug("message ignoré : %s", kind)
        return

    request_id = msg.get("requestId")
    if not isinstance(request_id, str) or not request_id:
        log.warning("commande sans requestId, ignorée")
        return

    ok, message = relay.execute(msg)
    await send(json.dumps({"type": "ack", "requestId": request_id, "ok": ok, "message": message}))
    log.info("acquittement %s… ok=%s", request_id[:8], ok)


def handshake_status(exc: Exception) -> int | None:
    """Code HTTP d'un refus de handshake WebSocket, selon la version de « websockets »."""
    for attr in ("status_code", "response"):
        value = getattr(exc, attr, None)
        if isinstance(value, int):
            return value
        code = getattr(value, "status_code", None)
        if isinstance(code, int):
            return code
    return None


async def run_wss(cfg: Config, relay: Relay) -> bool:
    """Boucle WebSocket avec reconnexion.

    Renvoie True si le WebSocket a été utilisé, False si le transport est
    inutilisable : bibliothèque absente, ou `WSS_MAX_ATTEMPTS` échecs consécutifs.
    L'appelant bascule alors sur le long-polling.
    """
    try:
        import websockets
    except ImportError:
        log.warning("bibliothèque « websockets » absente")
        return False

    backoff = 1
    failures = 0
    while not relay.stopping:
        try:
            async with websockets.connect(
                cfg.ws_url,
                open_timeout=15,
                ping_interval=20,
                ping_timeout=20,
                close_timeout=5,
                max_size=2 ** 16,
            ) as ws:
                log.info("connecté en WebSocket à %s", cfg.netloc)
                backoff = 1
                failures = 0
                await ws.send(json.dumps({
                    "type": "hello",
                    "version": VERSION,
                    "module": cfg.module,
                    "transport": "wss",
                }))
                async for raw in ws:
                    await handle_message(raw, ws.send, relay)
            log.warning("connexion WebSocket fermée par le serveur")
        except asyncio.CancelledError:
            raise
        except KeyboardInterrupt:
            raise
        except Exception as exc:  # noqa: BLE001 — on veut vraiment tout rattraper ici
            failures += 1
            status = handshake_status(exc)
            if status is not None:
                log.warning("WebSocket refusé (HTTP %s) — %s", status, cfg.ws_url)
            else:
                log.warning("WebSocket indisponible (%s)", exc)
            if failures >= WSS_MAX_ATTEMPTS:
                log.warning(
                    "%s échecs consécutifs : transport WebSocket abandonné "
                    "(proxy qui supprime l'en-tête Upgrade ?)", failures)
                return False

        if relay.stopping:
            break
        log.info("nouvelle tentative dans %ss", backoff)
        await asyncio.sleep(backoff)
        backoff = min(backoff * 2, MAX_BACKOFF_SECONDS)

    return True


# --------------------------------------------------------------------------- #
# Transport long-polling HTTPS (bibliothèque standard)
# --------------------------------------------------------------------------- #
def http_json(url: str, token: str, payload: dict | None = None, timeout: float = 30.0) -> dict:
    headers = {"x-relay-token": token, "Accept": "application/json"}
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = Request(url, data=data, headers=headers, method="POST" if data else "GET")
    with urlopen(request, timeout=timeout) as response:  # noqa: S310 — URL fixée par configuration
        return json.loads(response.read().decode("utf-8") or "{}")


def run_poll(cfg: Config, relay: Relay) -> None:
    backoff = 1
    announced = False
    log.info("long-polling HTTPS actif sur %s", cfg.poll_url)

    while not relay.stopping:
        try:
            body = http_json(cfg.poll_url, cfg.token, timeout=40.0)
            if not announced:
                log.info("serveur joignable, en attente de commandes")
                announced = True
            backoff = 1

            for command in body.get("commands") or []:
                if not isinstance(command, dict):
                    continue
                ok, message = relay.execute(command)
                request_id = command.get("requestId")
                if isinstance(request_id, str) and request_id:
                    try:
                        http_json(cfg.ack_url, cfg.token,
                                  {"requestId": request_id, "ok": ok, "message": message},
                                  timeout=10.0)
                        log.info("acquittement %s… ok=%s", request_id[:8], ok)
                    except OSError as exc:
                        log.warning("acquittement non transmis : %s", exc)
        except KeyboardInterrupt:
            raise
        except Exception as exc:  # noqa: BLE001
            announced = False
            log.warning("relais injoignable (%s)", exc)
            if relay.stopping:
                break
            log.info("nouvelle tentative dans %ss", backoff)
            time.sleep(backoff)
            backoff = min(backoff * 2, MAX_BACKOFF_SECONDS)


# --------------------------------------------------------------------------- #
# Entrée du programme
# --------------------------------------------------------------------------- #
def env(*names: str, default: str | None = None, strip_path: bool = False) -> str | None:
    """Première variable d'environnement non vide parmi `names`."""
    for name in names:
        value = os.environ.get(name)
        if value and value.strip():
            value = value.strip()
            if strip_path:
                value = base_url_from(value)
            return value
    return default


def base_url_from(value: str) -> str:
    """Accepte wss://site/api/... ou https://site/ : ne garde que http(s)://hôte[:port]."""
    parts = urlsplit(value if "://" in value else f"https://{value}")
    scheme = "https" if parts.scheme.lower() in ("wss", "https", "") else "http"
    return f"{scheme}://{parts.netloc}" if parts.netloc else value


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Relais Théâtronic : relaie les commandes du site vers le module Me WiFi.",
    )
    parser.add_argument("--url", default=env("THEATRONIC_URL", "NOEL_RELAY_URL",
                                             default="https://frederic.heurtaux.me", strip_path=True),
                        help="URL du site (défaut : %(default)s)")
    parser.add_argument("--token", default=env("THEATRONIC_TOKEN", "NOEL_RELAY_TOKEN"),
                        help="jeton du relais (défaut : $THEATRONIC_TOKEN)")
    parser.add_argument("--auriga-host", default=env("AURIGA_HOST", "NOEL_WIFI_HOST",
                                                     default="192.168.1.187"),
                        help="IP du module Me WiFi (défaut : %(default)s)")
    parser.add_argument("--auriga-port", type=int,
                        default=int(env("AURIGA_PORT", "NOEL_WIFI_PORT", default="1025") or 1025),
                        help="port UDP du module (défaut : %(default)s)")
    parser.add_argument("--transport", choices=("auto", "wss", "poll"),
                        default=env("THEATRONIC_TRANSPORT", "NOEL_RELAY_MODE", default="auto"),
                        help="auto = WebSocket si disponible, sinon long-polling (défaut)")
    parser.add_argument("--module", default=socket.gethostname(),
                        help="nom affiché côté serveur (défaut : nom d'hôte du Pi)")
    parser.add_argument("--dry-run", action="store_true",
                        help="n'envoie aucune commande UDP, journalise seulement")
    parser.add_argument("--test-udp", metavar="COMMANDE",
                        help="envoie une commande au module puis quitte (ex. : sunrise)")
    parser.add_argument("-v", "--verbose", action="store_true", help="journal détaillé")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)-7s %(message)s",
        datefmt="%H:%M:%S",
    )

    # Test matériel : ne nécessite pas le jeton, ne parle pas au site.
    if args.test_udp:
        payload = {"id": args.test_udp, "byte": COMMANDS.get(args.test_udp)}
        try:
            _, byte = resolve_command(payload)
        except ValueError as exc:
            log.error("%s", exc)
            log.error("commandes disponibles : %s", ", ".join(sorted(COMMANDS)))
            return 2
        try:
            send_udp(args.auriga_host, args.auriga_port, byte, args.dry_run)
        except OSError as exc:
            log.error("échec UDP vers %s:%s — %s", args.auriga_host, args.auriga_port, exc)
            return 1
        if not args.dry_run:
            log.info("test envoyé : %r vers %s:%s", byte, args.auriga_host, args.auriga_port)
        return 0

    if not args.token:
        log.error("jeton manquant : export THEATRONIC_TOKEN=… (identique à NOEL_RELAY_TOKEN)")
        return 2

    try:
        cfg = Config(args.url, args.token, args.auriga_host, args.auriga_port,
                     args.transport, args.dry_run, args.module)
    except ValueError as exc:
        log.error("%s", exc)
        return 2

    relay = Relay(cfg)

    def on_signal(signum: int, _frame: object) -> None:
        """Arrêt propre : le service systemd envoie SIGTERM."""
        relay.stopping = True
        try:
            nom = signal.Signals(signum).name
        except ValueError:
            nom = str(signum)
        log.info("signal %s reçu, arrêt du relais", nom)
        raise SystemExit(0)

    for signame in ("SIGTERM", "SIGINT"):
        if hasattr(signal, signame):
            signal.signal(getattr(signal, signame), on_signal)

    log.info("Théâtronic relais v%s — module « %s »", VERSION, cfg.module)
    log.info("cible UDP  : %s%s", cfg.udp_target, " (simulation)" if cfg.dry_run else "")
    log.info("serveur    : %s", cfg.base_url)
    log.info("commandes  : %s", ", ".join(f"{k}={v}" for k, v in COMMANDS.items()))

    if cfg.transport in ("auto", "wss"):
        try:
            used_wss = asyncio.run(run_wss(cfg, relay))
        except KeyboardInterrupt:
            log.info("arrêt demandé")
            return 0
        if used_wss:
            return 0
        if cfg.transport == "wss":
            log.error("transport wss demandé mais indisponible "
                      "(bibliothèque « websockets » absente ou handshake refusé)")
            return 1
        log.info("repli sur le long-polling HTTPS")

    try:
        run_poll(cfg, relay)
    except KeyboardInterrupt:
        log.info("arrêt demandé")
    return 0


if __name__ == "__main__":
    sys.exit(main())
