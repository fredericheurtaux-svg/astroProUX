import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Moon, Snowflake, Sparkles, Sun, Volume2 } from "lucide-react";
import { TheatronicShell } from "./TheatronicShell";
import { NOEL_TIMELINE, NOEL_TRACKS, NoelAudioEngine, type AudioCategory } from "./noel-audio";

type Command = { id: string; label: string };
type Group = { id: string; label: string; commands: Command[] };
type RelayStatus = {
  configured: boolean;
  connected: boolean;
  transport: "wss" | "https" | "none";
  lastHello: { at: string; module?: string | null } | null;
  lastAck: { at: string; ok: boolean; message: string } | null;
};
type Config = { enabled: boolean; simulation: boolean; relay?: RelayStatus; groups: Group[] };

type Feedback = { kind: "idle" | "sending" | "ok" | "error"; message?: string };

const iconFor = (id: string) => {
  if (id === "sunrise") return Sun;
  if (id === "sunset") return Moon;
  return Sparkles;
};

export function TheatronicNoel() {
  const audioRef = useRef<NoelAudioEngine | null>(null);
  const commandRequestRef = useRef(0);
  const [config, setConfig] = useState<Config | null>(null);
  const [feedback, setFeedback] = useState<Feedback>({ kind: "idle" });
  const [pending, setPending] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(false);
  const [scenario, setScenario] = useState<"sunrise" | "sunset" | null>(null);
  const [stage, setStage] = useState("En attente");
  const [audioState, setAudioState] = useState("Prêt — le son sera activé au premier appui");
  const [hidden, setHidden] = useState(document.hidden);
  const [volumes, setVolumes] = useState({
    master: 0.8,
    music: 0.75,
    ambience: 0.45,
    effects: 0.8,
    "sunrise-music": 1,
    "sunset-music": 1,
    morning: 1,
    night: 1,
    fire: 1,
    "sleigh-bells": 1,
    gifts: 1,
    "day-ding": 1,
    "ui-ok": 1,
  });

  if (!audioRef.current) audioRef.current = new NoelAudioEngine(setAudioState);
  const audio = audioRef.current;

  useEffect(() => {
    const meta = document.createElement("meta");
    meta.name = "robots";
    meta.content = "noindex, nofollow";
    document.head.appendChild(meta);
    return () => meta.remove();
  }, []);

  useEffect(() => {
    void audio.preload(NOEL_TRACKS);
    const onVisibilityChange = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [audio]);

  useEffect(() => {
    let cancelled = false;
    const load = () =>
      fetch("/api/theatronic/noel/config")
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error("Configuration indisponible"))))
        .then((data: Config) => !cancelled && setConfig(data))
        .catch(() => !cancelled && setFeedback({ kind: "error", message: "Impossible de joindre le spectacle pour le moment." }));
    void load();
    const intervalId = window.setInterval(load, 20_000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, []);

  useEffect(() => {
    if (!scenario) return;
    const startedAt = performance.now();
    const updateStage = () => {
      const elapsed = (performance.now() - startedAt) / 1000;
      if (scenario === "sunrise") {
        const { dayAtSeconds, alternationEverySeconds, drawingDelaySeconds } = NOEL_TIMELINE.sunrise;
        if (elapsed < dayAtSeconds) {
          setStage("Lever de soleil");
          return;
        }
        const interval = alternationEverySeconds + drawingDelaySeconds;
        const sequence = Math.floor((elapsed - dayAtSeconds) / interval);
        setStage(sequence % 2 === 0 ? "Jour — sapin et cadeaux" : "Jour — chalet");
        return;
      }

      const { nightAtSeconds, sleighAtSeconds, santaAtSeconds, nightDrawingSeconds, sleighDrawingSeconds } = NOEL_TIMELINE.sunset;
      const sleighAt = sleighAtSeconds + nightDrawingSeconds;
      const santaAt = santaAtSeconds + nightDrawingSeconds + sleighDrawingSeconds;
      if (elapsed < nightAtSeconds) setStage("Coucher de soleil");
      else if (elapsed < sleighAt) setStage("Nuit — feu de bois");
      else if (elapsed < santaAt) setStage("Arrivée du traîneau");
      else setStage("Père Noël — feu maintenu");
    };
    updateStage();
    const intervalId = window.setInterval(updateStage, 200);
    return () => window.clearInterval(intervalId);
  }, [scenario]);

  const transmit = useCallback(async (id: string): Promise<boolean> => {
    const requestId = ++commandRequestRef.current;
    setPending(id);
    setFeedback({ kind: "sending", message: "Envoi de la commande…" });
    try {
      const res = await fetch("/api/theatronic/noel/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "La commande n'a pas pu être envoyée.");
      }
      if (requestId === commandRequestRef.current) {
        setFeedback({
          kind: "ok",
          message: data.simulation ? "Commande envoyée (mode démonstration)." : "Commande envoyée au spectacle !",
        });
        void audio.playEffect("ui-ok");
        setCooldown(id !== "stop");
        if (id !== "stop") {
          window.setTimeout(() => {
            if (requestId === commandRequestRef.current) setCooldown(false);
          }, 1500);
        }
      }
      return true;
    } catch (err) {
      if (requestId === commandRequestRef.current) {
        setFeedback({ kind: "error", message: err instanceof Error ? err.message : "Erreur inconnue." });
      }
      return false;
    } finally {
      if (requestId === commandRequestRef.current) setPending(null);
    }
  }, [audio]);

  const launch = useCallback(async (id: "sunrise" | "sunset") => {
    if (pending || cooldown) return;
    const generation = audio.beginScenario();
    setScenario(id);
    setStage(id === "sunrise" ? "Lever de soleil" : "Coucher de soleil");

    const activationPromise = audio.activate();
    let commandPromise: Promise<boolean> | null = null;
    try {
      await activationPromise;
      // Décoder les pistes AVANT d'envoyer la commande : le décodage dure quelques dizaines
      // de millisecondes et, s'il tombait après l'envoi, le son partirait après les lumières.
      await audio.warm(id === "sunrise"
        ? ["sunrise-music", "morning", "day-ding"]
        : ["sunset-music", "night", "fire", "sleigh-bells", "gifts"]);
      // Repère unique de la chronologie : l'instant du départ de la commande vers l'Orion.
      // Tous les `when` ci-dessous sont exprimés en absolu sur cette même horloge, jamais
      // en délais relatifs, pour ne pas cumuler les temps de décodage.
      const now = audio.currentTime;
      commandPromise = transmit(id);
      if (id === "sunrise") {
        const timeline = NOEL_TIMELINE.sunrise;
        void audio.startTrack("sunrise-music", {
          when: now + 0.05,
          loop: true,
          fadeInSeconds: 2,
          generation,
        });
        void audio.startTrack("morning", { when: now + 0.05, loop: true, fadeInSeconds: 2, generation });
        // Repère sonore du passage au jour, calé sur le tracé du sapin (T+12 s).
        void audio.playEffect("day-ding", {
          when: now + timeline.dayAtSeconds,
          generation,
        });
      } else {
        const timeline = NOEL_TIMELINE.sunset;
        void audio.startTrack("night", {
          when: now + timeline.nightAtSeconds,
          loop: true,
          volume: 0.45,
          generation,
        });
        void audio.startTrack("fire", {
          when: now + timeline.nightAtSeconds,
          loop: true,
          volume: 0.65,
          generation,
        });
        void audio.startTrack("sleigh-bells", {
          when: now + timeline.sleighAtSeconds + timeline.nightDrawingSeconds,
          generation,
        });
        const santaAt = timeline.santaAtSeconds + timeline.nightDrawingSeconds + timeline.sleighDrawingSeconds;
        void audio.startTrack("sunset-music", {
          when: now + 0.05,
          loop: true,
          fadeInSeconds: 2,
          fadeOutAt: now + santaAt,
          fadeOutSeconds: timeline.musicFadeSeconds,
          generation,
        });
        void audio.startTrack("gifts", { when: now + santaAt, generation });
      }

      if (!await commandPromise) {
        // Le son sort du téléphone : on le laisse jouer même si l'Orion n'a pas reçu la
        // commande, sinon une panne du relais rend le spectacle entièrement muet.
        if (audio.isCurrentScenario(generation)) setStage("Audio seul — Raspberry injoignable");
      }
    } catch (err) {
      if (audio.isCurrentScenario(generation)) {
        audio.stopAll();
        setScenario(null);
        setStage("En attente");
        setFeedback({ kind: "error", message: err instanceof Error ? err.message : "Le moteur audio n'a pas pu démarrer." });
      }
      await commandPromise;
    }
  }, [audio, cooldown, pending, transmit]);

  const stop = useCallback(() => {
    audio.stopAll();
    setScenario(null);
    setStage("Arrêté");
    void transmit("stop");
  }, [audio, transmit]);

  const send = useCallback((id: string) => {
    if (id === "sunrise" || id === "sunset") {
      void launch(id);
    } else if (id === "stop") {
      stop();
    }
  }, [launch, stop]);

  const setVolume = (target: AudioCategory | "master" | string, value: number) => {
    setVolumes((current) => ({ ...current, [target]: value }));
    if (target === "master") audio.setMasterVolume(value);
    else if (target === "music" || target === "ambience" || target === "effects") audio.setCategoryVolume(target, value);
    else audio.setTrackVolume(target, value);
  };
  const disabled = !config?.enabled || Boolean(pending) || cooldown;
  const renderVolume = (label: string, category: AudioCategory | "master" | string) => (
    <label key={category} className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 text-sm">
      <span>{label}</span>
      <span className="text-xs tabular-nums text-[#546075]">{Math.round((volumes[category as keyof typeof volumes] ?? 1) * 100)} %</span>
      <input
        className="col-span-2 w-full accent-[#f26430]"
        type="range"
        min="0"
        max="1"
        step="0.01"
        value={volumes[category as keyof typeof volumes] ?? 1}
        aria-label={label}
        onChange={(event) => setVolume(category, Number(event.currentTarget.value))}
      />
    </label>
  );

  return (
    <TheatronicShell title="Commande le spectacle de Noël">
      <main className="relative overflow-hidden">
        <div aria-hidden="true" className="pointer-events-none absolute inset-0">
          <div className="absolute -top-24 -right-16 w-72 h-72 rounded-full bg-[#f26430]/15 blur-3xl" />
          <Snowflake className="absolute top-10 right-8 w-16 h-16 text-[#0e9488]/25" />
          <Snowflake className="absolute top-40 left-6 w-10 h-10 text-[#f26430]/25" />
        </div>

        <div className="relative max-w-3xl mx-auto px-6 py-16 sm:py-20">
          <p className="inline-flex items-center gap-2 text-xs font-bold uppercase tracking-widest text-[#0e9488] mb-4">
            <Sparkles className="w-4 h-4" aria-hidden="true" /> Spectacle THEATRONIC de Noël
          </p>
          <h1 className="text-4xl sm:text-5xl font-extrabold leading-tight mb-4">
            Commande le spectacle de Noël !
          </h1>
          <p className="text-[#546075] max-w-2xl mb-8">
            Depuis ton téléphone, lance les séquences du spectacle. Le son est mixé ici, dans le navigateur, et les commandes partent vers le serveur du théâtre.
          </p>

          {config && !config.enabled && (
            <p role="alert" className="mb-6 rounded-xl border border-[#f26430]/40 bg-[#f26430]/10 px-4 py-3 text-sm text-[#8a3312]">
              Les commandes sont momentanément désactivées. Reviens un peu plus tard !
            </p>
          )}

          {config && config.simulation && (
            <p className="mb-6 rounded-xl border border-[#0e9488]/30 bg-[#0e9488]/10 px-4 py-3 text-sm text-[#0b6f68]">
              Mode démonstration : les commandes ne sont pas encore envoyées au matériel.
            </p>
          )}

          {config?.relay?.configured && (
            <p
              className={`mb-6 rounded-xl border px-4 py-3 text-sm ${
                config.relay.connected
                  ? "border-[#0e9488]/30 bg-[#0e9488]/10 text-[#0b6f68]"
                  : "border-[#f26430]/40 bg-[#f26430]/10 text-[#8a3312]"
              }`}
              role="status"
            >
              {config.relay.connected
                ? `Raspberry Pi connecté (${config.relay.transport === "wss" ? "WebSocket sécurisé" : "long-polling HTTPS"}).`
                : "Raspberry Pi non connecté au relais : les commandes seront refusées jusqu'à son retour."}
            </p>
          )}

          <div className="grid gap-6">
            {(config?.groups ?? []).map((group) => (
              <section key={group.id} aria-labelledby={`group-${group.id}`} className="rounded-2xl bg-white border border-[#eddacf] p-5 sm:p-6 shadow-sm">
                <h2 id={`group-${group.id}`} className="text-sm font-bold uppercase tracking-wider text-[#546075] mb-4">
                  {group.label}
                </h2>
                <div className="grid gap-3 sm:grid-cols-2">
                  {group.commands.map((command) => {
                    const Icon = iconFor(command.id);
                    const isSending = pending === command.id;
                    const isStop = command.id === "stop";
                    return (
                      <button
                        key={command.id}
                        type="button"
                        onClick={() => send(command.id)}
                        disabled={!config?.enabled || (!isStop && disabled) || (isStop && pending === "stop")}
                        className={`flex items-center justify-center gap-3 min-h-[64px] rounded-xl px-5 py-4 text-base font-bold text-white transition focus:outline-none focus-visible:ring-4 disabled:cursor-not-allowed disabled:opacity-50 ${
                          isStop
                            ? "bg-[#546075] hover:bg-[#3d485b] focus-visible:ring-[#546075]/40 sm:col-span-2"
                            : "bg-[#f26430] hover:bg-[#d9531f] focus-visible:ring-[#f26430]/40"
                        }`}
                      >
                        {isSending ? (
                          <Loader2 className="w-6 h-6 animate-spin" aria-hidden="true" />
                        ) : (
                          <Icon className="w-6 h-6" aria-hidden="true" />
                        )}
                        {command.label}
                      </button>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>

          <section aria-labelledby="audio-heading" className="mt-6 rounded-2xl bg-white border border-[#eddacf] p-5 sm:p-6 shadow-sm">
            <div className="flex items-center gap-2">
              <Volume2 className="w-5 h-5 text-[#0e9488]" aria-hidden="true" />
              <h2 id="audio-heading" className="text-sm font-bold uppercase tracking-wider text-[#546075]">Bande-son</h2>
            </div>
            <p className="mt-3 text-sm text-[#546075]" aria-live="polite">
              Scénario : <strong>{scenario === "sunrise" ? "Lever de soleil" : scenario === "sunset" ? "Coucher de soleil" : "aucun"}</strong>
              {" · "}Étape : <strong>{stage}</strong>
            </p>
            <p className="mt-1 text-xs text-[#546075]" role="status">
              Audio : {hidden ? "onglet en arrière-plan — le navigateur peut suspendre le son" : audioState}
            </p>
            <details className="mt-4">
              <summary className="cursor-pointer text-sm font-semibold text-[#162238]">Réglages du volume</summary>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                {renderVolume("Volume général", "master")}
                {renderVolume("Musique", "music")}
                {renderVolume("Ambiances", "ambience")}
                {renderVolume("Effets sonores", "effects")}
                {NOEL_TRACKS.map((track) => renderVolume(track.file.replaceAll("_", " ").replace(/\.(mp3|wav)$/i, ""), track.id))}
              </div>
            </details>
          </section>

          {!config && feedback.kind === "idle" && (
            <p className="mt-6 flex items-center gap-2 text-sm text-[#546075]">
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Connexion au spectacle…
            </p>
          )}

          <p
            role="status"
            aria-live="polite"
            className={`mt-6 min-h-[1.5rem] text-sm font-semibold ${
              feedback.kind === "error" ? "text-[#b3261e]" : feedback.kind === "ok" ? "text-[#0b6f68]" : "text-[#546075]"
            }`}
          >
            {feedback.message}
          </p>

          <p className="mt-10 text-xs text-[#546075]/80">
            Un envoi réussi ne confirme pas l'exécution matérielle. La synchronisation sonore est indicative : le temps de tracé du TFT peut varier. Le son est diffusé uniquement sur le téléphone qui lance le spectacle.
          </p>
        </div>
      </main>
    </TheatronicShell>
  );
}

export default TheatronicNoel;
