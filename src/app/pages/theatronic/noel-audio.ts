export type AudioCategory = "music" | "ambience" | "effects";

export type AudioTrack = {
  id: string;
  file: string;
  category: AudioCategory;
  /** Compensation de niveau : les fichiers sources n'ont pas tous la même sonie. */
  gain?: number;
  /**
   * Durée du recouvrement, en secondes, appliqué à chaque raccord de boucle.
   * À renseigner sur les fichiers qui possèdent un fondu d'entrée/sortie enregistré
   * dans le MP3 : sans recouvrement, `loop` rejoue la fin éteinte puis le début
   * silencieux, ce qui produit un trou audible à chaque tour.
   */
  crossfadeSeconds?: number;
};

type PlaybackOptions = {
  when?: number;
  loop?: boolean;
  fadeInSeconds?: number;
  fadeOutAt?: number;
  fadeOutSeconds?: number;
  volume?: number;
  generation?: number;
};

type Playback = {
  /** Une entrée par segment planifié : une seule pour une lecture simple, plusieurs pour une boucle enchaînée. */
  sources: AudioBufferSourceNode[];
  gain: GainNode;
  baseVolume: number;
};

// `gain` compense les écarts de sonie mesurés sur les sources (référence : musique à -16 LUFS).
// Le feu de bois est un enregistrement très dynamique, limité en crête : il ne peut pas monter
// plus haut sans être écrasé, d'où la compensation appliquée ici.
export const NOEL_TRACKS: AudioTrack[] = [
  // `lever_soleil.mp3` et `ambiance_matin.mp3` se terminent par un fondu enregistré :
  // sans recouvrement, leur boucle laisse un silence de 3 à 4 s à chaque raccord.
  // `ambiance_matin.mp3` (11,5 s) possède un fondu de sortie enregistré d'environ 4 s :
  // recouvrement demandé à 4 s, plafonné à `durée / 3` = 3,83 s par le moteur.
  { id: "sunrise-music", file: "lever_soleil.mp3", category: "music", gain: 0.85, crossfadeSeconds: 2 },
  // Le coucher de soleil utilise `ambiance_matin.mp3` (morceau distinct de `lever_soleil.mp3`)
  // pour ne pas réentendre la même musique que le lever. Repasser sur `coucher_soleil.mp3`
  // dès qu'un vrai morceau de coucher sera fourni.
  { id: "sunset-music", file: "ambiance_matin.mp3", category: "music", gain: 1, crossfadeSeconds: 4 },
  { id: "morning", file: "ambiance_matin.mp3", category: "ambience", gain: 1, crossfadeSeconds: 4 },
  { id: "night", file: "ambiance_nuit.mp3", category: "ambience", gain: 1.2, crossfadeSeconds: 1.5 },
  { id: "fire", file: "feu_bois.mp3", category: "ambience", gain: 1.5 },
  { id: "sleigh-bells", file: "grelots_traineau.mp3", category: "effects", gain: 0.8 },
  { id: "gifts", file: "distribution.mp3", category: "effects", gain: 1.1 },
  { id: "day-ding", file: "jour_ding.mp3", category: "effects", gain: 1 },
  { id: "ui-ok", file: "ui_ok.mp3", category: "effects", gain: 0.5 },
];

export const NOEL_TIMELINE = {
  sunrise: {
    dayAtSeconds: 12,
    alternationEverySeconds: 5,
    // TFT drawing times are not measured; adjust these values after observing the hardware.
    drawingDelaySeconds: 0,
  },
  sunset: {
    nightAtSeconds: 12,
    sleighAtSeconds: 17,
    santaAtSeconds: 22,
    nightDrawingSeconds: 0,
    sleighDrawingSeconds: 0,
    musicFadeSeconds: 5,
  },
} as const;

const CATEGORY_DEFAULTS: Record<AudioCategory, number> = {
  music: 0.75,
  ambience: 0.45,
  effects: 0.8,
};

export class NoelAudioEngine {
  private context: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private readonly categoryGains = new Map<AudioCategory, GainNode>();
  // Caches indexés par nom de fichier : deux pistes peuvent partager une même source
  // (ex. `morning` et `sunset-music`) sans la télécharger ni la décoder deux fois.
  private readonly buffers = new Map<string, Promise<AudioBuffer>>();
  private readonly audioData = new Map<string, Promise<ArrayBuffer>>();
  private readonly playbacks = new Map<string, Set<Playback>>();
  /** Minuteurs qui réalimentent les boucles enchaînées, un par piste. */
  private readonly loopTimers = new Map<string, number>();
  private readonly trackVolumes = new Map<string, number>();
  private readonly categoryVolumes = new Map<AudioCategory, number>(Object.entries(CATEGORY_DEFAULTS) as [AudioCategory, number][]);
  private masterVolume = 0.8;
  private generation = 0;
  private readonly onStateChange: (state: string) => void;

  constructor(onStateChange: (state: string) => void) {
    this.onStateChange = onStateChange;
  }

  get state(): string {
    return this.context?.state ?? "non initialisé";
  }

  get currentTime(): number {
    return this.context?.currentTime ?? 0;
  }

  async preload(tracks: AudioTrack[]): Promise<void> {
    await Promise.all(tracks.map((track) => this.loadData(track).catch(() => undefined)));
  }

  /**
   * Décode à l'avance les pistes d'un scénario. Le décodage est asynchrone : sans cette
   * étape, `startTrack` décale son démarrage de la durée du décodage et deux pistes
   * censées partir ensemble se désynchronisent.
   */
  async warm(trackIds: string[]): Promise<void> {
    if (!this.context) return;
    const tracks = trackIds
      .map((id) => NOEL_TRACKS.find((track) => track.id === id))
      .filter((track): track is AudioTrack => Boolean(track));
    await Promise.all(tracks.map((track) => this.load(track).catch(() => undefined)));
  }

  async activate(): Promise<void> {
    if (!this.context) {
      const AudioContextConstructor = window.AudioContext;
      if (!AudioContextConstructor) {
        this.onStateChange("Web Audio indisponible");
        throw new Error("Ce navigateur ne prend pas en charge l'audio Web.");
      }

      this.context = new AudioContextConstructor();
      this.masterGain = this.context.createGain();
      this.masterGain.gain.value = this.masterVolume;
      this.masterGain.connect(this.context.destination);
      for (const category of Object.keys(CATEGORY_DEFAULTS) as AudioCategory[]) {
        const gain = this.context.createGain();
        gain.gain.value = this.categoryVolumes.get(category) ?? 1;
        gain.connect(this.masterGain);
        this.categoryGains.set(category, gain);
      }
      this.context.addEventListener("statechange", () => this.onStateChange(this.state));
    }

    if (this.context.state !== "running") await this.context.resume();
    this.onStateChange(this.state);
  }

  beginScenario(): number {
    this.generation += 1;
    this.stopPlaybacks(0.35);
    return this.generation;
  }

  isCurrentScenario(generation: number): boolean {
    return generation === this.generation;
  }

  stopAll(): void {
    this.generation += 1;
    this.stopPlaybacks(0.25);
  }

  async startTrack(trackId: string, options: PlaybackOptions = {}): Promise<void> {
    const track = NOEL_TRACKS.find((item) => item.id === trackId);
    if (!track || !this.context) return;

    const generation = options.generation ?? this.generation;
    const buffer = await this.load(track).catch(() => undefined);
    if (!buffer) {
      console.warn(`[THEATRONIC] Piste « ${trackId} » ignorée : ${track.file} indisponible.`);
      return;
    }
    if (generation !== this.generation || this.context.state !== "running") {
      // Abandon silencieux fréquent : AudioContext encore suspendu (Safari) ou scénario remplacé
      // pendant le décodage. Sans trace explicite, le symptôme est « je n'entends rien ».
      console.warn(
        `[THEATRONIC] Piste « ${trackId} » non démarrée (scénario ${generation !== this.generation ? "remplacé" : "actif"}, contexte « ${this.context.state} »).`,
      );
      return;
    }

    const context = this.context;
    const when = Math.max(options.when ?? context.currentTime, context.currentTime + 0.02);
    const baseVolume = (options.volume ?? 1) * (track.gain ?? 1);
    const volume = baseVolume * (this.trackVolumes.get(trackId) ?? 1);

    // Ce gain porte l'enveloppe globale de la piste (volume, fondu d'entrée, fondu de sortie).
    // Il reste unique même lorsque la lecture est découpée en plusieurs segments enchaînés.
    const gain = context.createGain();
    gain.connect(this.categoryGains.get(track.category)!);

    if (options.fadeInSeconds && options.fadeInSeconds > 0) {
      gain.gain.setValueAtTime(0, when);
      gain.gain.linearRampToValueAtTime(volume, when + options.fadeInSeconds);
    } else {
      gain.gain.setValueAtTime(volume, when);
    }
    const fadeAt = options.fadeOutAt !== undefined && options.fadeOutSeconds !== undefined
      ? Math.max(when, options.fadeOutAt)
      : undefined;
    if (fadeAt !== undefined && options.fadeOutSeconds !== undefined) {
      gain.gain.setValueAtTime(volume, fadeAt);
      gain.gain.linearRampToValueAtTime(0, fadeAt + options.fadeOutSeconds);
    }

    const trackPlaybacks = this.playbacks.get(trackId) ?? new Set<Playback>();
    this.playbacks.set(trackId, trackPlaybacks);
    const playback: Playback = { sources: [], gain, baseVolume };
    trackPlaybacks.add(playback);

    // Fin naturelle d'une piste simple : on retire la lecture dès que ses segments sont terminés.
    let remaining = 0;
    const release = () => {
      remaining -= 1;
      if (remaining > 0) return;
      // Une boucle enchaînée est réalimentée par `loopTimers` : ne pas libérer tant qu'elle vit.
      if (this.loopTimers.has(trackId)) return;
      trackPlaybacks.delete(playback);
      if (trackPlaybacks.size === 0) this.playbacks.delete(trackId);
      gain.disconnect();
    };
    const register = (source: AudioBufferSourceNode) => {
      remaining += 1;
      playback.sources.push(source);
      source.addEventListener("ended", release, { once: true });
    };

    // Un recouvrement n'a de sens que si le fichier est nettement plus long que le fondu.
    // Plafond `duration / 3` : c'est le maximum physique, au-delà le fondu d'entrée du
    // segment suivant dépasserait la moitié du pas d'enchaînement.
    const crossfade = options.loop
      ? Math.min(Math.max(track.crossfadeSeconds ?? 0, 0), buffer.duration / 3)
      : 0;

    if (crossfade > 0.05) {
      const endAt = fadeAt !== undefined && options.fadeOutSeconds !== undefined
        ? fadeAt + options.fadeOutSeconds
        : Number.POSITIVE_INFINITY;
      this.scheduleCrossfadedLoop(trackId, buffer, gain, {
        when,
        crossfade,
        fadeInSeconds: options.fadeInSeconds ?? 0,
        endAt,
        register,
      });
      return;
    }

    const source = context.createBufferSource();
    source.buffer = buffer;
    source.loop = options.loop ?? false;
    source.connect(gain);
    register(source);
    source.start(when);
    if (fadeAt !== undefined && options.fadeOutSeconds !== undefined) {
      source.stop(fadeAt + options.fadeOutSeconds + 0.02);
    }
  }

  /**
   * Enchaîne un fichier en boucle sans interruption audible.
   *
   * `loop = true` rejoue la fin du fichier telle quelle : sur un MP3 dont le fondu de sortie
   * est enregistré (c'est le cas de `ambiance_matin.mp3` et de `lever_soleil.mp3`), chaque
   * tour repasse par plusieurs secondes de silence. On découpe donc la lecture en segments
   * qui se recouvrent de `crossfade` secondes, le gain montant de l'un croisant exactement
   * le gain descendant de l'autre (somme constante, donc aucun trou).
   */
  private scheduleCrossfadedLoop(
    trackId: string,
    buffer: AudioBuffer,
    destination: GainNode,
    options: {
      when: number;
      crossfade: number;
      fadeInSeconds: number;
      endAt: number;
      register: (source: AudioBufferSourceNode) => void;
    },
  ): void {
    const context = this.context;
    if (!context) return;

    const { when, crossfade, endAt, register } = options;
    const step = buffer.duration - crossfade;
    const firstRise = Math.min(Math.max(options.fadeInSeconds, 0), step * 0.5);
    // On garde toujours ~90 s planifiées d'avance : assez pour ne jamais dépendre de la
    // précision d'un setTimeout, et réalimenté bien avant la fin de la fenêtre.
    const windowSeconds = 90;
    const refillMilliseconds = (windowSeconds - 20) * 1000;

    const previous = this.loopTimers.get(trackId);
    if (previous !== undefined) window.clearTimeout(previous);

    // Fondu croisé à puissance constante : les deux segments ne sont pas corrélés (même
    // fichier à des instants différents), un croisement linéaire creuserait un trou audible.
    const curvePoints = 32;
    const riseCurve = new Float32Array(curvePoints);
    const fallCurve = new Float32Array(curvePoints);
    for (let point = 0; point < curvePoints; point += 1) {
      const ratio = point / (curvePoints - 1);
      riseCurve[point] = Math.sin((ratio * Math.PI) / 2);
      fallCurve[point] = Math.cos((ratio * Math.PI) / 2);
    }

    const plan = (fromIndex: number, until: number): number => {
      let index = fromIndex;
      for (; when + index * step < Math.min(until, endAt); index += 1) {
        const start = when + index * step;
        const rise = index === 0 ? firstRise : crossfade;
        const fall = start + step;

        const segmentGain = context.createGain();
        if (rise > 0) {
          segmentGain.gain.setValueCurveAtTime(riseCurve, start, rise);
        } else {
          segmentGain.gain.setValueAtTime(1, start);
        }
        segmentGain.gain.setValueCurveAtTime(fallCurve, fall, crossfade);

        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(segmentGain);
        segmentGain.connect(destination);
        source.start(start);
        register(source);
        source.addEventListener("ended", () => {
          source.disconnect();
          segmentGain.disconnect();
        }, { once: true });
      }
      return index;
    };

    const arm = (fromIndex: number): void => {
      const nextIndex = plan(fromIndex, when + fromIndex * step + windowSeconds);
      if (when + nextIndex * step >= endAt) {
        this.loopTimers.delete(trackId);
        return;
      }
      this.loopTimers.set(trackId, window.setTimeout(() => arm(nextIndex), refillMilliseconds));
    };

    arm(0);
  }

  /** Joue un effet ponctuel (retour d'appui, transition) sans interrompre le scénario. */
  async playEffect(
    trackId: string,
    options: { volume?: number; delaySeconds?: number; when?: number; generation?: number } = {},
  ): Promise<void> {
    if (!this.context) {
      try {
        await this.activate();
      } catch {
        return;
      }
    }
    if (!this.context) return;
    if (this.context.state === "suspended") {
      try {
        await this.context.resume();
      } catch {
        return;
      }
    }
    // `when` est une position sur l'horloge audio, comme pour `startTrack` : c'est la seule
    // base de temps stable pour caler un effet sur une chronologie. `delaySeconds` reste
    // relatif à l'instant de l'appel et ne sert qu'aux retours d'interface.
    const when = options.when ?? this.context.currentTime + Math.max(0, options.delaySeconds ?? 0);
    await this.startTrack(trackId, { when, volume: options.volume, generation: options.generation });
  }

  stopTrack(trackId: string, fadeOutSeconds = 0.25): void {
    const timer = this.loopTimers.get(trackId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.loopTimers.delete(trackId);
    }
    const playbacks = this.playbacks.get(trackId);
    if (!playbacks || !this.context) return;
    for (const playback of playbacks) this.fadeOut(playback, fadeOutSeconds);
  }

  setMasterVolume(volume: number): void {
    this.masterVolume = this.clamp(volume);
    if (this.masterGain && this.context) {
      this.masterGain.gain.setTargetAtTime(this.masterVolume, this.context.currentTime, 0.02);
    }
  }

  setCategoryVolume(category: AudioCategory, volume: number): void {
    const value = this.clamp(volume);
    this.categoryVolumes.set(category, value);
    const gain = this.categoryGains.get(category);
    if (gain && this.context) gain.gain.setTargetAtTime(value, this.context.currentTime, 0.02);
  }

  setTrackVolume(trackId: string, volume: number): void {
    const value = this.clamp(volume);
    this.trackVolumes.set(trackId, value);
    const playbacks = this.playbacks.get(trackId);
    if (playbacks && this.context) {
      for (const playback of playbacks) {
        playback.gain.gain.setTargetAtTime(playback.baseVolume * value, this.context.currentTime, 0.02);
      }
    }
  }

  private async load(track: AudioTrack): Promise<AudioBuffer> {
    let pending = this.buffers.get(track.file);
    if (!pending) {
      pending = this.loadData(track)
        .then((data) => {
          if (!this.context) throw new Error("AudioContext non initialisé");
          return this.context.decodeAudioData(data.slice(0));
        })
        .catch((error: unknown) => {
          this.buffers.delete(track.file);
          throw error;
        });
      this.buffers.set(track.file, pending);
    }
    return pending;
  }

  private async loadData(track: AudioTrack): Promise<ArrayBuffer> {
    let pending = this.audioData.get(track.file);
    if (!pending) {
      pending = fetch(`/sons/${encodeURIComponent(track.file)}`)
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.arrayBuffer();
        })
        .catch((error: unknown) => {
          this.audioData.delete(track.file);
          console.warn(`[THEATRONIC] Son indisponible (${track.file}) :`, error);
          throw error;
        });
      this.audioData.set(track.file, pending);
    }
    return pending;
  }

  private stopPlaybacks(fadeOutSeconds: number): void {
    for (const timer of this.loopTimers.values()) window.clearTimeout(timer);
    this.loopTimers.clear();
    for (const playbacks of this.playbacks.values()) {
      for (const playback of playbacks) this.fadeOut(playback, fadeOutSeconds);
    }
  }

  private fadeOut(playback: Playback, seconds: number): void {
    if (!this.context) return;
    const now = this.context.currentTime;
    playback.gain.gain.cancelScheduledValues(now);
    playback.gain.gain.setValueAtTime(playback.gain.gain.value, now);
    if (seconds > 0) {
      playback.gain.gain.linearRampToValueAtTime(0, now + seconds);
    }
    const stopAt = seconds > 0 ? now + seconds + 0.02 : now;
    // Une boucle enchaînée peut compter plusieurs segments : les arrêter tous, y compris
    // ceux déjà planifiés plus loin, sinon l'ancien scénario continue de jouer.
    for (const source of playback.sources) {
      try {
        source.stop(stopAt);
      } catch {
        // Source jamais démarrée ou déjà arrêtée : rien à faire.
      }
    }
  }

  private clamp(value: number): number {
    return Math.max(0, Math.min(1, value));
  }
}
