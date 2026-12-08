import dgram from "node:dgram";
import { RelayError, sendViaRelay, readRelayStatus, registerRelayRoutes, attachTheatronicRelay } from "./theatronic-relay.js";

// Ajouter une commande ici suffit : le frontend lit la liste via /api/theatronic/noel/config.
const COMMANDS = [
  { id: "sunrise", label: "Lever de soleil", byte: "S", group: "show" },
  { id: "sunset", label: "Coucher de soleil", byte: "C", group: "show" },
  { id: "stop", label: "Arrêter le spectacle", byte: "0", group: "show" },
];

const GROUPS = [{ id: "show", label: "Spectacle" }];

const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 12;
const MIN_INTERVAL_MS = 800;

function readConfig() {
  const enabled = String(process.env.NOEL_ENABLED ?? "true").toLowerCase() !== "false";
  const host = process.env.NOEL_UDP_HOST || "";
  const port = Number(process.env.NOEL_UDP_PORT || 1025);
  const relayConfigured = Boolean(String(process.env.NOEL_RELAY_TOKEN || "").trim());
  // Le repli UDP direct n'a de sens que si le serveur partage le réseau du module.
  // Par défaut on le désactive : renvoyer un succès alors que le Pi est absent serait trompeur.
  const allowUdpFallback = String(process.env.NOEL_ALLOW_UDP_FALLBACK ?? "false").toLowerCase() === "true";

  // NOEL_SIMULATION=auto (défaut) : simulation seulement si aucun moyen réel
  // (relais WSS ou UDP direct) n'est configuré.
  const simulationEnv = String(process.env.NOEL_SIMULATION ?? "auto").toLowerCase();
  const simulation = simulationEnv === "auto" ? !relayConfigured && !host : simulationEnv !== "false";

  return { enabled, simulation, host, port, relayConfigured, allowUdpFallback };
}

function sendUdp(command) {
  return new Promise((resolve, reject) => {
    const { host, port } = readConfig();
    if (!host) return reject(new Error("NOEL_UDP_HOST non configuré"));
    const socket = dgram.createSocket("udp4");
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("Délai d'envoi UDP dépassé"));
    }, 2000);

    socket.send(Buffer.from(command.byte, "utf8"), port, host, (err) => {
      clearTimeout(timer);
      socket.close();
      if (err) reject(err);
      else resolve();
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      try { socket.close(); } catch { /* déjà fermé */ }
      reject(err);
    });
  });
}

function createLimiter() {
  const hits = new Map();
  let lastSend = 0;

  return function check(key, { immediate = false, bypassWindow = false } = {}) {
    const now = Date.now();
    if (!immediate && now - lastSend < MIN_INTERVAL_MS) {
      return { ok: false, retryAfter: Math.ceil((MIN_INTERVAL_MS - (now - lastSend)) / 1000) };
    }
    const recent = (hits.get(key) || []).filter((t) => now - t < WINDOW_MS);
    if (!bypassWindow && recent.length >= MAX_PER_WINDOW) {
      hits.set(key, recent);
      return { ok: false, retryAfter: Math.ceil((WINDOW_MS - (now - recent[0])) / 1000) };
    }
    if (!bypassWindow) {
      recent.push(now);
      hits.set(key, recent);
    }
    if (hits.size > 500) {
      for (const [k, v] of hits) if (!v.some((t) => now - t < WINDOW_MS)) hits.delete(k);
    }
    lastSend = now;
    return { ok: true };
  };
}

export function registerTheatronicNoel(app, { siteUrl } = {}) {
  const limiter = createLimiter();
  const globalLimiter = createLimiter();

  registerRelayRoutes(app);

  // Protège des appels intersites ; la vraie barrière reste la liste blanche et la limitation.
  const sameOrigin = (req) => {
    const origin = req.headers.origin;
    if (!origin) return true; // clients sans Origin (curl) : filtrés par la limitation de débit
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch {
      return false;
    }
    if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(originHost)) return true;

    const forwarded = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
    const allowed = new Set([req.headers.host, forwarded, siteUrl ? new URL(siteUrl).host : null].filter(Boolean));
    return allowed.has(originHost);
  };

  app.get("/api/theatronic/noel/config", (req, res) => {
    const { enabled, simulation } = readConfig();
    res.set("Cache-Control", "no-store");
    res.json({
      enabled,
      simulation,
      relay: readRelayStatus(),
      groups: GROUPS.map((g) => ({
        ...g,
        commands: COMMANDS.filter((c) => c.group === g.id).map(({ id, label }) => ({ id, label })),
      })),
    });
  });

  app.post("/api/theatronic/noel/command", async (req, res) => {
    const config = readConfig();
    res.set("Cache-Control", "no-store");

    if (!config.enabled) {
      return res.status(503).json({ ok: false, error: "Les commandes sont momentanément désactivées." });
    }
    if (!sameOrigin(req)) {
      return res.status(403).json({ ok: false, error: "Origine non autorisée." });
    }

    const id = typeof req.body?.command === "string" ? req.body.command : "";
    const command = COMMANDS.find((c) => c.id === id);
    if (!command) {
      return res.status(400).json({ ok: false, error: "Commande inconnue." });
    }

    // Derrière le proxy Infomaniak, req.ip vaut souvent le proxy : on lit aussi x-forwarded-for.
    const forwardedFor = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    const clientKey = forwardedFor || req.ip || req.socket.remoteAddress || "anon";
    const isStop = command.id === "stop";
    const limit = limiter(clientKey, { immediate: isStop, bypassWindow: isStop });
    if (!limit.ok) {
      res.set("Retry-After", String(limit.retryAfter));
      return res.status(429).json({ ok: false, error: "Trop de commandes, patientez un instant.", retryAfter: limit.retryAfter });
    }
    const globalLimit = globalLimiter("all", { immediate: isStop, bypassWindow: isStop });
    if (!globalLimit.ok) {
      res.set("Retry-After", String(globalLimit.retryAfter));
      return res.status(429).json({ ok: false, error: "Le spectacle reçoit trop de demandes, réessayez dans un instant.", retryAfter: globalLimit.retryAfter });
    }

    if (config.simulation) {
      console.log(`[theatronic-noel] simulation : ${command.id} (${command.byte})`);
      return res.json({ ok: true, command: command.id, simulation: true, message: "Commande simulée : rien n'a été envoyé au module." });
    }

    // Priorité au relais sortant : le Pi se connecte au site, aucun port à ouvrir sur la box.
    if (config.relayConfigured) {
      const relay = readRelayStatus();
      if (relay.connected) {
        try {
          const message = await sendViaRelay(command);
          console.log(`[theatronic-noel] ${command.byte} transmis au Pi via ${relay.transport}`);
          return res.json({
            ok: true,
            command: command.id,
            simulation: false,
            relay: relay.transport,
            message: message || "Commande reçue par le Raspberry Pi (exécution non confirmée).",
          });
        } catch (err) {
          const status = err instanceof RelayError ? err.status : 502;
          console.error("[theatronic-noel] échec du relais :", err.message);
          return res.status(status).json({ ok: false, error: err.message || "Le Raspberry Pi n'a pas répondu." });
        }
      }
      if (!config.allowUdpFallback || !config.host) {
        return res.status(503).json({ ok: false, error: "Le Raspberry Pi n'est pas connecté au relais." });
      }
      console.warn("[theatronic-noel] relais inactif, repli sur l'envoi UDP direct (NOEL_ALLOW_UDP_FALLBACK=true)");
    }

    if (!config.host) {
      return res.status(503).json({ ok: false, error: "Aucun moyen d'envoi configuré (relais ou UDP)." });
    }

    try {
      await sendUdp(command);
      console.log(`[theatronic-noel] envoyé ${command.byte} à ${config.host}:${config.port}`);
      // Un envoi UDP réussi ne prouve pas que l'Auriga a exécuté la commande.
      return res.json({ ok: true, command: command.id, simulation: false, message: "Commande transmise au module (exécution non confirmée)." });
    } catch (err) {
      console.error("[theatronic-noel] échec UDP :", err.message);
      return res.status(502).json({ ok: false, error: "Le module n'a pas pu être joint." });
    }
  });
}

/** À appeler avec le serveur HTTP renvoyé par app.listen(). */
export function attachTheatronicNoelRelay(httpServer) {
  attachTheatronicRelay(httpServer);
}
