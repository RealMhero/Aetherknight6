import type { MapBiome } from './mapData';
import type { MonsterKind } from './progression';
import {
  getMonsterDeathSfxKey,
  type PlaySfxOptions,
  playSfx,
  type SfxKey,
  soundManager,
} from './soundManager';

export {
  getMonsterDeathSfxKey,
  playBgm,
  playSfx,
  soundManager,
  stopBgm,
  type AudioMixSettings,
  type BgmKey,
  type PlaySfxOptions,
  type SfxKey,
} from './soundManager';

/**
 * Last Chaos Sound Engine Architecture (ported from CSoundLibrary / CSoundObject / CSoundEffect / SndEnvFX)
 * - EAX Environment FX mapping per biome (SEFX_STONEROOM, SEFX_FOREST, SEFX_CAVE, SEFX_ARENA)
 * - Hotspot / Falloff 3D spatial attenuation + stereo panning + air-absorption bass/treble filter
 * - Master compressor + dry/wet reverb bus
 * - Optional external WAV/OGG/MP3 bank loader with procedural Last Chaos-inspired SFX synthesis fallback
 */
export type LastChaosEnvType =
  | 'SEFX_STONEROOM'
  | 'SEFX_FOREST'
  | 'SEFX_CAVE'
  | 'SEFX_ARENA';

export type SoundEffectKind =
  | 'sword_slash'
  | 'punch_whoosh'
  | 'shield_bash'
  | 'bow_draw'
  | 'bow_release'
  | 'crystal_hit'
  | 'footstep'
  | 'monster_hit'
  | 'monster_slain'
  | 'player_hurt'
  | 'jump'
  | 'land'
  | 'slide'
  | 'plunge_slam'
  | 'transform'
  | 'player_death'
  | 'revive'
  | 'lightning_bolt'
  | 'shield_throw'
  | 'shield_catch'
  | 'magic_circle'
  | 'divine_impact'
  | 'cage_compress'
  | 'level_up'
  | 'boss_spawn';

interface EnvPresetConfig {
  decaySec: number;
  wetMix: number;
  dryMix: number;
  lowpassHz: number;
  damping: number;
}

const ENV_PRESETS: Record<LastChaosEnvType, EnvPresetConfig> = {
  SEFX_STONEROOM: {
    decaySec: 0.85,
    wetMix: 0.17,
    dryMix: 0.94,
    lowpassHz: 3400,
    damping: 2.6,
  },
  SEFX_FOREST: {
    decaySec: 1.15,
    wetMix: 0.14,
    dryMix: 0.96,
    lowpassHz: 4600,
    damping: 3.1,
  },
  SEFX_CAVE: {
    decaySec: 1.95,
    wetMix: 0.34,
    dryMix: 0.88,
    lowpassHz: 2200,
    damping: 1.75,
  },
  SEFX_ARENA: {
    decaySec: 1.55,
    wetMix: 0.25,
    dryMix: 0.92,
    lowpassHz: 3000,
    damping: 2.1,
  },
};

export function biomeToSndEnvFx(biome: MapBiome): LastChaosEnvType {
  switch (biome) {
    case 'village':
      return 'SEFX_STONEROOM';
    case 'heaven_forest':
      return 'SEFX_FOREST';
    case 'demon_cave':
      return 'SEFX_CAVE';
    case 'ghost_wasteland':
      return 'SEFX_ARENA';
    case 'pharaoh_temple':
      return 'SEFX_STONEROOM';
    default:
      return 'SEFX_FOREST';
  }
}

export class SoundFX {
  private ctx: AudioContext | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private masterGain: GainNode | null = null;
  private dryBus: GainNode | null = null;
  private wetBus: GainNode | null = null;
  private envFilter: BiquadFilterNode | null = null;
  private convolver: ConvolverNode | null = null;
  private envIrCache = new Map<LastChaosEnvType, AudioBuffer>();

  private whiteNoiseBuf: AudioBuffer | null = null;
  private crackleNoiseBuf: AudioBuffer | null = null;
  private externalBuffers = new Map<string, AudioBuffer>();
  private lastPlayed = new Map<string, number>();

  private currentEnv: LastChaosEnvType = 'SEFX_STONEROOM';
  private _muted = soundManager.muted;
  private mixVolume = soundManager.masterVolume * soundManager.sfxVolume;

  constructor() {
    soundManager.subscribeAudioSettings((mix) => {
      this._muted = mix.muted;
      this.mixVolume = mix.masterVolume * mix.sfxVolume;
      this.syncMasterGain();
    });
  }

  private syncMasterGain(): void {
    if (this.masterGain && this.ctx) {
      try {
        const target = this._muted ? 0 : 0.92 * this.mixVolume;
        this.masterGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.02);
      } catch {
        // Ignore AudioContext error
      }
    }
  }

  public get muted(): boolean {
    return this._muted;
  }

  public set muted(val: boolean) {
    this._muted = Boolean(val);
    soundManager.muted = this._muted;
    this.syncMasterGain();
  }

  public playSfx(key: SfxKey, options?: PlaySfxOptions): boolean {
    if (this._muted) return false;
    return playSfx(key, options);
  }

  public unlock(): Promise<boolean> {
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return soundManager.unlock();
  }

  private ensureContext(): AudioContext | null {
    if (this._muted || this.mixVolume <= 0.001) return null;
    if (!this.ctx && typeof window !== 'undefined') {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        this.ctx = new AudioCtx();
        this.initMixerGraph(this.ctx);
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  private initMixerGraph(ctx: AudioContext): void {
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -14;
    compressor.knee.value = 18;
    compressor.ratio.value = 4.5;
    compressor.attack.value = 0.004;
    compressor.release.value = 0.16;

    const masterGain = ctx.createGain();
    masterGain.gain.value = this._muted ? 0 : 0.92 * this.mixVolume;

    const dryBus = ctx.createGain();
    const wetBus = ctx.createGain();
    const envFilter = ctx.createBiquadFilter();
    envFilter.type = 'lowpass';
    const convolver = ctx.createConvolver();

    dryBus.connect(masterGain);
    wetBus.connect(envFilter);
    envFilter.connect(convolver);
    convolver.connect(masterGain);
    masterGain.connect(compressor);
    compressor.connect(ctx.destination);

    this.compressor = compressor;
    this.masterGain = masterGain;
    this.dryBus = dryBus;
    this.wetBus = wetBus;
    this.envFilter = envFilter;
    this.convolver = convolver;

    this.applyEnvironmentPreset(this.currentEnv);
  }

  private buildImpulseResponse(ctx: AudioContext, env: LastChaosEnvType): AudioBuffer {
    const cached = this.envIrCache.get(env);
    if (cached) return cached;

    const preset = ENV_PRESETS[env];
    const length = Math.max(1024, Math.floor(ctx.sampleRate * preset.decaySec));
    const ir = ctx.createBuffer(2, length, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = ir.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        const t = i / length;
        const envelope = Math.pow(1 - t, preset.damping);
        // Subtle early-reflection taps mirroring EAX room geometry
        const tapBoost = i < ctx.sampleRate * 0.045 && i % 430 < 6 ? 1.55 : 1.0;
        data[i] = (Math.random() * 2 - 1) * envelope * tapBoost * 0.55;
      }
    }
    this.envIrCache.set(env, ir);
    return ir;
  }

  private applyEnvironmentPreset(env: LastChaosEnvType): void {
    this.currentEnv = env;
    if (!this.ctx || !this.dryBus || !this.wetBus || !this.envFilter || !this.convolver) return;

    const preset = ENV_PRESETS[env];
    const now = this.ctx.currentTime;
    this.dryBus.gain.setTargetAtTime(preset.dryMix, now, 0.04);
    this.wetBus.gain.setTargetAtTime(preset.wetMix, now, 0.04);
    this.envFilter.frequency.setTargetAtTime(preset.lowpassHz, now, 0.05);
    this.convolver.buffer = this.buildImpulseResponse(this.ctx, env);
  }

  public setEnvironment(biomeOrEnv: MapBiome | LastChaosEnvType): void {
    const env: LastChaosEnvType =
      biomeOrEnv === 'SEFX_STONEROOM' ||
      biomeOrEnv === 'SEFX_FOREST' ||
      biomeOrEnv === 'SEFX_CAVE' ||
      biomeOrEnv === 'SEFX_ARENA'
        ? biomeOrEnv
        : biomeToSndEnvFx(biomeOrEnv);
    this.applyEnvironmentPreset(env);
  }

  public getEnvironment(): LastChaosEnvType {
    return this.currentEnv;
  }

  /**
   * Optional external sound loader for Last Chaos .wav/.ogg/.mp3 files if supplied in public/audio/.
   */
  public async preloadExternalSounds(manifest: Record<string, string>): Promise<void> {
    if (typeof window === 'undefined' || typeof fetch === 'undefined') return;
    const ctx = this.ensureContext();
    if (!ctx) return;

    await Promise.all(
      Object.entries(manifest).map(async ([key, url]) => {
        if (this.externalBuffers.has(key)) return;
        try {
          const res = await fetch(url);
          if (!res.ok) return;
          const arr = await res.arrayBuffer();
          const decoded = await ctx.decodeAudioData(arr);
          this.externalBuffers.set(key, decoded);
        } catch {
          // Fallback to procedural synthesis if external asset is unavailable
        }
      }),
    );
  }

  public playExternalBuffer(key: string, volume = 0.75, pitchRate = 1.0, pan = 0): boolean {
    const ctx = this.ensureContext();
    const buffer = this.externalBuffers.get(key);
    if (!ctx || !buffer) return false;

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = Math.max(0.5, Math.min(2.0, pitchRate));

    const gain = ctx.createGain();
    gain.gain.value = Math.max(0, Math.min(1.5, volume));
    src.connect(gain);
    this.connectToBus(ctx, gain, pan, 1);
    src.start(ctx.currentTime);
    return true;
  }

  private connectToBus(
    ctx: AudioContext,
    sourceNode: AudioNode,
    pan = 0,
    distanceAtten = 1,
  ): void {
    const dryTarget = this.dryBus ?? ctx.destination;
    const wetTarget = this.wetBus;

    let tail: AudioNode = sourceNode;
    if (distanceAtten < 0.999) {
      const attenGain = ctx.createGain();
      attenGain.gain.value = Math.max(0.01, Math.min(1, distanceAtten));
      const airLpf = ctx.createBiquadFilter();
      airLpf.type = 'lowpass';
      airLpf.frequency.value = Math.max(580, 1400 + 9500 * distanceAtten);
      tail.connect(airLpf);
      airLpf.connect(attenGain);
      tail = attenGain;
    }

    if (Math.abs(pan) > 0.02 && typeof ctx.createStereoPanner === 'function') {
      const panner = ctx.createStereoPanner();
      panner.pan.value = Math.max(-1, Math.min(1, pan));
      tail.connect(panner);
      tail = panner;
    }

    tail.connect(dryTarget);
    if (wetTarget) {
      tail.connect(wetTarget);
    }
  }

  private canTrigger(key: string, minIntervalMs: number): boolean {
    const now = performance.now();
    const prev = this.lastPlayed.get(key) ?? 0;
    if (now - prev < minIntervalMs) return false;
    this.lastPlayed.set(key, now);
    return true;
  }

  private getNoiseBuffer(ctx: AudioContext, crackle = false): AudioBuffer {
    if (!crackle && this.whiteNoiseBuf) return this.whiteNoiseBuf;
    if (crackle && this.crackleNoiseBuf) return this.crackleNoiseBuf;

    const len = Math.floor(ctx.sampleRate * 0.65);
    const buffer = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    if (crackle) {
      for (let i = 0; i < len; i++) {
        const snap = i % 97 < 14 ? 1.45 : 0.72;
        data[i] = (Math.random() * 2 - 1) * snap;
      }
      this.crackleNoiseBuf = buffer;
    } else {
      for (let i = 0; i < len; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      this.whiteNoiseBuf = buffer;
    }
    return buffer;
  }

  /**
   * 3D SoundObject-style playback with Hotspot / Falloff attenuation + stereo panning
   * relative to the listener's yaw.
   */
  public play3D(
    effect: SoundEffectKind,
    listenerPos: { x: number; z: number },
    sourcePos: { x: number; z: number },
    listenerYaw: number,
    hotspotRadius = 6,
    falloffRadius = 38,
    comboStep = 1,
  ): void {
    const dx = sourcePos.x - listenerPos.x;
    const dz = sourcePos.z - listenerPos.z;
    const dist = Math.hypot(dx, dz);
    if (dist >= falloffRadius) return;

    const atten =
      dist <= hotspotRadius
        ? 1
        : Math.max(0.02, 1 - (dist - hotspotRadius) / Math.max(1, falloffRadius - hotspotRadius));
    // Project relative offset onto listener right-vector for stereo panning
    const rightX = Math.cos(listenerYaw);
    const rightZ = -Math.sin(listenerYaw);
    const pan =
      dist > 0.25 ? Math.max(-0.92, Math.min(0.92, (dx * rightX + dz * rightZ) / Math.max(6, dist))) : 0;

    switch (effect) {
      case 'sword_slash':
        this.playSwordSlash(comboStep, pan, atten);
        break;
      case 'punch_whoosh':
        this.playPunchWhoosh(comboStep, pan, atten);
        break;
      case 'shield_bash':
        this.playShieldBash(pan, atten);
        break;
      case 'bow_draw':
        this.playBowDraw(pan, atten);
        break;
      case 'bow_release':
        this.playBowRelease(pan, atten);
        break;
      case 'crystal_hit':
        this.playCrystalHit(pan, atten);
        break;
      case 'footstep':
        this.playFootstep(comboStep > 1, pan, atten);
        break;
      case 'monster_hit':
        this.playMonsterHit(pan, atten);
        break;
      case 'monster_slain':
        this.playMonsterSlain(pan, atten);
        break;
      case 'player_hurt':
        this.playPlayerHurt(pan, atten);
        break;
      case 'jump':
        this.playJump(pan, atten);
        break;
      case 'land':
        this.playLand(pan, atten);
        break;
      case 'slide':
        this.playSlide(pan, atten);
        break;
      case 'plunge_slam':
        this.playPlungeSlam(pan, atten);
        break;
      case 'transform':
        this.playTransform(comboStep > 0, pan, atten);
        break;
      case 'player_death':
        this.playPlayerDeath();
        break;
      case 'revive':
        this.playRevive();
        break;
      case 'lightning_bolt':
        this.playLightningBolt(1, pan, atten);
        break;
      case 'shield_throw':
        this.playShieldThrow(pan, atten);
        break;
      case 'shield_catch':
        this.playShieldCatch(pan, atten);
        break;
      case 'magic_circle':
        this.playMagicCircle(pan, atten);
        break;
      case 'divine_impact':
        this.playDivineImpact(pan, atten);
        break;
      case 'cage_compress':
        this.playCageCompress(pan, atten);
        break;
      case 'level_up':
        this.playLevelUp();
        break;
      case 'boss_spawn':
        this.playBossSpawn();
        break;
    }
  }

  public playPunchWhoosh(comboStep: number, pan = 0, atten = 1): void {
    if (this.playExternalBuffer('punch_whoosh', 0.55 * atten, 0.95 + comboStep * 0.05, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const dur = 0.14;
    const noise = ctx.createBufferSource();
    noise.buffer = this.getNoiseBuffer(ctx);

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(comboStep === 3 ? 340 : 490, now);
    filter.frequency.exponentialRampToValueAtTime(160, now + dur);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.16, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + dur);

    noise.connect(filter);
    filter.connect(gain);
    this.connectToBus(ctx, gain, pan, atten);
    noise.start(now, 0, dur);
  }

  public playSwordSlash(comboStep: number, pan = 0, atten = 1): void {
    const sfxKey: SfxKey =
      comboStep >= 3
        ? 'dual_sword_crit_slash'
        : comboStep === 2
          ? 'slash_combo_double'
          : 'dual_sword_slash_fast';
    if (this.playSfx(sfxKey, { volume: (comboStep >= 3 ? 0.84 : 0.75) * atten, pan })) return;
    if (this.playExternalBuffer(`sword_slash_${comboStep}`, 0.65 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    // Blade air-slice noise burst
    const dur = comboStep === 3 ? 0.23 : 0.16;
    const noise = ctx.createBufferSource();
    noise.buffer = this.getNoiseBuffer(ctx);

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = 1.35;
    filter.frequency.setValueAtTime(comboStep === 3 ? 960 : 1380, now);
    filter.frequency.exponentialRampToValueAtTime(290, now + dur);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.18, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + dur);

    noise.connect(filter);
    filter.connect(gain);
    this.connectToBus(ctx, gain, pan, atten);
    noise.start(now, 0, dur);

    // Classic RPG broadsword metallic steel ring overtone
    const ring = ctx.createOscillator();
    ring.type = 'triangle';
    ring.frequency.setValueAtTime(comboStep === 2 ? 1560 : 1780, now);
    ring.frequency.exponentialRampToValueAtTime(890, now + 0.15);
    const ringGain = ctx.createGain();
    ringGain.gain.setValueAtTime(0.052, now);
    ringGain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
    ring.connect(ringGain);
    this.connectToBus(ctx, ringGain, pan, atten);
    ring.start(now);
    ring.stop(now + 0.17);
  }

  public playShieldBash(pan = 0, atten = 1): void {
    if (this.playSfx('impact_snap_hit', { volume: 0.78 * atten, pan })) return;
    if (this.playExternalBuffer('shield_bash', 0.72 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(170, now);
    osc.frequency.exponentialRampToValueAtTime(48, now + 0.17);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.24, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.19);
    osc.connect(gain);
    this.connectToBus(ctx, gain, pan, atten);
    osc.start(now);
    osc.stop(now + 0.2);

    // Steel shield clang accent
    const clang = ctx.createOscillator();
    clang.type = 'sine';
    clang.frequency.setValueAtTime(640, now);
    clang.frequency.exponentialRampToValueAtTime(340, now + 0.11);
    const cGain = ctx.createGain();
    cGain.gain.setValueAtTime(0.07, now);
    cGain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
    clang.connect(cGain);
    this.connectToBus(ctx, cGain, pan, atten);
    clang.start(now);
    clang.stop(now + 0.13);
  }

  public playBowDraw(pan = 0, atten = 1): void {
    if (this.playExternalBuffer('bow_draw', 0.45 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(145, now);
    osc.frequency.linearRampToValueAtTime(228, now + 0.16);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.065, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
    osc.connect(gain);
    this.connectToBus(ctx, gain, pan, atten);
    osc.start(now);
    osc.stop(now + 0.19);
  }

  public playBowRelease(pan = 0, atten = 1): void {
    if (this.playSfx('bow_normal_shot', { volume: 0.72 * atten, pan })) return;
    if (this.playExternalBuffer('bow_release', 0.65 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const twang = ctx.createOscillator();
    twang.type = 'triangle';
    twang.frequency.setValueAtTime(265, now);
    twang.frequency.exponentialRampToValueAtTime(105, now + 0.16);
    const twangGain = ctx.createGain();
    twangGain.gain.setValueAtTime(0.18, now);
    twangGain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
    twang.connect(twangGain);
    this.connectToBus(ctx, twangGain, pan, atten);
    twang.start(now);
    twang.stop(now + 0.19);

    const dur = 0.22;
    const noise = ctx.createBufferSource();
    noise.buffer = this.getNoiseBuffer(ctx);
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = 3.2;
    filter.frequency.setValueAtTime(2150, now);
    filter.frequency.exponentialRampToValueAtTime(940, now + dur);
    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.14, now);
    nGain.gain.exponentialRampToValueAtTime(0.001, now + dur);
    noise.connect(filter);
    filter.connect(nGain);
    this.connectToBus(ctx, nGain, pan, atten);
    noise.start(now, 0, dur);
  }

  public playCrystalHit(pan = 0, atten = 1): void {
    if (this.playExternalBuffer('crystal_hit', 0.6 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.canTrigger('crystal', 35)) return;
    const now = ctx.currentTime;

    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(587.33, now);
    osc.frequency.exponentialRampToValueAtTime(1174.66, now + 0.18);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.18, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.32);

    osc.connect(gain);
    this.connectToBus(ctx, gain, pan, atten);
    osc.start(now);
    osc.stop(now + 0.34);
  }

  public playFootstep(isRun: boolean, pan = 0, atten = 1, surface: 'stone' | 'grass' = 'grass'): void {
    const sfxKey: SfxKey = surface === 'stone' ? 'run_stone_floor' : 'run_grass_soft';
    if (this.playSfx(sfxKey, { volume: (isRun ? 0.45 : 0.3) * atten, pan, cooldownMs: isRun ? 145 : 260 })) return;
    if (this.playExternalBuffer(isRun ? 'footstep_run' : 'footstep_walk', 0.35 * atten, 1.0, pan)) {
      return;
    }
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(isRun ? 115 : 88, now);
    osc.frequency.exponentialRampToValueAtTime(42, now + 0.06);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(isRun ? 0.055 : 0.032, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.065);

    osc.connect(gain);
    this.connectToBus(ctx, gain, pan, atten);
    osc.start(now);
    osc.stop(now + 0.07);
  }

  public playMonsterHit(pan = 0, atten = 1, isHeavy = false): void {
    const key: SfxKey = isHeavy ? 'impact_snap_hit' : 'slash_thud_short_1';
    if (this.playSfx(key, { volume: 0.74 * atten, pan })) return;
    if (this.playExternalBuffer('monster_hit', 0.65 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.canTrigger('hit', 35)) return;
    const now = ctx.currentTime;

    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(195, now);
    osc.frequency.exponentialRampToValueAtTime(52, now + 0.14);
    const lpf = ctx.createBiquadFilter();
    lpf.type = 'lowpass';
    lpf.frequency.setValueAtTime(1100, now);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.18, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.15);
    osc.connect(lpf);
    lpf.connect(gain);
    this.connectToBus(ctx, gain, pan, atten);
    osc.start(now);
    osc.stop(now + 0.16);
  }

  public playMonsterSlain(pan = 0, atten = 1, kind?: MonsterKind, isBoss = false): void {
    const deathKey = getMonsterDeathSfxKey(kind, isBoss);
    if (this.playSfx(deathKey, { volume: (isBoss ? 0.92 : 0.82) * atten, pan })) return;
    if (this.playExternalBuffer('monster_slain', 0.72 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.canTrigger('slain', 40)) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(250, now);
    osc.frequency.exponentialRampToValueAtTime(58, now + 0.36);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.24, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.38);
    osc.connect(gain);
    this.connectToBus(ctx, gain, pan, atten);
    osc.start(now);
    osc.stop(now + 0.39);
  }

  public playPlayerHurt(pan = 0, atten = 1): void {
    if (this.playSfx('thud_heavy_pulse', { volume: 0.56 * atten, pan, cooldownMs: 120 })) return;
    if (this.playExternalBuffer('player_hurt', 0.68 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'square';
    osc.frequency.setValueAtTime(135, now);
    osc.frequency.exponentialRampToValueAtTime(48, now + 0.18);
    const lpf = ctx.createBiquadFilter();
    lpf.type = 'lowpass';
    lpf.frequency.setValueAtTime(860, now);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.16, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.2);
    osc.connect(lpf);
    lpf.connect(gain);
    this.connectToBus(ctx, gain, pan, atten);
    osc.start(now);
    osc.stop(now + 0.21);
  }

  public playJump(pan = 0, atten = 1): void {
    if (this.playExternalBuffer('jump', 0.55 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const dur = 0.18;
    const noise = ctx.createBufferSource();
    noise.buffer = this.getNoiseBuffer(ctx);

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = 1.6;
    filter.frequency.setValueAtTime(280, now);
    filter.frequency.exponentialRampToValueAtTime(780, now + dur);

    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.01, now);
    nGain.gain.linearRampToValueAtTime(0.12, now + dur * 0.4);
    nGain.gain.exponentialRampToValueAtTime(0.001, now + dur);

    noise.connect(filter);
    filter.connect(nGain);
    this.connectToBus(ctx, nGain, pan, atten);
    noise.start(now, 0, dur);

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(140, now);
    osc.frequency.exponentialRampToValueAtTime(260, now + 0.12);
    const oGain = ctx.createGain();
    oGain.gain.setValueAtTime(0.075, now);
    oGain.gain.exponentialRampToValueAtTime(0.001, now + 0.13);
    osc.connect(oGain);
    this.connectToBus(ctx, oGain, pan, atten);
    osc.start(now);
    osc.stop(now + 0.14);
  }

  public playLand(pan = 0, atten = 1): void {
    if (this.playExternalBuffer('land', 0.55 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(105, now);
    osc.frequency.exponentialRampToValueAtTime(38, now + 0.1);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.11, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
    osc.connect(gain);
    this.connectToBus(ctx, gain, pan, atten);
    osc.start(now);
    osc.stop(now + 0.12);
  }

  public playSlide(pan = 0, atten = 1): void {
    if (this.playSfx('slide_dash_scuff', { volume: 0.72 * atten, pan })) return;
    if (this.playExternalBuffer('slide', 0.58 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const dur = 0.34;
    const noise = ctx.createBufferSource();
    noise.buffer = this.getNoiseBuffer(ctx);

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = 1.4;
    filter.frequency.setValueAtTime(980, now);
    filter.frequency.exponentialRampToValueAtTime(320, now + dur);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.01, now);
    gain.gain.linearRampToValueAtTime(0.16, now + dur * 0.25);
    gain.gain.exponentialRampToValueAtTime(0.001, now + dur);

    noise.connect(filter);
    filter.connect(gain);
    this.connectToBus(ctx, gain, pan, atten);
    noise.start(now, 0, dur);
  }

  public playPlungeSlam(pan = 0, atten = 1): void {
    if (this.playSfx('slam_heavy_echo', { volume: 0.88 * atten, pan })) return;
    if (this.playExternalBuffer('plunge_slam', 0.78 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const bass = ctx.createOscillator();
    bass.type = 'triangle';
    bass.frequency.setValueAtTime(145, now);
    bass.frequency.exponentialRampToValueAtTime(32, now + 0.38);
    const bassGain = ctx.createGain();
    bassGain.gain.setValueAtTime(0.32, now);
    bassGain.gain.exponentialRampToValueAtTime(0.001, now + 0.42);
    bass.connect(bassGain);
    this.connectToBus(ctx, bassGain, pan, atten);
    bass.start(now);
    bass.stop(now + 0.44);

    const dur = 0.34;
    const noise = ctx.createBufferSource();
    noise.buffer = this.getNoiseBuffer(ctx);
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1600, now);
    filter.frequency.exponentialRampToValueAtTime(180, now + dur);
    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.24, now);
    nGain.gain.exponentialRampToValueAtTime(0.001, now + dur);
    noise.connect(filter);
    filter.connect(nGain);
    this.connectToBus(ctx, nGain, pan, atten);
    noise.start(now, 0, dur);

    const ring = ctx.createOscillator();
    ring.type = 'sine';
    ring.frequency.setValueAtTime(1120, now);
    ring.frequency.exponentialRampToValueAtTime(560, now + 0.28);
    const ringGain = ctx.createGain();
    ringGain.gain.setValueAtTime(0.08, now);
    ringGain.gain.exponentialRampToValueAtTime(0.001, now + 0.3);
    ring.connect(ringGain);
    this.connectToBus(ctx, ringGain, pan, atten);
    ring.start(now);
    ring.stop(now + 0.32);
  }

  public playTransform(toSeraphic: boolean, pan = 0, atten = 1): void {
    if (this.playExternalBuffer(toSeraphic ? 'transform_on' : 'transform_off', 0.75 * atten, 1.0, pan)) {
      return;
    }
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    if (toSeraphic) {
      const charge = ctx.createOscillator();
      charge.type = 'triangle';
      charge.frequency.setValueAtTime(165, now);
      charge.frequency.exponentialRampToValueAtTime(520, now + 0.52);
      const chargeGain = ctx.createGain();
      chargeGain.gain.setValueAtTime(0.01, now);
      chargeGain.gain.linearRampToValueAtTime(0.16, now + 0.44);
      chargeGain.gain.exponentialRampToValueAtTime(0.001, now + 0.58);
      charge.connect(chargeGain);
      this.connectToBus(ctx, chargeGain, pan, atten);
      charge.start(now);
      charge.stop(now + 0.6);

      const burstTime = now + 0.52;
      const chordFreqs = [523.25, 659.25, 783.99, 1046.5];
      for (const f of chordFreqs) {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(f, burstTime);
        osc.frequency.exponentialRampToValueAtTime(f * 1.015, burstTime + 0.72);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.001, burstTime);
        g.gain.linearRampToValueAtTime(0.065, burstTime + 0.05);
        g.gain.exponentialRampToValueAtTime(0.001, burstTime + 0.85);
        osc.connect(g);
        this.connectToBus(ctx, g, pan, atten);
        osc.start(burstTime);
        osc.stop(burstTime + 0.88);
      }

      const dur = 0.52;
      const noise = ctx.createBufferSource();
      noise.buffer = this.getNoiseBuffer(ctx);
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.Q.value = 1.4;
      filter.frequency.setValueAtTime(420, burstTime);
      filter.frequency.exponentialRampToValueAtTime(1650, burstTime + dur);
      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.01, burstTime);
      nGain.gain.linearRampToValueAtTime(0.2, burstTime + dur * 0.45);
      nGain.gain.exponentialRampToValueAtTime(0.001, burstTime + dur);
      noise.connect(filter);
      filter.connect(nGain);
      this.connectToBus(ctx, nGain, pan, atten);
      noise.start(burstTime, 0, dur);
    } else {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(784, now);
      osc.frequency.exponentialRampToValueAtTime(392, now + 0.28);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.11, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.3);
      osc.connect(gain);
      this.connectToBus(ctx, gain, pan, atten);
      osc.start(now);
      osc.stop(now + 0.32);
    }
  }

  public playPlayerDeath(): void {
    if (this.playExternalBuffer('player_death', 0.8)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(196, now);
    osc.frequency.exponentialRampToValueAtTime(65, now + 0.85);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.22, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.92);
    osc.connect(gain);
    this.connectToBus(ctx, gain, 0, 1);
    osc.start(now);
    osc.stop(now + 0.95);

    const sub = ctx.createOscillator();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(98, now + 0.12);
    sub.frequency.exponentialRampToValueAtTime(42, now + 1.05);
    const subGain = ctx.createGain();
    subGain.gain.setValueAtTime(0.16, now + 0.12);
    subGain.gain.exponentialRampToValueAtTime(0.001, now + 1.08);
    sub.connect(subGain);
    this.connectToBus(ctx, subGain, 0, 1);
    sub.start(now + 0.12);
    sub.stop(now + 1.1);
  }

  public playRevive(): void {
    if (this.playExternalBuffer('revive', 0.72)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const notes = [392.0, 493.88, 587.33, 783.99];
    for (let i = 0; i < notes.length; i++) {
      const start = now + i * 0.055;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(notes[i], start);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.linearRampToValueAtTime(0.075, start + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.65);
      osc.connect(gain);
      this.connectToBus(ctx, gain, 0, 1);
      osc.start(start);
      osc.stop(start + 0.68);
    }
  }

  public playLightningBolt(intensity = 1, pan = 0, atten = 1): void {
    const key: SfxKey = intensity >= 1.18 ? 'lightning_storm_heavy' : 'lightning_strike_bolt';
    if (this.playSfx(key, { volume: Math.min(0.95, 0.74 * intensity) * atten, pan })) return;
    if (this.playExternalBuffer('lightning_bolt', 0.72 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.canTrigger('lightning', 40)) return;
    const now = ctx.currentTime;
    const clamped = Math.max(0.5, Math.min(1.6, intensity));

    const dur = 0.24 * clamped;
    const noise = ctx.createBufferSource();
    noise.buffer = this.getNoiseBuffer(ctx, true);

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = 1.8;
    filter.frequency.setValueAtTime(3200, now);
    filter.frequency.exponentialRampToValueAtTime(520, now + dur);

    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.18 * clamped, now);
    nGain.gain.exponentialRampToValueAtTime(0.001, now + dur);
    noise.connect(filter);
    filter.connect(nGain);
    this.connectToBus(ctx, nGain, pan, atten);
    noise.start(now, 0, dur);

    const sub = ctx.createOscillator();
    sub.type = 'sawtooth';
    sub.frequency.setValueAtTime(125, now);
    sub.frequency.exponentialRampToValueAtTime(34, now + 0.36 * clamped);
    const subFilter = ctx.createBiquadFilter();
    subFilter.type = 'lowpass';
    subFilter.frequency.setValueAtTime(240, now);
    const subGain = ctx.createGain();
    subGain.gain.setValueAtTime(0.16 * clamped, now);
    subGain.gain.exponentialRampToValueAtTime(0.001, now + 0.38 * clamped);
    sub.connect(subFilter);
    subFilter.connect(subGain);
    this.connectToBus(ctx, subGain, pan, atten);
    sub.start(now);
    sub.stop(now + 0.4 * clamped);
  }

  public playShieldThrow(pan = 0, atten = 1): void {
    if (this.playExternalBuffer('shield_throw', 0.65 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(380, now);
    osc.frequency.exponentialRampToValueAtTime(160, now + 0.24);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.16, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.26);
    osc.connect(gain);
    this.connectToBus(ctx, gain, pan, atten);
    osc.start(now);
    osc.stop(now + 0.28);
  }

  public playShieldCatch(pan = 0, atten = 1): void {
    if (this.playExternalBuffer('shield_catch', 0.65 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(520, now);
    osc.frequency.exponentialRampToValueAtTime(210, now + 0.12);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.18, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
    osc.connect(gain);
    this.connectToBus(ctx, gain, pan, atten);
    osc.start(now);
    osc.stop(now + 0.15);
  }

  public playMagicCircle(pan = 0, atten = 1): void {
    if (this.playExternalBuffer('magic_circle', 0.68 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const freqs = [587.33, 880.0, 1174.66];
    for (let i = 0; i < freqs.length; i++) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freqs[i], now + i * 0.04);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, now + i * 0.04);
      g.gain.linearRampToValueAtTime(0.06, now + i * 0.04 + 0.05);
      g.gain.exponentialRampToValueAtTime(0.001, now + i * 0.04 + 0.55);
      osc.connect(g);
      this.connectToBus(ctx, g, pan, atten);
      osc.start(now + i * 0.04);
      osc.stop(now + i * 0.04 + 0.58);
    }
  }

  public playDivineImpact(pan = 0, atten = 1): void {
    if (this.playSfx('lightning_storm_heavy', { volume: 0.88 * atten, pan })) return;
    if (this.playExternalBuffer('divine_impact', 0.8 * atten, 1.0, pan)) return;
    this.playPlungeSlam(pan, atten);
    this.playLightningBolt(1.35, pan, atten);
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const chord = [440, 554.37, 659.25, 880];
    for (const f of chord) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f, now);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.045, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.72);
      osc.connect(g);
      this.connectToBus(ctx, g, pan, atten);
      osc.start(now);
      osc.stop(now + 0.74);
    }
  }

  public playCageCompress(pan = 0, atten = 1): void {
    if (this.playExternalBuffer('cage_compress', 0.68 * atten, 1.0, pan)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(140, now);
    osc.frequency.exponentialRampToValueAtTime(720, now + 0.65);
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = 3.0;
    filter.frequency.setValueAtTime(420, now);
    filter.frequency.exponentialRampToValueAtTime(2200, now + 0.65);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.02, now);
    g.gain.linearRampToValueAtTime(0.14, now + 0.58);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.7);
    osc.connect(filter);
    filter.connect(g);
    this.connectToBus(ctx, g, pan, atten);
    osc.start(now);
    osc.stop(now + 0.72);
  }

  public playLevelUp(): void {
    if (this.playSfx('level_up_fanfare', { volume: 0.92 })) return;
    if (this.playExternalBuffer('level_up', 0.8)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const notes = [523.25, 659.25, 783.99, 1046.5];
    for (let i = 0; i < notes.length; i++) {
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(notes[i], now + i * 0.075);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, now + i * 0.075);
      g.gain.linearRampToValueAtTime(0.11, now + i * 0.075 + 0.03);
      g.gain.exponentialRampToValueAtTime(0.001, now + i * 0.075 + 0.48);
      osc.connect(g);
      this.connectToBus(ctx, g, 0, 1);
      osc.start(now + i * 0.075);
      osc.stop(now + i * 0.075 + 0.5);
    }
  }

  public playBossSpawn(): void {
    if (this.playSfx('monster_skill_roar', { volume: 0.88 })) return;
    if (this.playExternalBuffer('boss_spawn', 0.85)) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const sub = ctx.createOscillator();
    sub.type = 'sawtooth';
    sub.frequency.setValueAtTime(92, now);
    sub.frequency.exponentialRampToValueAtTime(48, now + 1.15);
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(360, now);
    filter.frequency.exponentialRampToValueAtTime(140, now + 1.15);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.22, now + 0.14);
    g.gain.exponentialRampToValueAtTime(0.001, now + 1.25);
    sub.connect(filter);
    filter.connect(g);
    this.connectToBus(ctx, g, 0, 1);
    sub.start(now);
    sub.stop(now + 1.3);
  }
}
