import { randomUUID, timingSafeEqual } from "node:crypto";

// Relais sortant : le Raspberry Pi ouvre une connexion vers le site, le site n'a
// jamais besoin d'atteindre le Pi. Deux transports sont acceptés :
//   - wss://<site>/api/theatronic/noel/relay?token=...
//   - https://<site>/api/theatronic/noel/relay/poll (si l'hébergeur bloque l'upgrade WebSocket)
//
// Le module « ws » est chargé dynamiquement : s'il manque (npm install oublié),
// seul le transport WebSocket est désactivé. Le long-polling HTTPS continue de
// fonctionner et le serveur Express démarre normalement.
export const RELAY_PATH = "/api/theatronic/noel/relay";
export const POLL_PATH = "/api/theatronic/noel/relay/poll";
export const ACK_PATH = "/api/theatronic/noel/relay/ack";

const ACK_TIMEOUT_MS = 6000;
const POLL_HOLD_MS = 20_000;
const POLL_ONLINE_MS = 45_000;
const HEARTBEAT_MS = 25_000;
const MAX_QUEUE = 20;

export class RelayError extends Error {
  constructor(message, status = 503) {
    super(message);
    this.name = "RelayError";
    this.status = status;
  }
}

const state = {
  wss: null,
  socket: null,
  pending: new Map(),
  queue: [],
  waiters: [],
  lastHello: null,
  lastPollAt: 0,
  lastAck: null,
};

let webSocketServerLoading = null;
let upgradeHandlerInstalled = false;

/**
 * Charge « ws » une seule fois. Renvoie null (sans lever) si le module est
 * absent : le relais bascule alors sur le long-polling HTTPS seul.
 */
function loadWebSocketServer() {
  if (webSocketServerLoading) return webSocketServerLoading;
  webSocketServerLoading = import("ws")
    .then((mod) => mod.WebSocketServer ?? mod.default ?? null)
    .catch((err) => {
      console.warn(
        "[theatronic-relay] module « ws » introuvable (%s) : transport WebSocket " +
          "désactivé, le relais utilise uniquement le long-polling HTTPS. " +
          "Installez-le avec « npm install ».",
        err?.code || err?.message || "erreur inconnue",
      );
      return null;
    });
  return webSocketServerLoading;
}

function relayToken() {
  return String(process.env.NOEL_RELAY_TOKEN || "").trim();
}

function tokenMatches(expected, provided) {
  const a = Buffer.from(String(expected), "utf8");
  const b = Buffer.from(String(provided || ""), "utf8");
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

function authorized(req) {
  const token = relayToken();
  if (!token) return false;
  return tokenMatches(token, req.get("x-relay-token") || req.query?.token);
}

export function readRelayStatus() {
  const configured = Boolean(relayToken());
  const socketOpen = state.socket?.readyState === 1;
  const polling = Date.now() - state.lastPollAt < POLL_ONLINE_MS;
  return {
    configured,
    connected: socketOpen || polling,
    transport: socketOpen ? "wss" : polling ? "https" : "none",
    lastHello: state.lastHello,
    lastAck: state.lastAck,
  };
}

function removeWaiter(waiter) {
  const index = state.waiters.indexOf(waiter);
  if (index >= 0) state.waiters.splice(index, 1);
}

function flushWaiters() {
  while (state.queue.length > 0 && state.waiters.length > 0) {
    const waiter = state.waiters.shift();
    clearTimeout(waiter.timer);
    waiter.deliver();
  }
}

function failPending(requestId, message) {
  const entry = state.pending.get(requestId);
  if (!entry) return false;
  clearTimeout(entry.timer);
  state.pending.delete(requestId);
  entry.reject(new RelayError(message, 502));
  return true;
}

function settle(requestId, ok, message) {
  const entry = state.pending.get(requestId);
  if (!entry) return false;
  clearTimeout(entry.timer);
  state.pending.delete(requestId);
  state.lastAck = { at: new Date().toISOString(), ok, message };
  if (ok) entry.resolve(message);
  else entry.reject(new RelayError(message || "Le Raspberry Pi a signalé un échec.", 502));
  return true;
}

/**
 * Envoie une commande au Pi par le relais et attend son acquittement.
 * Rejette avec une RelayError si le Pi n'est pas joignable ou ne répond pas.
 */
export async function sendViaRelay(command) {
  if (!relayToken()) {
    throw new RelayError("Relais non configuré sur le serveur.", 503);
  }

  const wire = {
    type: "command",
    requestId: randomUUID(),
    id: command.id,
    byte: command.byte,
    label: command.label,
    sentAt: new Date().toISOString(),
  };

  const acknowledged = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(wire.requestId);
      reject(new RelayError("Le Raspberry Pi n'a pas confirmé la commande.", 504));
    }, ACK_TIMEOUT_MS);
    state.pending.set(wire.requestId, { resolve, reject, timer });
  });

  if (state.socket?.readyState === 1) {
    state.socket.send(JSON.stringify(wire), (err) => {
      if (err) failPending(wire.requestId, "Connexion au Raspberry Pi interrompue.");
    });
  } else if (Date.now() - state.lastPollAt < POLL_ONLINE_MS) {
    if (state.queue.length >= MAX_QUEUE) {
      failPending(wire.requestId, "Le Raspberry Pi accumule les commandes, réessayez.");
    } else {
      state.queue.push(wire);
      flushWaiters();
    }
  } else {
    failPending(wire.requestId, "Le Raspberry Pi n'est pas connecté au relais.");
  }

  return acknowledged;
}

function attachSocket(ws) {
  if (state.socket && state.socket !== ws) {
    try {
      state.socket.close(4001, "Remplacé par une nouvelle connexion");
    } catch {
      /* déjà fermé */
    }
  }
  state.socket = ws;
  ws.isAlive = true;

  const heartbeat = setInterval(() => {
    if (!ws.isAlive) {
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      /* ignoré, la fermeture suit */
    }
  }, HEARTBEAT_MS);

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", (raw) => {
    ws.isAlive = true;
    let msg;
    try {
      msg = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }

    if (msg?.type === "hello") {
      state.lastHello = {
        at: new Date().toISOString(),
        version: msg.version ?? null,
        module: typeof msg.module === "string" ? msg.module.slice(0, 80) : null,
        transport: typeof msg.transport === "string" ? msg.transport.slice(0, 20) : null,
      };
      console.log("[theatronic-relay] Raspberry connecté", state.lastHello);
      return;
    }

    if (msg?.type === "ack" && typeof msg.requestId === "string") {
      const message = typeof msg.message === "string" ? msg.message.slice(0, 300) : "";
      settle(msg.requestId, Boolean(msg.ok), message);
      return;
    }

    if (msg?.type === "ping") {
      try {
        ws.send(JSON.stringify({ type: "pong" }));
      } catch {
        /* ignoré */
      }
    }
  });

  ws.on("close", () => {
    clearInterval(heartbeat);
    if (state.socket === ws) state.socket = null;
    // Sans Pi, les commandes en attente ne seront jamais acquittées.
    for (const requestId of [...state.pending.keys()]) {
      failPending(requestId, "Le Raspberry Pi s'est déconnecté avant de confirmer.");
    }
    console.log("[theatronic-relay] Raspberry déconnecté");
  });

  ws.on("error", (err) => {
    console.error("[theatronic-relay] erreur WebSocket :", err.message);
  });

  try {
    ws.send(JSON.stringify({ type: "ready", serverTime: new Date().toISOString() }));
  } catch {
    /* la fermeture suivra */
  }
}

/**
 * Branche le relais WebSocket sur le serveur HTTP Express.
 * Sans NOEL_RELAY_TOKEN, aucun point d'entrée n'est exposé.
 * Sans le module « ws », l'upgrade est refusé proprement (503) et le
 * long-polling HTTPS reste le seul transport disponible.
 */
export function attachTheatronicRelay(httpServer) {
  if (!relayToken() || upgradeHandlerInstalled) return;
  upgradeHandlerInstalled = true;

  httpServer.on("upgrade", (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, "http://relay.local");
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== RELAY_PATH) {
      socket.destroy();
      return;
    }
    if (!tokenMatches(relayToken(), url.searchParams.get("token"))) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      return;
    }
    const wss = state.wss;
    if (!wss) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  loadWebSocketServer().then((WebSocketServer) => {
    if (!WebSocketServer) return;
    const wss = new WebSocketServer({ noServer: true });
    wss.on("connection", (ws) => attachSocket(ws));
    state.wss = wss;
    console.log("[theatronic-relay] relais WSS actif sur", RELAY_PATH);
  });
}

/** Routes de repli HTTPS (long-polling) pour les hébergeurs sans WebSocket. */
export function registerRelayRoutes(app) {
  app.get(POLL_PATH, (req, res) => {
    if (!authorized(req)) return res.status(401).json({ ok: false, error: "Jeton de relais invalide." });
    state.lastPollAt = Date.now();
    res.set("Cache-Control", "no-store");

    const deliver = () => {
      if (res.writableEnded) return;
      res.json({ ok: true, commands: state.queue.splice(0, 10), serverTime: new Date().toISOString() });
    };

    if (state.queue.length > 0) return deliver();

    const waiter = { res, deliver, timer: null };
    waiter.timer = setTimeout(() => {
      removeWaiter(waiter);
      deliver();
    }, POLL_HOLD_MS);
    state.waiters.push(waiter);
    res.on("close", () => {
      clearTimeout(waiter.timer);
      removeWaiter(waiter);
    });
  });

  app.post(ACK_PATH, (req, res) => {
    if (!authorized(req)) return res.status(401).json({ ok: false, error: "Jeton de relais invalide." });
    const { requestId, ok, message } = req.body || {};
    if (typeof requestId !== "string" || !requestId) {
      return res.status(400).json({ ok: false, error: "requestId manquant." });
    }
    const matched = settle(requestId, Boolean(ok), typeof message === "string" ? message.slice(0, 300) : "");
    return res.json({ ok: true, matched });
  });
}
