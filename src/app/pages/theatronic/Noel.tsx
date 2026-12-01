import { useCallback, useEffect, useState } from "react";
import { Lightbulb, LightbulbOff, Loader2, Snowflake, Sparkles } from "lucide-react";
import { TheatronicShell } from "./TheatronicShell";

type Command = { id: string; label: string };
type Group = { id: string; label: string; commands: Command[] };
type Config = { enabled: boolean; simulation: boolean; groups: Group[] };

type Feedback = { kind: "idle" | "sending" | "ok" | "error"; message?: string };

const iconFor = (id: string) => {
  if (id === "lights_on") return Lightbulb;
  if (id === "lights_off") return LightbulbOff;
  return Sparkles;
};

export function TheatronicNoel() {
  const [config, setConfig] = useState<Config | null>(null);
  const [feedback, setFeedback] = useState<Feedback>({ kind: "idle" });
  const [pending, setPending] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(false);

  useEffect(() => {
    const meta = document.createElement("meta");
    meta.name = "robots";
    meta.content = "noindex, nofollow";
    document.head.appendChild(meta);
    return () => meta.remove();
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/theatronic/noel/config")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("Configuration indisponible"))))
      .then((data: Config) => !cancelled && setConfig(data))
      .catch(() => !cancelled && setFeedback({ kind: "error", message: "Impossible de joindre le spectacle pour le moment." }));
    return () => {
      cancelled = true;
    };
  }, []);

  const send = useCallback(async (id: string) => {
    if (pending || cooldown) return;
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
      setFeedback({
        kind: "ok",
        message: data.simulation ? "Commande envoyée (mode démonstration)." : "Commande envoyée au spectacle !",
      });
      setCooldown(true);
      setTimeout(() => setCooldown(false), 1500);
    } catch (err) {
      setFeedback({ kind: "error", message: err instanceof Error ? err.message : "Erreur inconnue." });
    } finally {
      setPending(null);
    }
  }, [pending, cooldown]);

  const disabled = !config?.enabled || Boolean(pending) || cooldown;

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
            <Sparkles className="w-4 h-4" aria-hidden="true" /> Spectacle de Noël
          </p>
          <h1 className="text-4xl sm:text-5xl font-extrabold leading-tight mb-4">
            Commande le spectacle de Noël !
          </h1>
          <p className="text-[#546075] max-w-2xl mb-8">
            Depuis ton téléphone, allume et éteins les lumières du théâtre mécanique installé derrière la fenêtre.
            Chaque commande part vers le petit serveur du spectacle.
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
                    return (
                      <button
                        key={command.id}
                        type="button"
                        onClick={() => send(command.id)}
                        disabled={disabled && !isSending}
                        className="flex items-center justify-center gap-3 min-h-[64px] rounded-xl bg-[#f26430] px-5 py-4 text-base font-bold text-white transition hover:bg-[#d9531f] focus:outline-none focus-visible:ring-4 focus-visible:ring-[#f26430]/40 disabled:cursor-not-allowed disabled:opacity-50"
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
            Le spectacle est piloté par un petit robot. Un envoi réussi ne garantit pas que le mouvement a été exécuté :
            laisse-lui quelques secondes. Merci de ne pas enchaîner les commandes.
          </p>
        </div>
      </main>
    </TheatronicShell>
  );
}

export default TheatronicNoel;
