export type AudioCategory = "music" | "ambience" | "effects";

export type AudioTrack = {
  id: string;
  file: string;
  category: AudioCategory;
  /** Compensation de niveau : les fichiers sources n'ont pas tous la même sonie. */
  gain?: number;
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
  source: AudioBufferSourceNode;
  gain: GainNode;
  baseVolume: number;
};

// `gain` compense les écarts de sonie mesurés sur les sources (référence : musique à -16 LUFS).
// Le feu de bois est un enregistrement très dynamique, limité en crête : il ne peut pas monter
// plus haut sans être écrasé, d'où la compensation appliquée ici.
export const NOEL_TRACKS: AudioTrack[] = [
  { id: "sunrise-music", file: "lever_soleil.mp3", category: "music", gain: 0.85 },
  // Le coucher de soleil utilise `ambiance_matin.mp3` (morceau distinct de `lever_soleil.mp3`)
  // pour ne pas réentendre la même musique que le lever. Repasser sur `coucher_soleil.mp3`
  // dès qu'un vrai morceau de coucher sera fourni.
  { id: "sunset-music", file: "ambiance_matin.mp3", category: "music", gain: 1 },
  { id: "morning", file: "ambiance_matin.mp3", category: "ambience", gain: 1 },
  { id: "night", file: "ambiance_nuit.mp3", category: "ambience", gain: 1.2 },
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
    if (!buffer) return;
    if (generation !== this.generation || this.context.state !== "running") return;

    const context = this.context;
    const source = context.createBufferSource();
    const gain = context.createGain();
    const when = Math.max(options.when ?? context.currentTime, context.currentTime + 0.02);
    const baseVolume = (options.volume ?? 1) * (track.gain ?? 1);
    const volume = baseVolume * (this.trackVolumes.get(trackId) ?? 1);
    source.buffer = buffer;
    source.loop = options.loop ?? false;
    source.connect(gain);
    gain.connect(this.categoryGains.get(track.category)!);

    if (options.fadeInSeconds && options.fadeInSeconds > 0) {
      gain.gain.setValueAtTime(0, when);
      gain.gain.linearRampToValueAtTime(volume, when + options.fadeInSeconds);
    } else {
      gain.gain.setValueAtTime(volume, when);
    }
    if (options.fadeOutAt !== undefined && options.fadeOutSeconds !== undefined) {
      const fadeAt = Math.max(when, options.fadeOutAt);
      gain.gain.setValueAtTime(volume, fadeAt);
      gain.gain.linearRampToValueAtTime(0, fadeAt + options.fadeOutSeconds);
    }

    const playback = { source, gain, baseVolume };
    const trackPlaybacks = this.playbacks.get(trackId) ?? new Set<Playback>();
    trackPlaybacks.add(playback);
    this.playbacks.set(trackId, trackPlaybacks);
    source.addEventListener("ended", () => {
      trackPlaybacks.delete(playback);
      if (trackPlaybacks.size === 0) this.playbacks.delete(trackId);
      source.disconnect();
      gain.disconnect();
    }, { once: true });

    source.start(when);
    if (options.fadeOutAt !== undefined && options.fadeOutSeconds !== undefined) {
      source.stop(Math.max(when, options.fadeOutAt) + options.fadeOutSeconds + 0.02);
    }
  }

  /** Joue un effet ponctuel (retour d'appui, transition) sans interrompre le scénario. */
  async playEffect(trackId: string, options: { volume?: number; delaySeconds?: number; generation?: number } = {}): Promise<void> {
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
    const when = this.context.currentTime + Math.max(0, options.delaySeconds ?? 0);
    await this.startTrack(trackId, { when, volume: options.volume, generation: options.generation });
  }

  stopTrack(trackId: string, fadeOutSeconds = 0.25): void {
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
      playback.source.stop(now + seconds + 0.02);
    } else {
      playback.source.stop(now);
    }
  }

  private clamp(value: number): number {
    return Math.max(0, Math.min(1, value));
  }
}
