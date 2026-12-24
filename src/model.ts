// Data model, presets, demo project, entity-level LWW CRDT merge, undo patches.
export type Id = string;
export const uid = (p = ''): Id =>
  p + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);

export interface Versioned { _v?: number; _by?: string }
export interface Note extends Versioned {
  id: Id; pitch: number; start: number; dur: number; vel: number; // beats rel. to clip
}
export type FxType = 'eq' | 'compressor' | 'reverb' | 'delay' | 'distortion';
export interface Fx extends Versioned {
  id: Id; type: FxType; enabled: boolean; params: Record<string, number>; ord?: number;
}
export interface Clip extends Versioned {
  id: Id; trackId: Id; name: string;
  kind: 'notes' | 'audio' | 'drums';
  start: number; length: number; offset: number; contentLength: number;
  loop: boolean; gain: number; fadeIn: number; fadeOut: number;
  notes: Note[]; audioId?: Id; audioHash?: string; stretch: boolean;
}
export interface Track extends Versioned {
  id: Id; name: string; kind: 'instrument' | 'drums' | 'audio';
  color: string; order: number; volume: number; pan: number;
  mute: boolean; solo: boolean;
  instrument: string; params: Record<string, number>;
  fx: Fx[];
}
export type AutoLane = 'volume' | 'pan' | 'reverb';
export interface AutomationPoint extends Versioned {
  id: Id; trackId: Id; lane: AutoLane; time: number; value: number; // absolute beats
}
export interface Tombstone { kind: string; id: Id; v: number; by: string }
export interface ScalarVer { v: number; by: string }

export interface Project {
  formatVersion: 1;
  id: Id; name: string;
  tempo: number; timeSigNum: number; timeSigDen: number;
  keyRoot: number; keyScale: 'major' | 'minor';
  loop: { enabled: boolean; start: number; end: number };
  masterVolume: number;
  tracks: Track[]; clips: Clip[]; automation: AutomationPoint[];
  lamport: number;
  scalars: Record<string, ScalarVer>;
  tombstones: Tombstone[];
  createdAt: number; updatedAt: number;
}

export const beatsPerBar = (p: Project) => p.timeSigNum * (4 / p.timeSigDen);
export const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
export const cmpVer = (a?: Versioned, b?: Versioned) => {
  const av = a?._v ?? 0, bv = b?._v ?? 0;
  if (av !== bv) return av - bv;
  const ab = a?._by ?? '', bb = b?._by ?? '';
  return ab < bb ? -1 : ab > bb ? 1 : 0;
};
const cmpScalar = (a?: ScalarVer, b?: ScalarVer) => {
  if (!a) return -1; if (!b) return 1;
  if (a.v !== b.v) return a.v - b.v;
  return a.by < b.by ? -1 : a.by > b.by ? 1 : 0;
};

export const TRACK_COLORS = ['#e8572a', '#2a9df4', '#7ac74f', '#b565d8', '#f4b41a', '#e84a8a', '#2ac4b2', '#6a7df4', '#d85a4a', '#4aa35a'];
export const SYNTH_PRESETS = [
  { id: 'pulse-lead', name: 'Pulse Lead', wave: 'square', params: { cutoff: 3200, resonance: 1.2, attack: 0.01, decay: 0.18, sustain: 0.55, release: 0.18 } },
  { id: 'warm-pad', name: 'Warm Pad', wave: 'sawtooth', params: { cutoff: 1100, resonance: 0.7, attack: 0.45, decay: 0.4, sustain: 0.75, release: 0.9 } },
  { id: 'sub-bass', name: 'Sub Bass', wave: 'triangle', params: { cutoff: 420, resonance: 1.0, attack: 0.008, decay: 0.15, sustain: 0.8, release: 0.12 } },
  { id: 'bright-pluck', name: 'Bright Pluck', wave: 'triangle', params: { cutoff: 4200, resonance: 2.2, attack: 0.005, decay: 0.28, sustain: 0.05, release: 0.22 } },
  { id: 'soft-keys', name: 'Soft Keys', wave: 'sine', params: { cutoff: 2400, resonance: 0.6, attack: 0.01, decay: 0.35, sustain: 0.35, release: 0.35 } },
  { id: 'saw-stab', name: 'Saw Stab', wave: 'sawtooth', params: { cutoff: 2600, resonance: 1.6, attack: 0.01, decay: 0.22, sustain: 0.25, release: 0.3 } },
];
export const DRUM_KITS = [
  { id: 'kit-classic', name: 'Classic Kit', params: { kickPitch: 0, snareDecay: 0.16, hatDecay: 0.05, tone: 0.6 } },
  { id: 'kit-punch', name: 'Punch Kit', params: { kickPitch: 0.15, snareDecay: 0.1, hatDecay: 0.035, tone: 0.85 } },
  { id: 'kit-electronic', name: 'Electronic Kit', params: { kickPitch: -0.1, snareDecay: 0.22, hatDecay: 0.09, tone: 0.4 } },
  { id: 'kit-loft', name: 'Lo-Fi Kit', params: { kickPitch: 0.05, snareDecay: 0.19, hatDecay: 0.07, tone: 0.3 } },
];
export const presetById = (id: string) => [...SYNTH_PRESETS, ...DRUM_KITS].find(p => p.id === id);
export const DRUM_ROWS = [
  { pitch: 36, name: 'Kick' }, { pitch: 38, name: 'Snare' }, { pitch: 42, name: 'Hat' },
  { pitch: 46, name: 'Open Hat' }, { pitch: 39, name: 'Clap' }, { pitch: 45, name: 'Tom Lo' },
  { pitch: 47, name: 'Tom Mid' }, { pitch: 50, name: 'Tom Hi' }, { pitch: 54, name: 'Shaker' },
];
export const FX_DEFS: Record<FxType, { name: string; params: { k: string; label: string; min: number; max: number; step: number; def: number }[] }> = {
  eq: { name: 'EQ', params: [
    { k: 'low', label: 'Low', min: -15, max: 15, step: 0.1, def: 0 },
    { k: 'mid', label: 'Mid', min: -15, max: 15, step: 0.1, def: 0 },
    { k: 'high', label: 'High', min: -15, max: 15, step: 0.1, def: 0 }] },
  compressor: { name: 'Compressor', params: [
    { k: 'threshold', label: 'Threshold', min: -60, max: 0, step: 0.5, def: -18 },
    { k: 'ratio', label: 'Ratio', min: 1, max: 20, step: 0.1, def: 4 },
    { k: 'attack', label: 'Attack', min: 0.001, max: 0.3, step: 0.001, def: 0.01 },
    { k: 'release', label: 'Release', min: 0.05, max: 1, step: 0.01, def: 0.18 }] },
  reverb: { name: 'Reverb', params: [
    { k: 'wet', label: 'Wet', min: 0, max: 1, step: 0.01, def: 0.3 },
    { k: 'size', label: 'Size (s)', min: 0.3, max: 4, step: 0.1, def: 1.8 }] },
  delay: { name: 'Delay', params: [
    { k: 'time', label: 'Time (beats… ×0.25s)', min: 0.05, max: 2, step: 0.01, def: 0.75 },
    { k: 'feedback', label: 'Feedback', min: 0, max: 0.85, step: 0.01, def: 0.35 },
    { k: 'wet', label: 'Wet', min: 0, max: 1, step: 0.01, def: 0.25 }] },
  distortion: { name: 'Distortion', params: [
    { k: 'drive', label: 'Drive', min: 0, max: 100, step: 1, def: 30 },
    { k: 'wet', label: 'Wet', min: 0, max: 1, step: 0.01, def: 0.5 }] },
};
export const makeFx = (type: FxType): Fx => ({
  id: uid('fx'), type, enabled: true, _v: 1, _by: 'local', ord: Math.random() * 1000,
  params: Object.fromEntries(FX_DEFS[type].params.map(p => [p.k, p.def])),
});
export const makeTrack = (kind: Track['kind'], name?: string, instrument?: string): Track => {
  const n = kind === 'drums' ? (instrument ?? 'kit-classic') : kind === 'instrument' ? (instrument ?? 'pulse-lead') : '';
  const preset = presetById(n);
  return {
    id: uid('trk'), name: name ?? (kind === 'drums' ? 'Drums' : kind === 'audio' ? 'Audio' : 'Synth'),
    kind, color: TRACK_COLORS[Math.floor(Math.random() * TRACK_COLORS.length)],
    order: Math.random() * 1000, volume: 0.85, pan: 0, mute: false, solo: false,
    instrument: n, params: preset ? { ...preset.params } : {}, fx: [], _v: 1, _by: 'local',
  };
};
export const makeClip = (track: Track, start: number, length: number): Clip => ({
  id: uid('clp'), trackId: track.id, name: track.name + ' clip',
  kind: track.kind === 'audio' ? 'audio' : track.kind === 'drums' ? 'drums' : 'notes',
  start, length, offset: 0, contentLength: length, loop: false,
  gain: 1, fadeIn: 0, fadeOut: 0, notes: [], stretch: true, _v: 1, _by: 'local',
});
const N = (pitch: number, start: number, dur: number, vel = 0.85): Note =>
  ({ id: uid('note'), pitch, start, dur, vel, _v: 1, _by: 'local' });

export function demoProject(): Project {
  const p: Project = {
    formatVersion: 1, id: uid('prj'), name: 'First song (demo)',
    tempo: 112, timeSigNum: 4, timeSigDen: 4, keyRoot: 0, keyScale: 'minor',
    loop: { enabled: true, start: 0, end: 16 }, masterVolume: 0.9,
    tracks: [], clips: [], automation: [], lamport: 10, scalars: {}, tombstones: [],
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  const drums = makeTrack('drums', 'Drums', 'kit-classic'); drums.order = 1;
  const bass = makeTrack('instrument', 'Bass', 'sub-bass'); bass.order = 2; bass.params = { ...presetById('sub-bass')!.params };
  const pad = makeTrack('instrument', 'Pad', 'warm-pad'); pad.order = 3;
  const lead = makeTrack('instrument', 'Lead', 'pulse-lead'); lead.order = 4;
  lead.fx = [makeFx('reverb')]; lead.fx[0].params.wet = 0.22;
  p.tracks = [drums, bass, pad, lead];

  const dc = makeClip(drums, 0, 16); dc.name = 'Beat'; dc.contentLength = 16; dc.loop = true;
  const pat: [number, number, number][] = [ // [step16, pitch, vel]
    [0,36,.95],[4,36,.9],[8,36,.9],[12,36,.85],[14,36,.7],
    [4,38,.9],[12,38,.9],[5,38,.4],[15,39,.5],
    [0,42,.6],[2,42,.7],[4,42,.55],[6,42,.8],[8,42,.6],[10,42,.7],[12,42,.55],[14,42,.8],
    [6,54,.5],[14,54,.55],
  ];
  for (let bar = 0; bar < 4; bar++) for (const [s, pitch, vel] of pat)
    dc.notes.push(N(pitch, bar * 4 + s * 0.25, pitch === 46 ? 0.5 : 0.22, vel));

  const bc = makeClip(bass, 0, 16); bc.name = 'Bassline'; bc.contentLength = 16;
  const roots = [36, 36, 39, 41]; // C C Eb F (minor-ish groove)
  for (let bar = 0; bar < 4; bar++) {
    const r = roots[bar];
    bc.notes.push(N(r, bar * 4, 0.9, .9), N(r, bar * 4 + 1.5, .45, .75), N(r, bar * 4 + 2, .9, .85), N(r + 12, bar * 4 + 3.5, .45, .7));
  }
  const pc = makeClip(pad, 0, 16); pc.name = 'Chords'; pc.contentLength = 16;
  const chords = [[48, 51, 55], [48, 51, 55], [51, 55, 58], [53, 57, 60]];
  chords.forEach((ch, i) => ch.forEach(nt => pc.notes.push(N(nt, i * 4, 3.8, .5))));

  const lc = makeClip(lead, 0, 16); lc.name = 'Melody'; lc.contentLength = 16;
  [[60,0,.5],[63,1,.5],[65,2,1],[63,3,.5],[60,4,.5],[58,5,.5],[60,6,1.8],[65,8,.5],[68,9,.5],[67,10,1],[65,11,.5],[63,12,2],[60,14,1.8]]
    .forEach(([pitch, s, d]) => lc.notes.push(N(pitch as number, s as number, (d as number) * .92, .8)));

  p.clips = [dc, bc, pc, lc];
  p.automation.push({ id: uid('auto'), trackId: lead.id, lane: 'volume', time: 12, value: 0.95, _v: 1, _by: 'local' },
    { id: uid('auto'), trackId: lead.id, lane: 'volume', time: 15.5, value: 0.45, _v: 1, _by: 'local' });
  return p;
}
export function emptyProject(name = 'Untitled song'): Project {
  const p = demoProject();
  p.name = name; p.tracks = []; p.clips = []; p.automation = [];
  p.loop = { enabled: true, start: 0, end: 8 };
  const t = makeTrack('instrument', 'Synth', 'pulse-lead'); t.order = 1;
  p.tracks = [t];
  return p;
}
export const sortTracks = (p: Project) => [...p.tracks].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
export const trackClips = (p: Project, trackId: Id) => p.clips.filter(c => c.trackId === trackId).sort((a, b) => a.start - b.start);
export function projectEndBeat(p: Project): number {
  let end = beatsPerBar(p) * 4;
  for (const c of p.clips) end = Math.max(end, c.start + c.length);
  for (const a of p.automation) end = Math.max(end, a.time + 1);
  end = Math.max(end, p.loop.end);
  return end;
}

// ---------- mutation + undo patches (own-edits only) ----------
export interface EntityPatch { kind: string; id: Id; before: unknown; after: unknown; fxFull?: boolean }
export interface ChangeSet { patches: EntityPatch[]; scalarsBefore: Record<string, unknown>; scalarsAfter: Record<string, unknown>; label: string }
const SCALAR_FIELDS = ['name', 'tempo', 'timeSigNum', 'timeSigDen', 'keyRoot', 'keyScale', 'masterVolume'] as const;

function diffProjects(before: Project, after: Project, me: string): ChangeSet {
  const patches: EntityPatch[] = [];
  const collect = (kind: string, b: { id: Id }[], a: { id: Id }[]) => {
    const bm = new Map(b.map(x => [x.id, x])), am = new Map(a.map(x => [x.id, x]));
    for (const [id, av] of am) {
      const bv = bm.get(id);
      if (!bv || JSON.stringify(bv) !== JSON.stringify(av)) patches.push({ kind, id, before: bv ? structuredClone(bv) : null, after: structuredClone(av) });
    }
    for (const [id, bv] of bm) if (!am.has(id)) patches.push({ kind, id, before: structuredClone(bv), after: null });
  };
  { // tracks: field-level patch + per-FX patches (+ full patch when FX order changes)
    const bm = new Map(before.tracks.map(t => [t.id, t])), am = new Map(after.tracks.map(t => [t.id, t]));
    for (const [id, av] of am) {
      const bv = bm.get(id);
      if (!bv) { patches.push({ kind: 'track', id, before: null, after: structuredClone(av), fxFull: true }); continue; }
      const bNoFx = { ...bv, fx: undefined }, aNoFx = { ...av, fx: undefined };
      const fxOrderChanged = bv.fx.map(f => f.id).join(',') !== av.fx.map(f => f.id).join(',');
      if (JSON.stringify(bNoFx) !== JSON.stringify(aNoFx) || fxOrderChanged)
        patches.push({ kind: 'track', id, before: structuredClone(bv), after: structuredClone(av), fxFull: fxOrderChanged });
      const bfm = new Map(bv.fx.map(f => [f.id, f])), afm = new Map(av.fx.map(f => [f.id, f]));
      for (const [fid, fv] of afm) { const ov = bfm.get(fid); if (!ov || JSON.stringify(ov) !== JSON.stringify(fv)) patches.push({ kind: 'fx', id: fid, before: ov ? { trackId: id, fx: structuredClone(ov) } : null, after: { trackId: id, fx: structuredClone(fv) } }); }
      for (const [fid, ov] of bfm) if (!afm.has(fid)) patches.push({ kind: 'fx', id: fid, before: { trackId: id, fx: structuredClone(ov) }, after: null });
    }
    for (const [id, bv] of bm) if (!am.has(id)) patches.push({ kind: 'track', id, before: structuredClone(bv), after: null, fxFull: true });
  }
  collect('automation', before.automation, after.automation);
  // clips: field-level + note-level
  const bm = new Map(before.clips.map(c => [c.id, c])), am = new Map(after.clips.map(c => [c.id, c]));
  for (const [id, av] of am) {
    const bv = bm.get(id);
    if (!bv) { patches.push({ kind: 'clip', id, before: null, after: structuredClone(av) }); continue; }
    const bNoNotes = { ...bv, notes: undefined }, aNoNotes = { ...av, notes: undefined };
    if (JSON.stringify(bNoNotes) !== JSON.stringify(aNoNotes))
      patches.push({ kind: 'clip', id, before: structuredClone(bv), after: structuredClone(av) });
    const bnm = new Map(bv.notes.map(n => [n.id, n])), anm = new Map(av.notes.map(n => [n.id, n]));
    for (const [nid, nv] of anm) { const ov = bnm.get(nid); if (!ov || JSON.stringify(ov) !== JSON.stringify(nv)) patches.push({ kind: 'note', id: nid, before: ov ? { clipId: id, note: structuredClone(ov) } : null, after: { clipId: id, note: structuredClone(nv) } }); }
    for (const [nid, ov] of bnm) if (!anm.has(nid)) patches.push({ kind: 'note', id: nid, before: { clipId: id, note: structuredClone(ov) }, after: null });
  }
  for (const [id, bv] of bm) if (!am.has(id)) patches.push({ kind: 'clip', id, before: structuredClone(bv), after: null });
  const scalarsBefore: Record<string, unknown> = {}, scalarsAfter: Record<string, unknown> = {};
  for (const f of SCALAR_FIELDS) {
    if (JSON.stringify((before as unknown as Record<string, unknown>)[f]) !== JSON.stringify((after as unknown as Record<string, unknown>)[f])) { scalarsBefore[f] = structuredClone((before as unknown as Record<string, unknown>)[f]); scalarsAfter[f] = structuredClone((after as unknown as Record<string, unknown>)[f]); }
  }
  if (JSON.stringify(before.loop) !== JSON.stringify(after.loop)) { scalarsBefore['loop'] = structuredClone(before.loop); scalarsAfter['loop'] = structuredClone(after.loop); }
  void me;
  return { patches, scalarsBefore, scalarsAfter, label: '' };
}

export class History {
  undoStack: ChangeSet[] = []; redoStack: ChangeSet[] = [];
  constructor(private me: () => string, private apply: (p: Project) => void) {}
  /** Run fn as one undoable, version-stamping mutation. */
  mutate(project: Project, label: string, fn: (p: Project) => void): ChangeSet | null {
    const before = structuredClone(project);
    fn(project);
    return this.commitFromBefore(before, project, label);
  }
  /** Commit an already-applied raw mutation (used after drags) as one undo step. */
  commitFromBefore(before: Project, project: Project, label: string): ChangeSet | null {
    const cs = diffProjects(before, project, this.me());
    if (!cs.patches.length && !Object.keys(cs.scalarsAfter).length) return null;
    cs.label = label;
    this.stamp(project, cs, true);
    this.undoStack.push(cs); if (this.undoStack.length > 120) this.undoStack.shift();
    this.redoStack = [];
    project.updatedAt = Date.now();
    return cs;
  }
  private stamp(p: Project, cs: ChangeSet, forward: boolean) {
    const me = this.me();
    const bump = (e: Versioned) => { p.lamport++; e._v = p.lamport; e._by = me; };
    for (const patch of cs.patches) {
      const src = forward ? patch.after : patch.before;
      if (patch.kind === 'track') {
        const cur = p.tracks.find(t => t.id === patch.id);
        if (!src) { p.tracks = p.tracks.filter(t => t.id !== patch.id); p.tombstones.push({ kind: 'track', id: patch.id, v: p.lamport + 1, by: me }); p.lamport++; }
        else if (cur) {
          const { fx: _srcFx, ...rest } = structuredClone(src) as Track;
          Object.assign(cur, rest);
          if (patch.fxFull) cur.fx = structuredClone((src as Track).fx);
          bump(cur);
        }
        else { const nt = structuredClone(src) as Track; bump(nt); p.tracks.push(nt); }
      } else if (patch.kind === 'fx') {
        const holder = (src ?? patch.before ?? patch.after) as { trackId: string };
        const tr = p.tracks.find(t => t.id === holder.trackId); if (!tr) continue;
        if (!src) { tr.fx = tr.fx.filter(f => f.id !== patch.id); p.tombstones.push({ kind: 'fx', id: patch.id, v: p.lamport + 1, by: me }); p.lamport++; }
        else {
          const fx = structuredClone((src as { fx: Fx }).fx); bump(fx);
          const curFx = tr.fx.find(f => f.id === fx.id);
          if (curFx) Object.assign(curFx, fx); else tr.fx.push(fx);
        }
      } else if (patch.kind === 'clip') {
        const cur = p.clips.find(c => c.id === patch.id);
        if (!src) { p.clips = p.clips.filter(c => c.id !== patch.id); p.tombstones.push({ kind: 'clip', id: patch.id, v: p.lamport + 1, by: me }); p.lamport++; }
        else if (cur) { const { notes: _n, ...rest } = structuredClone(src) as Clip; Object.assign(cur, rest); bump(cur); }
        else { const nc = structuredClone(src) as Clip; bump(nc); p.clips.push(nc); }
      } else if (patch.kind === 'note') {
        const clipId = ((src ?? patch.before ?? patch.after) as { clipId: string }).clipId;
        const clip = p.clips.find(c => c.id === clipId); if (!clip) continue;
        if (!src) { clip.notes = clip.notes.filter(n => n.id !== patch.id); p.tombstones.push({ kind: 'note', id: patch.id, v: p.lamport + 1, by: me }); p.lamport++; }
        else {
          const note = structuredClone((src as { note: Note }).note);
          const cur = clip.notes.find(n => n.id === note.id); bump(note);
          if (cur) Object.assign(cur, note); else clip.notes.push(note);
        }
      } else if (patch.kind === 'automation') {
        const cur = p.automation.find(a => a.id === patch.id);
        if (!src) { p.automation = p.automation.filter(a => a.id !== patch.id); p.tombstones.push({ kind: 'automation', id: patch.id, v: p.lamport + 1, by: me }); p.lamport++; }
        else if (cur) { Object.assign(cur, structuredClone(src)); bump(cur); }
        else { const na = structuredClone(src) as AutomationPoint; bump(na); p.automation.push(na); }
      }
    }
    const scalars = forward ? cs.scalarsAfter : cs.scalarsBefore;
    for (const f of Object.keys(scalars)) {
      (p as unknown as Record<string, unknown>)[f] = structuredClone(scalars[f]);
      p.lamport++; p.scalars[f] = { v: p.lamport, by: me };
    }
  }
  undo(p: Project): boolean {
    const cs = this.undoStack.pop(); if (!cs) return false;
    this.stamp(p, cs, false); this.redoStack.push(cs); p.updatedAt = Date.now(); return true;
  }
  redo(p: Project): boolean {
    const cs = this.redoStack.pop(); if (!cs) return false;
    this.stamp(p, cs, true); this.undoStack.push(cs); p.updatedAt = Date.now(); return true;
  }
  clear() { this.undoStack = []; this.redoStack = []; }
}

// ---------- CRDT merge ----------
function tombWins(t: Tombstone, e: Versioned): boolean {
  const v = e._v ?? 0, by = e._by ?? '';
  return t.v > v || (t.v === v && t.by >= by);
}
function mergeFxList(local: Fx[], remote: Fx[], dead?: (f: Fx) => boolean): Fx[] {
  const out = new Map(local.map(f => [f.id, f]));
  for (const rf of remote) {
    const lf = out.get(rf.id);
    if (!lf || cmpVer(rf, lf) > 0) out.set(rf.id, structuredClone(rf));
  }
  for (const [id, f] of [...out]) if (dead?.(f)) out.delete(id);
  // Deterministic order: by ord (assigned at creation / reorder), then id.
  const hasOrd = [...out.values()].some(f => f.ord !== undefined);
  if (hasOrd) return [...out.values()].sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0) || a.id.localeCompare(b.id));
  const ordered: Fx[] = [];
  for (const rf of remote) if (out.has(rf.id)) { ordered.push(out.get(rf.id)!); out.delete(rf.id); }
  for (const f of out.values()) ordered.push(f);
  return ordered;
}
export function mergeProjects(local: Project, remoteIn: unknown): Project {
  if (!remoteIn || typeof remoteIn !== 'object') return local;
  const remote = remoteIn as Project;
  if (!Array.isArray(remote.tracks) || !Array.isArray(remote.clips)) return local;
  local.lamport = Math.max(local.lamport, remote.lamport ?? 0);
  // tombstones union
  const tombs = new Map(local.tombstones.map(t => [t.kind + ':' + t.id, t]));
  for (const t of remote.tombstones ?? []) {
    const k = t.kind + ':' + t.id, cur = tombs.get(k);
    if (!cur || t.v > cur.v || (t.v === cur.v && t.by > cur.by)) tombs.set(k, t);
  }
  local.tombstones = [...tombs.values()];
  const dead = (kind: string, id: Id, e: Versioned) => { const t = tombs.get(kind + ':' + id); return t ? tombWins(t, e) : false; };
  // scalars
  for (const f of [...SCALAR_FIELDS, 'loop'] as string[]) {
    const rv = remote.scalars?.[f], lv = local.scalars[f];
    if (rv && cmpScalar(rv, lv) > 0) {
      (local as unknown as Record<string, unknown>)[f] = structuredClone((remote as unknown as Record<string, unknown>)[f]);
      local.scalars[f] = { ...rv };
    }
  }
  // tracks
  const tmap = new Map(local.tracks.map(t => [t.id, t]));
  for (const rt of remote.tracks) {
    if (dead('track', rt.id, rt)) { tmap.delete(rt.id); continue; }
    const lt = tmap.get(rt.id);
    if (!lt || cmpVer(rt, lt) > 0) {
      const merged = structuredClone(rt);
      if (lt) merged.fx = mergeFxList(lt.fx, rt.fx, (f) => dead('fx', f.id, f));
      tmap.set(rt.id, merged);
    } else if (lt) {
      lt.fx = mergeFxList(lt.fx, rt.fx, (f) => dead('fx', f.id, f));
    }
  }
  for (const [id, t] of [...tmap]) if (dead('track', id, t)) tmap.delete(id);
  local.tracks = [...tmap.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  // clips + notes
  const cmap = new Map(local.clips.map(c => [c.id, c]));
  for (const rc of remote.clips) {
    if (dead('clip', rc.id, rc)) { cmap.delete(rc.id); continue; }
    const lc = cmap.get(rc.id);
    if (!lc || cmpVer(rc, lc) > 0) {
      const merged = structuredClone(rc);
      if (lc) {
        // notes merge individually regardless of clip winner
        const nmap = new Map(lc.notes.map(n => [n.id, n]));
        for (const rn of rc.notes) { const ln = nmap.get(rn.id); if (!ln || cmpVer(rn, ln) > 0) nmap.set(rn.id, structuredClone(rn)); }
        for (const [nid, n] of [...nmap]) if (dead('note', nid, n)) nmap.delete(nid);
        merged.notes = [...nmap.values()];
      }
      cmap.set(rc.id, merged);
    } else if (lc) {
      const nmap = new Map(lc.notes.map(n => [n.id, n]));
      for (const rn of rc.notes) { const ln = nmap.get(rn.id); if (!ln || cmpVer(rn, ln) > 0) nmap.set(rn.id, structuredClone(rn)); }
      for (const [nid, n] of [...nmap]) if (dead('note', nid, n)) nmap.delete(nid);
      lc.notes = [...nmap.values()];
    }
  }
  for (const [id, c] of [...cmap]) if (dead('clip', id, c)) cmap.delete(id);
  local.clips = [...cmap.values()].filter(c => tmap.has(c.trackId) || !remote.tracks.length);
  // automation
  const amap = new Map(local.automation.map(a => [a.id, a]));
  for (const ra of remote.automation ?? []) {
    if (dead('automation', ra.id, ra)) { amap.delete(ra.id); continue; }
    const la = amap.get(ra.id);
    if (!la || cmpVer(ra, la) > 0) amap.set(ra.id, structuredClone(ra));
  }
  for (const [id, a] of [...amap]) if (dead('automation', id, a)) amap.delete(id);
  local.automation = [...amap.values()];
  local.updatedAt = Date.now();
  return local;
}

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const pitchName = (m: number) => NOTE_NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
export const KEY_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
