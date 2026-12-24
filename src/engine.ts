// Audio engine: shared graph builder for live playback + offline export,
// lookahead scheduler on the audio clock, synthesis, effects, recording helpers.
import {
  Project, Track, Clip, Fx, FxType, beatsPerBar, clamp, presetById, trackClips,
} from './model';

export type AudioBlobMap = Map<string, ArrayBuffer>; // audioHash -> raw bytes

const midiHz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

export function noiseBuffer(ctx: BaseAudioContext): AudioBuffer {
  const cached = (ctx as unknown as { _noise?: AudioBuffer })._noise;
  if (cached && cached.sampleRate === ctx.sampleRate) return cached;
  const len = ctx.sampleRate * 2;
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  (ctx as unknown as { _noise: AudioBuffer })._noise = buf;
  return buf;
}
function impulse(ctx: BaseAudioContext, seconds: number): AudioBuffer {
  const key = '_imp' + Math.round(seconds * 10);
  const c = ctx as unknown as Record<string, AudioBuffer>;
  if (c[key]) return c[key];
  const rate = ctx.sampleRate, len = Math.floor(rate * seconds);
  const buf = ctx.createBuffer(2, len, rate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.4);
  }
  c[key] = buf; return buf;
}

// ------------------------- instruments -------------------------
interface Voice { stop: (t: number) => void }
export function playSynthNote(
  ctx: BaseAudioContext, dest: AudioNode, presetId: string, params: Record<string, number>,
  midi: number, t: number, durSec: number, vel: number, live: Voice[] | null,
): Voice {
  const preset = presetById(presetId);
  const wave = (preset && 'wave' in preset ? preset.wave : 'sawtooth') as OscillatorType;
  const cutoff = params.cutoff ?? 2000, reso = params.resonance ?? 1;
  const atk = Math.max(0.003, params.attack ?? 0.01), dec = Math.max(0.03, params.decay ?? 0.2);
  const sus = clamp(params.sustain ?? 0.5, 0, 1), rel = Math.max(0.05, params.release ?? 0.2);
  const g = ctx.createGain(); g.gain.value = 0;
  const filt = ctx.createBiquadFilter(); filt.type = 'lowpass';
  filt.frequency.setValueAtTime(Math.min(16000, cutoff), t);
  filt.Q.setValueAtTime(reso, t);
  filt.connect(g); g.connect(dest);
  const freq = midiHz(midi);
  const oscs: OscillatorNode[] = [];
  const mk = (type: OscillatorType, detune = 0, gain = 1, mult = 1) => {
    const o = ctx.createOscillator(); o.type = type; o.frequency.value = freq * mult; o.detune.value = detune;
    const og = ctx.createGain(); og.gain.value = gain;
    o.connect(og); og.connect(filt); o.start(t); oscs.push(o); return o;
  };
  if (presetId === 'warm-pad') { mk('sawtooth', -7, 0.5); mk('sawtooth', 7, 0.5); mk('sine', 0, 0.35, 0.5); }
  else if (presetId === 'soft-keys') { mk('sine', 0, 0.9); mk('sine', 0, 0.25, 2); }
  else if (presetId === 'sub-bass') { mk('sine', 0, 0.95); mk('triangle', 0, 0.4, 1); }
  else mk(wave, 0, 0.8);
  const peak = 0.24 * vel;
  const susLevel = Math.max(0.001, peak * sus);
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(peak, t + atk);
  g.gain.linearRampToValueAtTime(susLevel, t + atk + dec);
  const relStart = Math.max(t + durSec, t + atk + dec);
  if (durSec < 1000) {
    g.gain.setValueAtTime(susLevel, relStart);
    g.gain.linearRampToValueAtTime(0, relStart + rel);
    oscs.forEach(o => { try { o.stop(relStart + rel + 0.05); } catch { /* already stopped */ } });
  }
  const voice: Voice = {
    stop: (st: number) => {
      try {
        if (typeof g.gain.cancelAndHoldAtTime === 'function') g.gain.cancelAndHoldAtTime(st);
        else { g.gain.cancelScheduledValues(st); g.gain.setValueAtTime(susLevel, st); }
        g.gain.linearRampToValueAtTime(0, st + rel);
        oscs.forEach(o => { try { o.stop(st + rel + 0.05); } catch { /* noop */ } });
      } catch { /* noop */ }
    },
  };
  if (live) live.push(voice);
  return voice;
}

function noiseSrc(ctx: BaseAudioContext): AudioBufferSourceNode {
  const s = ctx.createBufferSource(); s.buffer = noiseBuffer(ctx); s.loop = true; return s;
}
export function playDrum(
  ctx: BaseAudioContext, dest: AudioNode, kitId: string, pitch: number,
  t: number, vel: number, params: Record<string, number>, live: Voice[] | null,
): void {
  const hp = ctx.createBiquadFilter();
  const out = ctx.createGain(); out.gain.value = 0.5 * vel; hp.connect(out); out.connect(dest);
  const pitchShift = params.kickPitch ?? 0;
  const stopAt = (nodes: { stop?: (t: number) => void }[], end: number) => nodes.forEach(n => { try { n.stop?.(end); } catch { /* noop */ } });
  if (pitch === 36) { // kick
    const o = ctx.createOscillator(); o.type = 'sine';
    const f0 = 130 * Math.pow(2, pitchShift), f1 = 42;
    o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f1, t + 0.12);
    const g = ctx.createGain(); g.gain.setValueAtTime(1, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.28);
    o.connect(g); g.connect(hp); o.start(t); o.stop(t + 0.3);
    const n = noiseSrc(ctx); const ng = ctx.createGain(); ng.gain.setValueAtTime(0.25, t); ng.gain.exponentialRampToValueAtTime(0.001, t + 0.02);
    const nf = ctx.createBiquadFilter(); nf.type = 'highpass'; nf.frequency.value = 1200; n.connect(nf); nf.connect(ng); ng.connect(hp); n.start(t); n.stop(t + 0.03);
    if (live) live.push({ stop: (x) => stopAt([o, n], x) });
  } else if (pitch === 38 || pitch === 39) { // snare / clap
    const dec = pitch === 39 ? 0.18 : (params.snareDecay ?? 0.16);
    const n = noiseSrc(ctx); const nf = ctx.createBiquadFilter(); nf.type = 'bandpass'; nf.frequency.value = pitch === 39 ? 1400 : 1900; nf.Q.value = 0.8;
    const g = ctx.createGain(); g.gain.setValueAtTime(0.85, t); g.gain.exponentialRampToValueAtTime(0.001, t + dec);
    n.connect(nf); nf.connect(g); g.connect(hp); n.start(t); n.stop(t + dec + 0.02);
    const o = ctx.createOscillator(); o.type = 'triangle'; o.frequency.setValueAtTime(185, t); o.frequency.exponentialRampToValueAtTime(120, t + 0.08);
    const og = ctx.createGain(); og.gain.setValueAtTime(0.5, t); og.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
    o.connect(og); og.connect(hp); o.start(t); o.stop(t + 0.1);
    if (live) live.push({ stop: (x) => stopAt([o, n], x) });
  } else if (pitch === 42 || pitch === 46 || pitch === 54) { // hats / shaker
    const open = pitch === 46, dec = pitch === 54 ? 0.12 : open ? 0.35 : (params.hatDecay ?? 0.05) + 0.02;
    const n = noiseSrc(ctx); const nf = ctx.createBiquadFilter(); nf.type = 'highpass'; nf.frequency.value = pitch === 54 ? 6000 : 7500;
    const g = ctx.createGain(); const vol = pitch === 54 ? 0.4 : 0.5;
    g.gain.setValueAtTime(vol * (pitch === 54 ? 1 : 1.6), t); g.gain.exponentialRampToValueAtTime(0.001, t + dec);
    n.connect(nf); nf.connect(g); g.connect(hp); n.start(t); n.stop(t + dec + 0.02);
    if (live) live.push({ stop: (x) => stopAt([n], x) });
  } else { // toms 45/47/50
    const base = pitch === 45 ? 98 : pitch === 47 ? 130 : pitch === 50 ? 165 : 110;
    const o = ctx.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(base * 1.5, t); o.frequency.exponentialRampToValueAtTime(base, t + 0.05);
    const g = ctx.createGain(); g.gain.setValueAtTime(0.8, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
    o.connect(g); g.connect(hp); o.start(t); o.stop(t + 0.32);
    if (live) live.push({ stop: (x) => stopAt([o], x) });
  }
}

// ------------------------- effects -------------------------
export interface FxNodes { input: GainNode; output: GainNode; wetGains: Map<FxType, AudioParam[]>; }
export function buildFxChain(ctx: BaseAudioContext, fxList: Fx[], tempo: number): FxNodes {
  const input = ctx.createGain(); const output = ctx.createGain();
  const wet = new Map<FxType, AudioParam[]>();
  const addWet = (type: FxType, p: AudioParam) => wet.set(type === 'reverb' ? 'reverb' : type, [...(wet.get(type) ?? []), p]);
  let head: AudioNode = input;
  const chain = (to: AudioNode) => { head.connect(to); head = to; };
  for (const fx of fxList) {
    if (!fx.enabled) continue;
    const prm = fx.params;
    if (fx.type === 'eq') {
      const mk = (type: BiquadFilterType, freq: number, q: number, gain: number) => {
        const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q; f.gain.value = gain; return f;
      };
      const lo = mk('lowshelf', 180, 0.7, prm.low ?? 0), mid = mk('peaking', 1000, 0.9, prm.mid ?? 0), hi = mk('highshelf', 6500, 0.7, prm.high ?? 0);
      chain(lo); chain(mid); chain(hi);
    } else if (fx.type === 'compressor') {
      const c = ctx.createDynamicsCompressor();
      c.threshold.value = prm.threshold ?? -18; c.ratio.value = prm.ratio ?? 4;
      c.attack.value = prm.attack ?? 0.01; c.release.value = prm.release ?? 0.18; c.knee.value = 12;
      chain(c);
    } else if (fx.type === 'reverb') {
      const conv = ctx.createConvolver(); conv.buffer = impulse(ctx, prm.size ?? 1.8);
      const wetG = ctx.createGain(); wetG.gain.value = prm.wet ?? 0.3;
      const sum = ctx.createGain(); sum.gain.value = 1;
      head.connect(conv); conv.connect(wetG); wetG.connect(sum);
      head.connect(sum); addWet('reverb', wetG.gain);
      chain(sum);
    } else if (fx.type === 'delay') {
      const beatSec = 60 / tempo;
      const dl = ctx.createDelay(2); dl.delayTime.value = (prm.time ?? 0.75) * beatSec;
      const fb = ctx.createGain(); fb.gain.value = prm.feedback ?? 0.35;
      const wetG = ctx.createGain(); wetG.gain.value = prm.wet ?? 0.25;
      const sum = ctx.createGain(); sum.gain.value = 1;
      head.connect(dl); dl.connect(fb); fb.connect(dl); dl.connect(wetG); wetG.connect(sum);
      head.connect(sum); addWet('delay', wetG.gain);
      chain(sum);
    } else if (fx.type === 'distortion') {
      const ws = ctx.createWaveShaper();
      const k = prm.drive ?? 30;
      const curve = new Float32Array(256);
      for (let i = 0; i < 256; i++) { const x = i / 128 - 1; curve[i] = ((3 + k) * x * 20 * Math.PI / 180) / (Math.PI + k * Math.abs(x)); }
      ws.curve = curve as Float32Array<ArrayBuffer>;
      const wet = prm.wet ?? 0.5;
      const dry = ctx.createGain(); dry.gain.value = 1 - wet * 0.7;
      const wtg = ctx.createGain(); wtg.gain.value = wet;
      const sum = ctx.createGain(); sum.gain.value = 1;
      head.connect(dry); dry.connect(sum); head.connect(ws); ws.connect(wtg); wtg.connect(sum);
      chain(sum);
    }
  }
  head.connect(output);
  return { input, output, wetGains: wet };
}

export interface TrackGraph {
  input: GainNode; fx: FxNodes; pan: StereoPannerNode; vol: GainNode;
  analyser: AnalyserNode; output: AnalyserNode; clipGainMap: Map<string, GainNode>;
}
// Builds track chain ending at vol (caller connects vol -> master)
export function buildTrackGraph(ctx: BaseAudioContext, track: Track, tempo: number): TrackGraph {
  const input = ctx.createGain();
  const fx = buildFxChain(ctx, track.fx, tempo);
  input.connect(fx.input);
  const pan = ctx.createStereoPanner(); pan.pan.value = track.pan;
  fx.output.connect(pan);
  const vol = ctx.createGain(); vol.gain.value = track.volume;
  pan.connect(vol);
  const analyser = ctx.createAnalyser(); analyser.fftSize = 256;
  vol.connect(analyser);
  return { input, fx, pan, vol, analyser, output: analyser, clipGainMap: new Map() };
}
export function buildMaster(ctx: BaseAudioContext, masterVolume: number) {
  const input = ctx.createGain();
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -3; limiter.ratio.value = 20; limiter.attack.value = 0.002; limiter.release.value = 0.12; limiter.knee.value = 0;
  const mg = ctx.createGain(); mg.gain.value = masterVolume;
  const analyser = ctx.createAnalyser(); analyser.fftSize = 512;
  input.connect(limiter); limiter.connect(mg); mg.connect(analyser); analyser.connect(ctx.destination);
  return { input, limiter, gain: mg, analyser };
}
export const isAudible = (p: Project, t: Track) => {
  const anySolo = p.tracks.some(x => x.solo);
  return !t.mute && (!anySolo || t.solo);
};

// ------------------------- clip scheduling (shared) -------------------------
function clipGain(ctx: BaseAudioContext, dest: AudioNode, clip: Clip, startTime: number, segBeats: number, tempo: number, segStartBeatRel: number, isFinal = true): GainNode {
  const g = ctx.createGain(); g.connect(dest);
  const secPerBeat = 60 / tempo;
  const dur = segBeats * secPerBeat;
  g.gain.setValueAtTime(clip.gain, startTime);
  // fades computed relative to whole clip; applied when segStartBeatRel=0 segment covers clip start
  if (clip.fadeIn > 0 && segStartBeatRel <= 0) {
    g.gain.setValueAtTime(0.0001, startTime);
    g.gain.linearRampToValueAtTime(clip.gain, startTime + clip.fadeIn * secPerBeat);
  }
  if (clip.fadeOut > 0 && isFinal) {
    const fadeStartRel = clip.length - clip.fadeOut;
    if (segStartBeatRel + segBeats > fadeStartRel) {
      const tFade = startTime + Math.max(0, fadeStartRel - segStartBeatRel) * secPerBeat;
      g.gain.setValueAtTime(clip.gain, tFade);
      g.gain.linearRampToValueAtTime(0.0001, tFade + (fadeStartRel - segStartBeatRel > 0 ? clip.fadeOut : segBeats - (fadeStartRel - segStartBeatRel)) * secPerBeat);
    }
  }
  void dur;
  return g;
}

// Deterministic full render used by export (and conceptually identical to live path)
export async function renderOffline(
  project: Project, buffers: Map<string, AudioBuffer>,
  opts: { stemTrackId?: string; untilBeat?: number; tailSec?: number } = {},
): Promise<AudioBuffer> {
  const tempo = project.tempo;
  const secPerBeat = 60 / tempo;
  const until = opts.untilBeat ?? projectEndBeatForExport(project);
  const totalSec = until * secPerBeat + (opts.tailSec ?? 2);
  const sr = 44100;
  const ctx = new OfflineAudioContext(2, Math.ceil(totalSec * sr), sr);
  const master = buildMaster(ctx, project.masterVolume);
  const timeAtBeat = (b: number) => b * secPerBeat;
  for (const track of project.tracks) {
    if (opts.stemTrackId ? track.id !== opts.stemTrackId : !isAudible(project, track)) continue;
    const g = buildTrackGraph(ctx, track, tempo);
    g.output.connect(master.input);
    scheduleAutomation(ctx, g, track, project, 0, until + 100, timeAtBeat, new Set());
    for (const clip of trackClips(project, track.id)) {
      const iterations = clipIterations(clip, 0, until);
      for (const iterStart of iterations) {
        const segStart = Math.max(0, iterStart), segEnd = Math.min(until, iterStart + clip.length);
        if (segEnd <= segStart) continue;
        if (clip.kind === 'audio') {
          const buf = buffers.get(clip.audioHash ?? '');
          if (!buf) continue;
          scheduleAudioSegment(ctx, g.input, clip, buf, tempo, iterStart, segStart, segEnd, timeAtBeat, null);
        } else {
          const cgDest = ctx.createGain(); cgDest.connect(g.input);
          scheduleClipInto(ctx, cgDest, track, clip, tempo, iterStart, segStart, segEnd, timeAtBeat, null);
        }
      }
    }
  }
  return ctx.startRendering();
}
export function projectEndBeatForExport(p: Project): number {
  let end = beatsPerBar(p) * 4;
  for (const c of p.clips) end = Math.max(end, c.start + c.length);
  return Math.max(end, p.loop.enabled ? p.loop.end : 0);
}
function clipIterations(clip: Clip, winStart: number, winEnd: number): number[] {
  // Returns absolute (musical) starts of each content iteration overlapping window.
  const out: number[] = [];
  const content = Math.max(0.25, clip.contentLength);
  if (!clip.loop) { out.push(clip.start); return out; }
  const kMin = Math.max(0, Math.floor((winStart - clip.start) / content) - 0);
  const kMax = Math.floor((winEnd - clip.start) / content);
  for (let k = kMin; k <= kMax; k++) {
    const s = clip.start + k * content;
    if (s + clip.length > winStart && s < winEnd || k === 0) out.push(s);
  }
  if (!out.length) out.push(clip.start);
  return [...new Set(out)];
}
function scheduleClipInto(
  ctx: BaseAudioContext, dest: AudioNode, track: Track, clip: Clip, tempo: number,
  iterStart: number, winStart: number, winEnd: number,
  timeAtBeat: (b: number) => number, live: Voice[] | null,
) {
  const secPerBeat = 60 / tempo;
  const segFrom = Math.max(winStart, iterStart);
  const segTo = Math.min(winEnd, iterStart + clip.length);
  if (segTo <= segFrom) return;
  const hasNote = clip.notes.some(n => {
    if (n.start < clip.offset && iterStart === clip.start) return false;
    const abs = iterStart + (n.start - (iterStart === clip.start ? clip.offset : 0));
    return abs >= segFrom && abs < segTo;
  });
  if (!hasNote) return;
  const isFinalIter = !clip.loop || iterStart + clip.contentLength >= clip.start + clip.length - 0.001;
  const cg = clipGain(ctx, dest, clip, timeAtBeat(segFrom), segTo - segFrom, tempo, segFrom - clip.start, isFinalIter);
  for (const note of clip.notes) {
    if (note.start < clip.offset && iterStart === clip.start) continue;
    const abs = iterStart + (note.start - (iterStart === clip.start ? clip.offset : 0));
    if (abs < segFrom || abs >= segTo) continue;
    if (track.kind === 'drums') playDrum(ctx, cg, track.instrument, note.pitch, timeAtBeat(abs), note.vel, track.params, live);
    else playSynthNote(ctx, cg, track.instrument, track.params, note.pitch, timeAtBeat(abs), Math.max(0.05, note.dur * secPerBeat), note.vel, live);
  }
}
export function audioRate(clip: Clip, tempo: number, buffer: AudioBuffer): number {
  if (!clip.stretch) return 1;
  const naturalBeats = buffer.duration * tempo / 60;
  return naturalBeats / Math.max(0.1, clip.contentLength);
}
function scheduleAudioSegment(
  ctx: BaseAudioContext, dest: AudioNode, clip: Clip, buf: AudioBuffer, tempo: number,
  iterStart: number, segFrom: number, segTo: number,
  timeAtBeat: (b: number) => number, live: Voice[] | null,
) {
  const secPerBeat = 60 / tempo;
  const rate = audioRate(clip, tempo, buf);
  const src = ctx.createBufferSource(); src.buffer = buf; src.playbackRate.value = rate;
  const cg = clipGain(ctx, dest, clip, timeAtBeat(segFrom), segTo - segFrom, tempo, segFrom - clip.start, segTo >= clip.start + clip.length - 0.001);
  src.connect(cg);
  const intoBeats = segFrom - iterStart;
  const offsetBeatsInContent = (iterStart === clip.start ? clip.offset : 0) + intoBeats;
  const offsetSec = (offsetBeatsInContent / Math.max(0.1, clip.contentLength)) * buf.duration;
  const durSec = Math.max(0.01, (segTo - segFrom) * secPerBeat);
  try { src.start(timeAtBeat(segFrom), clamp(offsetSec, 0, buf.duration - 0.01), durSec * Math.max(1, rate) + 0.05); } catch { return; }
  try { src.stop(timeAtBeat(segTo) + 0.03); } catch { /* noop */ }
  if (live) live.push({ stop: (t) => { try { src.stop(t); } catch { /* noop */ } } });
}
export function scheduleAutomation(
  ctx: BaseAudioContext, g: TrackGraph, track: Track, project: Project,
  winStartBeat: number, winEndBeat: number, timeAtBeat: (b: number) => number,
  scheduledKeys: Set<string>, epoch = 0,
) {
  const pts = project.automation.filter(a => a.trackId === track.id).sort((a, b) => a.time - b.time);
  for (const pt of pts) {
    if (pt.time < winStartBeat || pt.time >= winEndBeat) continue;
    const key = track.id + ':' + pt.id + ':' + pt.time + ':' + epoch;
    if (scheduledKeys.has(key)) continue;
    scheduledKeys.add(key);
    const t = timeAtBeat(pt.time);
    if (pt.lane === 'volume') {
      const v = track.volume * clamp(pt.value, 0, 1.5);
      g.vol.gain.linearRampToValueAtTime(v, t);
    } else if (pt.lane === 'pan') {
      g.pan.pan.linearRampToValueAtTime(clamp(pt.value, -1, 1), t);
    } else if (pt.lane === 'reverb') {
      for (const p of g.fx.wetGains.get('reverb') ?? []) p.linearRampToValueAtTime(clamp(pt.value, 0, 1), t);
    }
  }
}

// ------------------------- live engine -------------------------
export class Engine {
  ctx: AudioContext | null = null;
  master: ReturnType<typeof buildMaster> | null = null;
  graphs = new Map<string, TrackGraph>();
  buffers = new Map<string, AudioBuffer>(); // hash -> decoded (live ctx)
  voices: Voice[] = [];
  playing = false;
  startCtxTime = 0; startBeat = 0; // virtual beat anchor
  schedTimer: number | null = null;
  virtualScheduled = 0; // next virtual beat to schedule from
  scheduledKeys = new Set<string>();
  liveVoices = new Map<string, Voice>(); // keyboard playing
  previewTimer: number | null = null;
  previewVoices: Voice[] = [];
  recordTimer: number | null = null;
  metronomeOn = false;
  onTick: (() => void) | null = null;
  getProject: (() => Project) | null = null;
  getBufferForHash: ((hash: string) => AudioBuffer | null) | null = null;
  onPlayStateChange: ((playing: boolean) => void) | null = null;

  ensure(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'interactive' });
      this.master = buildMaster(this.ctx, 0.9);
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    return this.ctx;
  }
  resetGraphs(project: Project) {
    if (!this.ctx || !this.master) return;
    for (const [, g] of this.graphs) { try { g.input.disconnect(); g.output.disconnect(); } catch { /* noop */ } }
    this.graphs.clear();
    for (const track of project.tracks) {
      const g = buildTrackGraph(this.ctx, track, project.tempo);
      g.output.connect(this.master.input);
      this.graphs.set(track.id, g);
    }
    this.applyTrackStates(project);
  }
  private applyTrackStates(project: Project) {
    if (!this.ctx) return;
    for (const track of project.tracks) {
      const g = this.graphs.get(track.id); if (!g) continue;
      const now = this.ctx.currentTime;
      const audible = isAudible(project, track);
      g.vol.gain.setTargetAtTime(audible ? (track.volume) : 0, now, 0.015);
      g.pan.pan.setTargetAtTime(track.pan, now, 0.015);
    }
    if (this.master) this.master.gain.gain.setTargetAtTime(project.masterVolume, this.ctx.currentTime, 0.02);
  }
  refreshTrack(project: Project, trackId: string) {
    if (!this.ctx || !this.master) return;
    const track = project.tracks.find(t => t.id === trackId); if (!track) return;
    const old = this.graphs.get(trackId);
    if (old) try { old.input.disconnect(); old.output.disconnect(); } catch { /* noop */ }
    const g = buildTrackGraph(this.ctx, track, project.tempo);
    g.output.connect(this.master.input);
    this.graphs.set(trackId, g);
    const audible = isAudible(project, track);
    g.vol.gain.value = audible ? track.volume : 0;
    this.scheduledKeys = new Set([...this.scheduledKeys].filter(k => !k.startsWith(trackId + ':')));
    // if playing, restart so automation/fx apply cleanly without clicks from half-swapped graph
    if (this.playing) this.restartAt(this.currentBeat(project), project);
  }
  beatAtCtxTime(project: Project, t: number): number {
    const secPerBeat = 60 / project.tempo;
    let vBeat = this.startBeat + (t - this.startCtxTime) / secPerBeat;
    return this.wrapBeat(project, vBeat);
  }
  virtualBeatAt(project: Project, t: number): number {
    const secPerBeat = 60 / project.tempo;
    return this.startBeat + (t - this.startCtxTime) / secPerBeat;
  }
  wrapBeat(project: Project, vBeat: number): number {
    if (!project.loop.enabled) return Math.max(0, vBeat);
    const { start, end } = project.loop;
    if (end <= start) return Math.max(0, vBeat);
    if (vBeat < start) return Math.max(0, vBeat);
    const len = end - start;
    return start + (((vBeat - start) % len) + len) % len;
  }
  private timeAtVirtual(project: Project, vBeat: number): number {
    return this.startCtxTime + (vBeat - this.startBeat) * (60 / project.tempo);
  }
  currentBeat(project: Project): number {
    if (!this.ctx || !this.playing) return this.startBeat;
    return this.beatAtCtxTime(project, this.ctx.currentTime);
  }
  play(project: Project, fromBeat?: number) {
    const ctx = this.ensure();
    if (!this.master) this.master = buildMaster(ctx, project.masterVolume);
    if (this.graphs.size !== project.tracks.length) this.resetGraphs(project);
    const beat = fromBeat ?? this.startBeat;
    this.stopVoices();
    this.playing = true;
    this.startCtxTime = ctx.currentTime + 0.06;
    this.startBeat = beat;
    this.virtualScheduled = beat;
    this.scheduledKeys.clear();
    this.applyTrackStates(project);
    if (this.schedTimer) window.clearInterval(this.schedTimer);
    this.schedTimer = window.setInterval(() => this.tick(project), 25);
    this.onPlayStateChange?.(true); this.onTick?.();
  }
  restartAt(beat: number, project: Project) {
    if (!this.playing) { this.startBeat = beat; return; }
    const wasPlaying = this.playing;
    this.play(project, beat);
    void wasPlaying;
  }
  stop(project?: Project) {
    this.playing = false;
    if (this.schedTimer) { window.clearInterval(this.schedTimer); this.schedTimer = null; }
    this.stopVoices();
    if (project && this.ctx) this.startBeat = this.wrapBeat(project, this.virtualBeatAt(project, this.ctx.currentTime));
    if (this.previewTimer) { window.clearInterval(this.previewTimer); this.previewTimer = null; }
    this.onPlayStateChange?.(false); this.onTick?.();
  }
  stopVoices() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime + 0.005;
    for (const v of this.voices) { try { v.stop(t); } catch { /* noop */ } }
    this.voices = [];
    for (const [, v] of this.liveVoices) { try { v.stop(t); } catch { /* noop */ } }
    this.liveVoices.clear();
  }
  private tick(project: Project) {
    if (!this.ctx || !this.playing) return;
    const p = this.getProject?.() ?? project;
    const ctx = this.ctx;
    const horizonTime = ctx.currentTime + 0.14;
    const horizonVirtual = this.virtualBeatAt(p, horizonTime);
    const winStartV = this.virtualScheduled;
    if (horizonVirtual <= winStartV) return;
    const timeAtVirtual = (vb: number) => this.timeAtVirtual(p, vb);
    const musicalAt = (vb: number) => this.wrapBeat(p, vb);
    // metronome clicks on integer beats
    if (this.metronomeOn) {
      const bpb = beatsPerBar(p);
      for (let b = Math.ceil(winStartV); b < Math.ceil(horizonVirtual) + 1; b++) {
        const mb = musicalAt(b);
        if (Math.abs(mb - Math.round(mb)) > 0.001) continue;
        const key = 'metro:' + b;
        if (this.scheduledKeys.has(key)) continue; this.scheduledKeys.add(key);
        const accent = Math.round(mb) % Math.round(bpb) === 0;
        this.click(timeAtVirtual(b), accent ? 1800 : 1100, accent ? 0.16 : 0.1);
      }
    }
    // per-track clips
    for (const track of p.tracks) {
      const g = this.graphs.get(track.id); if (!g) continue;
      if (!isAudible(p, track)) continue;
      // automation in virtual window (musical mapping)
      const mStart = musicalAt(winStartV), mEnd = musicalAt(horizonVirtual);
      if (mEnd > mStart) {
        const autoTimeAt = (mb: number) => {
          // find virtual beat >= winStartV with musical == mb
          let vb = winStartV + (mb - mStart);
          return timeAtVirtual(vb);
        };
        const epoch = p.loop.enabled && p.loop.end > p.loop.start ? Math.floor((winStartV - p.loop.start) / (p.loop.end - p.loop.start)) : 0;
        scheduleAutomation(ctx, g, track, p, mStart, mEnd, autoTimeAt, this.scheduledKeys, epoch);
      }
      for (const clip of trackClips(p, track.id)) {
        // iterations overlapping musical window across possible wraps: iterate virtual chunks
        // We schedule by stepping virtual window in segments where musical is monotonic.
        let vb = winStartV;
        while (vb < horizonVirtual) {
          const mb = musicalAt(vb);
          let segEndV = horizonVirtual;
          if (p.loop.enabled && mb >= p.loop.start) {
            const toLoopEndV = vb + (p.loop.end - mb);
            segEndV = Math.min(segEndV, toLoopEndV);
          }
          const segEndM = musicalAt(Math.min(segEndV, horizonVirtual));
          const timeAtMusical = (mbeat: number) => timeAtVirtual(vb + (mbeat - mb));
          // which content iterations overlap [mb, segEndM)?
          const iters = clipIterations(clip, mb, segEndM);
          for (const iterStart of iters) {
            const keyBase = `${clip.id}@${iterStart}@${Math.floor(vb)}`;
            void keyBase;
            if (clip.kind === 'audio') {
              const buf = clip.audioHash ? this.getBufferForHash?.(clip.audioHash) ?? null : null;
              if (buf) {
                const epoch = p.loop.enabled && p.loop.end > p.loop.start ? Math.floor((vb - p.loop.start) / (p.loop.end - p.loop.start)) : 0;
                const segKey = `audio:${clip.id}:${iterStart}:${epoch}`;
                if (!this.scheduledKeys.has(segKey)) {
                  this.scheduledKeys.add(segKey);
                  const sFrom = Math.max(mb, iterStart);
                  let sTo = iterStart + clip.length;
                  if (p.loop.enabled && iterStart >= p.loop.start && sTo > p.loop.end) sTo = p.loop.end;
                  // timeAtMusical maps each musical beat in this monotonic segment; extend mapping for beats beyond segEndM
                  const timeAt = (mbeat: number) => timeAtVirtual(vb + (mbeat - mb));
                  void timeAtMusical;
                  if (sTo > sFrom) scheduleAudioSegment(ctx, g.input, clip, buf, p.tempo, iterStart, sFrom, sTo, timeAt, this.voices);
                }
              }
            } else {
              scheduleClipInto(ctx, g.input, track, clip, p.tempo, iterStart, mb, segEndM, timeAtMusical, this.voices);
            }
          }
          vb = segEndV;
          if (segEndV >= horizonVirtual) break;
          // loop just wrapped; force reschedule of clips in new pass (scheduledKeys for notes not used, chunking by window prevents dupes: notes fall in exactly one window pass)
        }
      }
    }
    this.virtualScheduled = horizonVirtual;
    // prune voices occasionally
    if (this.voices.length > 4000) this.voices.splice(0, 2000);
    this.onTick?.();
  }
  click(t: number, freq: number, vol: number) {
    if (!this.ctx || !this.master) return;
    const o = this.ctx.createOscillator(); o.frequency.value = freq; o.type = 'sine';
    const g = this.ctx.createGain(); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.06);
    o.connect(g); g.connect(this.master.input); o.start(t); o.stop(t + 0.07);
  }
  liveNoteOn(project: Project, trackId: string, midi: number, vel = 0.85) {
    const ctx = this.ensure(); const track = project.tracks.find(t => t.id === trackId); if (!track) return;
    const g = this.graphs.get(trackId) ?? (() => { this.refreshTrack(project, trackId); return this.graphs.get(trackId)!; })();
    const t = ctx.currentTime + 0.01;
    const key = trackId + ':' + midi;
    if (track.kind === 'drums') { playDrum(ctx, g.input, track.instrument, midi, t, vel, track.params, this.voices); return; }
    const v = playSynthNote(ctx, g.input, track.instrument, track.params, midi, t, 3600, vel, null);
    this.liveVoices.set(key, v);
  }
  liveNoteOff(trackId: string, midi: number) {
    if (!this.ctx) return;
    const v = this.liveVoices.get(trackId + ':' + midi); if (!v) return;
    v.stop(this.ctx.currentTime + 0.01); this.liveVoices.delete(trackId + ':' + midi);
  }
  previewNote(track: Track, midi: number, vel = 0.85) {
    const ctx = this.ensure();
    const g = this.graphs.get(track.id) ?? (() => { const ng = buildTrackGraph(ctx, track, 120); ng.output.connect(this.master!.input); this.graphs.set(track.id, ng); return ng; })();
    const t = ctx.currentTime + 0.01;
    if (track.kind === 'drums') playDrum(ctx, g.input, track.instrument, midi, t, vel, track.params, null);
    else playSynthNote(ctx, g.input, track.instrument, track.params, midi, t, 0.35, vel, null);
  }
  /** Preview a library pattern looping in time; second call or stopPreview stops it. */
  stopPreview() {
    if (this.previewTimer) { window.clearInterval(this.previewTimer); this.previewTimer = null; }
    if (this.ctx) { const t = this.ctx.currentTime + 0.005; for (const v of this.previewVoices) { try { v.stop(t); } catch { /* noop */ } } }
    this.previewVoices = [];
  }
  isPreviewing() { return this.previewTimer !== null; }
  previewPattern(project: Project, track: Track, notes: { pitch: number; start: number; dur: number; vel: number }[], loopBeats: number) {
    const ctx = this.ensure();
    this.stopPreview();
    if (!this.master) this.master = buildMaster(ctx, project.masterVolume);
    const g = this.graphs.get(track.id) ?? (() => { const ng = buildTrackGraph(ctx, track, project.tempo); ng.output.connect(this.master.input); this.graphs.set(track.id, ng); return ng; })();
    const secPerBeat = 60 / project.tempo;
    let nextBarTime = ctx.currentTime + 0.08;
    let step = 0;
    const scheduleBar = () => {
      const barStart = nextBarTime;
      for (const n of notes) {
        const t = barStart + n.start * secPerBeat;
        if (track.kind === 'drums') playDrum(ctx, g.input, track.instrument, n.pitch, t, n.vel, track.params, this.previewVoices);
        else playSynthNote(ctx, g.input, track.instrument, track.params, n.pitch, t, n.dur * secPerBeat, n.vel, this.previewVoices);
      }
      nextBarTime += loopBeats * secPerBeat; step++;
    };
    if (this.playing) {
      const nowBeat = this.currentBeat(project);
      const toNextBar = Math.ceil(nowBeat) - nowBeat;
      nextBarTime = ctx.currentTime + Math.max(0.05, toNextBar * secPerBeat);
    }
    scheduleBar();
    this.previewTimer = window.setInterval(() => { if (nextBarTime < ctx.currentTime + 0.3) scheduleBar(); }, 100);
  }
  level(trackId: string): number { const g = this.graphs.get(trackId); return g ? analyserLevel(g.analyser) : 0; }
  masterLevel(): number { return this.master ? analyserLevel(this.master.analyser) : 0; }
  suggestedLatencyMs(): number {
    if (!this.ctx) return 12;
    const c = this.ctx as AudioContext & { outputLatency?: number };
    return Math.round(((c.outputLatency ?? 0) + (this.ctx.baseLatency ?? 0.005)) * 1000);
  }
}
export function analyserLevel(a: AnalyserNode): number {
  const buf = new Float32Array(a.fftSize);
  a.getFloatTimeDomainData(buf as Float32Array<ArrayBuffer>);
  let peak = 0; for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i]));
  return Math.min(1, peak);
}
