#!/usr/bin/env python3
"""Client relais Theatreonic Noel.

Le Raspberry Pi ouvre une connexion SORTANTE vers le site web et recoit les
commandes S / C / 0. Il les transmet ensuite au module Makeblock en UDP (ou TCP)
sur le reseau local. Aucun port entrant n'est necessaire sur la box.

Bibliotheque standard uniquement : pas de pip, pas de pygame.

Configuration (variables d'environnement, voir theatreonic-relay.env) :
  NOEL_RELAY_URL      wss://<site>/api/theatronic/noel/relay
  NOEL_RELAY_TOKEN    jeton partage avec le serveur (NOEL_RELAY_TOKEN)
  NOEL_WIFI_HOST      adresse LAN du module Me Wi-Fi (ex. 192.168.1.186)
  NOEL_WIFI_PORT      port du module (1025 par defaut)
  NOEL_WIFI_TRANSPORT UDP ou TCP
  NOEL_RELAY_MODE     auto (defaut) | wss | poll
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import random
import socket
import ssl
import struct
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse

VERSION = "1.0"
VALID_COMMANDS = {"S", "C", "0"}
LOG_PREFIX = "[theatronic-pi]"
RELAY_PATH = "/api/theatronic/noel/relay"


def log(message: str) -> None:
    print(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {LOG_PREFIX} {message}", flush=True)


class RelayAuthError(RuntimeError):
    """Jeton de relais refuse par le serveur (erreur de configuration)."""


class WebSocket:
    """Client WebSocket minimal (RFC 6455), suffisant pour des messages JSON courts."""

    def __init__(self, url: str, timeout: float = 10.0) -> None:
        self.url = url
        self.timeout = timeout
        self.sock: socket.socket | None = None
        self._buffer = b""

    # -- connexion ---------------------------------------------------------
    def connect(self) -> None:
        parts = urlparse(self.url)
        secure = parts.scheme == "wss"
        if parts.scheme not in {"ws", "wss"}:
            raise ValueError("L'URL du relais doit commencer par ws:// ou wss://")
        if not parts.hostname:
            raise ValueError("URL du relais invalide")

        port = parts.port or (443 if secure else 80)
        path = parts.path or "/"
        if parts.query:
            path += "?" + parts.query

        raw = socket.create_connection((parts.hostname, port), timeout=self.timeout)
        if secure:
            context = ssl.create_default_context()
            raw = context.wrap_socket(raw, server_hostname=parts.hostname)
        self.sock = raw

        key = base64.b64encode(os.urandom(16)).decode("ascii")
        request = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {parts.hostname}:{port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n"
            "User-Agent: Theatreonic-Pi-Relay/" + VERSION + "\r\n"
            "\r\n"
        )
        raw.sendall(request.encode("ascii"))
        status_line, headers = self._read_http_headers()
        if " 101 " not in status_line:
            raw.close()
            self.sock = None
            if " 401 " in status_line or " 403 " in status_line:
                raise RelayAuthError("Jeton de relais refuse par le serveur")
            raise ConnectionError(f"Handshake WebSocket refuse : {status_line.strip()}")
        if "sec-websocket-accept" not in headers.lower():
            log("avertissement : en-tete Sec-WebSocket-Accept absent")

    def _read_http_headers(self) -> tuple[str, str]:
        assert self.sock is not None
        data = b""
        while b"\r\n\r\n" not in data:
            chunk = self.sock.recv(1)
            if not chunk:
                raise ConnectionError("Connexion fermee pendant le handshake")
            data += chunk
            if len(data) > 16384:
                raise ConnectionError("Reponse de handshake trop longue")
        head, _, rest = data.partition(b"\r\n\r\n")
        self._buffer = rest + self._buffer
        text = head.decode("iso-8859-1")
        status_line, _, headers = text.partition("\r\n")
        return status_line, headers

    # -- trames ------------------------------------------------------------
    def _send_frame(self, opcode: int, payload: bytes) -> None:
        if self.sock is None:
            raise ConnectionError("WebSocket non connecte")
        header = bytearray([0x80 | opcode])
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header += struct.pack("!H", length)
        else:
            header.append(0x80 | 127)
            header += struct.pack("!Q", length)
        mask = os.urandom(4)
        header += mask
        masked = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def send_json(self, payload: dict) -> None:
        self._send_frame(0x1, json.dumps(payload).encode("utf-8"))

    def _recv_exact(self, count: int) -> bytes:
        assert self.sock is not None
        while len(self._buffer) < count:
            chunk = self.sock.recv(max(4096, count - len(self._buffer)))
            if not chunk:
                raise ConnectionError("Connexion fermee par le serveur")
            self._buffer += chunk
        data, self._buffer = self._buffer[:count], self._buffer[count:]
        return data

    def receive(self) -> tuple[int, bytes]:
        """Retourne (opcode, charge utile) d'une trame complete."""
        fragments = bytearray()
        opcode = 0
        while True:
            first, second = self._recv_exact(2)
            fin = bool(first & 0x80)
            frame_opcode = first & 0x0F
            masked = bool(second & 0x80)
            length = second & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._recv_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._recv_exact(8))[0]
            mask = self._recv_exact(4) if masked else b""
            payload = self._recv_exact(length) if length else b""
            if masked:
                payload = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))

            if frame_opcode == 0x8:  # fermeture
                raise ConnectionError("Fermeture demandee par le serveur")
            if frame_opcode == 0x9:  # ping -> pong
                self._send_frame(0xA, payload)
                continue
            if frame_opcode == 0xA:  # pong
                continue

            opcode = frame_opcode or opcode
            fragments += payload
            if fin:
                return opcode, bytes(fragments)

    def close(self) -> None:
        if self.sock is not None:
            try:
                self._send_frame(0x8, struct.pack("!H", 1000))
            except OSError:
                pass
            try:
                self.sock.close()
            finally:
                self.sock = None


def send_to_module(command: str, host: str, port: int, transport: str) -> str:
    """Envoie la commande au module Wi-Fi. Le succes ne prouve pas l'execution Arduino."""
    if transport == "UDP":
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.sendto(command.encode("ascii"), (host, port))
        return "Commande envoyee par UDP (reception non confirmee)"
    with socket.create_connection((host, port), timeout=3) as sock:
        sock.sendall(command.encode("ascii"))
    return "Commande transmise par TCP"


def handle_command(
    message: dict, host: str, port: int, transport: str
) -> tuple[bool | None, str]:
    """Transmet une commande et retourne (ok, message). ok=None si rien a envoyer."""
    command = message.get("byte")
    if command not in VALID_COMMANDS:
        log(f"commande refusee : {command!r}")
        return False, "Commande inconnue"
    try:
        text = send_to_module(command, host, port, transport)
        log(f"commande {command} envoyee ({message.get('id')}) : {text}")
        return True, text
    except OSError as exc:
        log(f"commande {command} en echec : {exc}")
        return False, f"Envoi impossible : {exc}"


# -- mode WebSocket ------------------------------------------------------------
def run_wss(url: str, host: str, port: int, transport: str) -> None:
    ws = WebSocket(url)
    ws.connect()
    if ws.sock is not None:
        ws.sock.settimeout(2.0)
    log(f"connecte au relais {url}")
    ws.send_json(
        {
            "type": "hello",
            "version": VERSION,
            "module": f"{transport} {host}:{port}",
            "transport": transport,
        }
    )

    last_ping = time.monotonic()
    try:
        while True:
            try:
                opcode, payload = ws.receive()
            except socket.timeout:
                if time.monotonic() - last_ping > 25:
                    ws.send_json({"type": "ping"})
                    last_ping = time.monotonic()
                continue

            if opcode != 0x1:
                continue
            try:
                message = json.loads(payload.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                log("message JSON invalide ignore")
                continue

            if message.get("type") == "ready":
                log("relais pret, en attente des commandes du site")
                continue
            if message.get("type") != "command":
                continue

            request_id = message.get("requestId")
            if not isinstance(request_id, str) or not request_id:
                log("commande sans requestId ignoree")
                continue
            ok, text = handle_command(message, host, port, transport)
            ws.send_json({"type": "ack", "requestId": request_id, "ok": ok, "message": text})
    finally:
        ws.close()


# -- mode HTTPS long-polling (si l'hebergeur bloque l'upgrade WebSocket) -------
def _relay_endpoints(url: str) -> tuple[str, str]:
    parts = urlparse(url)
    scheme = "https" if parts.scheme == "wss" else "http"
    base = parts.path.rstrip("/")
    root = f"{scheme}://{parts.netloc}{base.rsplit('/relay', 1)[0]}/relay"
    return f"{root}/poll", f"{root}/ack"


def _http_json(url: str, token: str, payload: dict | None = None, timeout: float = 40.0) -> dict:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    request = urllib.request.Request(url, data=data, method="POST" if data else "GET")
    request.add_header("x-relay-token", token)
    request.add_header("User-Agent", "Theatreonic-Pi-Relay/" + VERSION)
    if data:
        request.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8") or "{}")


def run_poll(url: str, token: str, host: str, port: int, transport: str) -> None:
    poll_url, ack_url = _relay_endpoints(url)
    log(f"mode long-polling HTTPS sur {poll_url} (repli sans WebSocket)")
    backoff = 1.0
    while True:
        try:
            data = _http_json(poll_url, token, timeout=40)
            backoff = 1.0
            for message in data.get("commands") or []:
                request_id = message.get("requestId")
                ok, text = handle_command(message, host, port, transport)
                if isinstance(request_id, str) and request_id:
                    try:
                        _http_json(ack_url, token, {"requestId": request_id, "ok": ok, "message": text}, timeout=10)
                    except (urllib.error.URLError, OSError) as exc:
                        log(f"acquittement impossible : {exc}")
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):
                raise RelayAuthError("Jeton de relais refuse par le serveur") from exc
            log(f"erreur HTTP {exc.code}, nouvel essai dans {backoff:.0f} s")
            time.sleep(backoff)
            backoff = min(backoff * 2, 30)
        except (urllib.error.URLError, OSError, json.JSONDecodeError) as exc:
            log(f"relais injoignable ({exc}), nouvel essai dans {backoff:.0f} s")
            time.sleep(backoff)
            backoff = min(backoff * 2, 30)


def normalize_relay_url(raw: str) -> str:
    """Accepte http(s):// ou un hote nu et renvoie une URL ws(s):// complete."""
    value = raw.strip()
    if not value:
        return value
    if "://" not in value:
        # Sans schema, on suppose le reseau local pour un hote prive et TLS sinon.
        host = value.split("/", 1)[0].split(":", 1)[0].lower()
        local = host in {"localhost", "127.0.0.1", "::1"} or host.startswith(("192.168.", "10.", "172.16."))
        value = ("ws://" if local else "wss://") + value
    scheme, rest = value.split("://", 1)
    scheme = scheme.lower()
    if scheme in {"http", "ws"}:
        value = "ws://" + rest
    elif scheme in {"https", "wss"}:
        value = "wss://" + rest

    # Un hote seul (ou une racine) est complete avec le chemin du relais.
    if not urlparse(value).path:
        value = value.rstrip("/") + RELAY_PATH
    return value


def main() -> int:
    parser = argparse.ArgumentParser(description="Relais sortant Theatreonic Noel")
    parser.add_argument("--url", default=os.environ.get("NOEL_RELAY_URL", ""), help="wss://<site>/api/theatronic/noel/relay")
    parser.add_argument("--token", default=os.environ.get("NOEL_RELAY_TOKEN", ""))
    parser.add_argument("--host", default=os.environ.get("NOEL_WIFI_HOST", "192.168.1.186"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("NOEL_WIFI_PORT", "1025")))
    parser.add_argument("--transport", default=os.environ.get("NOEL_WIFI_TRANSPORT", "UDP"))
    parser.add_argument("--mode", default=os.environ.get("NOEL_RELAY_MODE", "auto"), choices=["auto", "wss", "poll"])
    args = parser.parse_args()

    if not args.url:
        log("NOEL_RELAY_URL manquant (ex. wss://mon-site.fr/api/theatronic/noel/relay)")
        return 2
    if not args.token:
        log("NOEL_RELAY_TOKEN manquant")
        return 2

    # Le jeton voyage en parametre d'URL : la poignee de main WebSocket ne
    # permet pas d'ajouter d'en-tete depuis tous les environnements.
    relay_url = normalize_relay_url(args.url)
    if "token=" not in relay_url:
        separator = "&" if "?" in relay_url else "?"
        relay_url = f"{relay_url}{separator}token={args.token}"

    transport = args.transport.upper()
    if transport not in {"UDP", "TCP"}:
        log("NOEL_WIFI_TRANSPORT doit valoir UDP ou TCP")
        return 2

    log(f"module cible : {transport} {args.host}:{args.port}")
    mode = args.mode
    attempts = 0
    backoff = 1.0

    while True:
        try:
            if mode == "poll":
                run_poll(relay_url, args.token, args.host, args.port, transport)
            else:
                run_wss(relay_url, args.host, args.port, transport)
        except RelayAuthError as exc:
            log(f"arret : {exc}. Verifiez NOEL_RELAY_TOKEN des deux cotes.")
            return 3
        except KeyboardInterrupt:
            log("arret demande")
            return 0
        except (OSError, ValueError, ConnectionError) as exc:
            attempts += 1
            log(f"deconnexion ({exc}), reconnexion dans {backoff:.0f} s")
            if mode == "auto" and attempts >= 3:
                mode = "poll"
                log("WebSocket indisponible, bascule en long-polling HTTPS")
                continue
            time.sleep(backoff + random.uniform(0, 0.5))
            backoff = min(backoff * 2, 30)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
