// App shell: layout, timeline, transport, recording, import/export, projects.
import {
  Project, Track, Clip, Note, History, demoProject, emptyProject, makeTrack, makeClip,
  sortTracks, trackClips, beatsPerBar, projectEndBeat, clamp, uid, SYNTH_PRESETS, DRUM_KITS,
  presetById, pitchName, KEY_NAMES, FxType, makeFx,
} from './model';
import { Engine, renderOffline, projectEndBeatForExport, audioRate, analyserLevel } from './engine';
import * as store from './storage';
import { audioBufferToWav, zipStore, parseMidi, buildMidi, sha256Hex, bufToB64, b64ToBuf, download } from './io';
import { Collab, parseInviteHash, inviteLink, PeerPresence } from './collab';
import { renderPanel } from './panels';

const $ = (sel: string, root: ParentNode = document) => root.querySelector(sel) as HTMLElement | null;
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
const fmtPos = (p: Project, beat: number) => {
  const bpb = beatsPerBar(p);
  const bar = Math.floor(beat / bpb) + 1;
  const inBar = Math.floor(beat % bpb) + 1;
  const frac = Math.floor(((beat % 1)) * 10);
  return `${bar}.${inBar}.${frac}`;
};

interface RecState {
  trackId: string; mode: 'audio' | 'notes';
  startCtxTime: number; startBeat: number;
  recorder?: MediaRecorder; chunks: Blob[];
  liveNotes: Map<string, { pitch: number; startCtx: number }>;
  captured: { pitch: number; startBeat: number; durBeats: number; vel: number }[];
  stream?: MediaStream;
}
const KEYMAP: Record<string, number> = {
  a: 60, w: 61, s: 62, e: 63, d: 64, f: 65, t: 66, g: 67, y: 68, h: 69, u: 70, j: 71, k: 72, o: 73, l: 74, p: 75, ';': 76,
};

export interface MidiMsg { data: Uint8Array }
export interface MidiInputLike { id: string; name?: string; onmidimessage: ((e: MidiMsg) => void) | null }
export interface MidiAccessLike { inputs: Map<string, MidiInputLike>; onstatechange?: (() => void) | null }

export class App {
  project!: Project;
  engine = new Engine();
  history!: History;
  collab!: Collab;
  playheadBeat = 0;
  selectedTrackId: string | null = null;
  selectedClipIds = new Set<string>();
  selectedNoteIds = new Set<string>();
  clipboard: Clip[] = [];
  pxPerBeat = 56; trackH = 76;
  snapOn = true; snapBeats = 1;
  panelTab: string | null = null; panelH = 308;
  txBefore: Project | null = null; txLabel = '';
  bytesCache = new Map<string, ArrayBuffer>();
  bufferCache = new Map<string, AudioBuffer>();
  assetNames = new Map<string, string>();
  saveStatus = '';
  // recording
  recording: RecState | null = null;
  countInBars = 1; metronome = false; monitorOn = false;
  latencyMs = 12; armedTrackId: string | null = null;
  micStream: MediaStream | null = null; micSource: AudioNode | null = null;
  micAnalyser: AnalyserNode | null = null; micGain: GainNode | null = null;
  inputDevices: { deviceId: string; label: string }[] = [];
  selectedDeviceId = '';
  keyboardPlay = true;
  midiEnabled = false; midiStatus = 'MIDI not enabled';
  midiAccess: unknown = null;
  followMode = false; applyingRemote = false;
  remotePeers: PeerPresence[] = [];
  missingAudio = new Set<string>();
  panelHeights = 0;
  // DOM
  els: Record<string, HTMLElement> = {};
  meterEls: { el: HTMLElement; trackId: string; vertical: boolean }[] = [];
  waveformCache = new Map<string, Float32Array>();
  lastPresence = 0; lastSaveTimer: number | null = null;
  pendingClipBody: (() => void) | null = null;
  freshSeed = false; dirtySinceLoad = false;

  constructor() {
    this.history = new History(() => this.collab?.peerId ?? 'local', p => { this.project = p; });
    this.engine.getProject = () => this.project;
    this.engine.getBufferForHash = (hash) => this.bufferCache.get(hash) ?? null;
    this.engine.onPlayStateChange = (playing) => this.syncTransportButtons(playing);
    this.collab = new Collab({
      onStatus: (m, ok) => this.toast(m, ok === false),
      onPeers: (peers) => { this.remotePeers = peers; this.renderPresence(); if (this.panelTab === 'share') this.renderPanel(); },
      onRemoteProject: (merged) => this.onRemoteProject(merged),
      isFreshSeed: () => this.freshSeed && !this.dirtySinceLoad,
      onRemoteProjectReplace: (p) => this.onRemoteProjectReplace(p),
      onRemoteTransport: (beat, playing) => this.onRemoteTransport(beat, playing),
      onDirtyAudio: (missing) => { missing.forEach(x => this.missingAudio.add(x)); this.toast(`Receiving ${missing.length} shared audio file(s) in the background…`); this.renderTimeline(); },
      getProject: () => this.project,
      getLocalPresence: () => ({
        name: localStorage.getItem('nbl:name') || 'Guest', color: this.myColor(),
        beat: this.getPlayhead(), trackId: this.selectedTrackId,
        clipId: this.selectedClipIds.size ? [...this.selectedClipIds][0] : null,
        playing: this.engine.playing,
      }),
      getAudio: async (hash) => this.getAudioBytes(hash),
      putAudio: async (hash, bytes) => {
        this.bytesCache.set(hash, bytes); this.missingAudio.delete(hash);
        await store.saveAudio({ id: hash, hash, name: this.assetNames.get(hash) ?? 'shared audio', mime: 'audio/wav', durationSec: 0, sampleRate: 44100, channels: 1, bytes }).catch(() => undefined);
        this.bufferCache.delete(hash);
        void this.ensureDecoded(hash);
        this.renderTimeline();
      },
      collectAudioHashes: (p) => [...new Set(p.clips.filter(c => c.audioHash).map(c => c.audioHash!))],
    });
  }
  myColor(): string {
    let c = localStorage.getItem('nbl:color');
    if (!c) { c = '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0'); localStorage.setItem('nbl:color', c); }
    return c;
  }
  // ---------------- init / load ----------------
  async init() {
    const root = document.getElementById('app')!;
    root.innerHTML = '';
    this.buildShell(root);
    let list = await store.listProjects().catch(() => []);
    let project: Project | null = null;
    const lastId = await store.getMeta('lastProject').catch(() => null);
    const pick = list.find(p => p.id === lastId) ?? list[0];
    if (pick && Array.isArray(pick.project?.tracks)) project = pick.project;
    if (!project) {
      project = demoProject();
      this.freshSeed = true;
      await store.saveProject(project).catch(() => undefined);
      list = await store.listProjects().catch(() => [ { id: project!.id, name: project!.name, updatedAt: Date.now(), project: project! } ]);
    }
    this.project = project!;
    this.selectedTrackId = sortTracks(this.project)[0]?.id ?? null;
    if (this.project.loop.enabled) this.playheadBeat = this.project.loop.start;
    this.buildTransportBindings();
    this.renderAll();
    this.loadAllAudioBytes();
    this.bindGlobal();
    requestAnimationFrame(() => this.loop());
    // invite link?
    const invite = parseInviteHash();
    const sigUrl = this.signalingUrl();
    if (invite) {
      if (sigUrl) {
        const name = localStorage.getItem('nbl:name') || 'Guest';
        this.collab.start(sigUrl, invite.room, invite.secret, name);
        this.toast('Joining shared session from invite link…');
        setTimeout(() => this.collab.requestSyncFromAny(), 2500);
      } else {
        this.setPanel('share');
        this.toast('This invite link needs a signaling server URL. Enter one in the Share panel to join.', true);
      }
    }
    void this.saveNow().catch(() => undefined);
    this.toast('Welcome to NotBandLab. Press play — a demo song is loaded. Double-click a track row to add a clip.');
  }
  signalingUrl(): string {
    const saved = localStorage.getItem('nbl:signaling-url') || '';
    if (saved) return saved;
    const envUrl = (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_SIGNALING_URL ?? '';
    return envUrl || '';
  }
  buildShell(root: HTMLElement) {
    const top = h('div', 'topbar');
    // logo + project
    const logo = h('div', 'logo'); const mark = h('span', 'mark', 'N'); logo.append(mark, document.createTextNode('NotBandLab'));
    const sub = h('small', undefined, 'free browser DAW'); logo.appendChild(sub);
    const nameInput = h('input', 'projname') as HTMLInputElement; nameInput.id = 'projName'; nameInput.setAttribute('aria-label', 'Project name'); nameInput.placeholder = 'Project name';
    const projMenuWrap = h('div', 'menuwrap');
    const projBtn = h('button', undefined, 'Projects ▾'); projBtn.id = 'projMenuBtn'; projBtn.setAttribute('aria-haspopup', 'true');
    const projMenu = h('div', 'menu'); projMenu.id = 'projMenu';
    projMenuWrap.append(projBtn, projMenu);
    const undoBtn = h('button', undefined, '↩ Undo'); undoBtn.id = 'undoBtn'; undoBtn.title = 'Undo (Ctrl+Z)';
    const redoBtn = h('button', undefined, '↪ Redo'); redoBtn.id = 'redoBtn'; redoBtn.title = 'Redo (Ctrl+Shift+Z)';
    const saveStat = h('span', 'savestatus', ''); saveStat.id = 'saveStatus'; saveStat.setAttribute('aria-live', 'polite');
    top.append(logo, nameInput, projMenuWrap, undoBtn, redoBtn, saveStat);
    // transport
    const trans = h('div', 'transport');
    const recBtn = h('button', 'tbtn rec', '●'); recBtn.id = 'recBtn'; recBtn.title = 'Record (R) — arms recording on the armed track'; recBtn.setAttribute('aria-label', 'Record');
    const playBtn = h('button', 'tbtn primary', '▶'); playBtn.id = 'playBtn'; playBtn.title = 'Play/Pause (Space)'; playBtn.setAttribute('aria-label', 'Play or pause');
    const stopBtn = h('button', 'tbtn', '■'); stopBtn.id = 'stopBtn'; stopBtn.title = 'Stop (Space)'; stopBtn.setAttribute('aria-label', 'Stop');
    const loopBtn = h('button', 'tbtn', '🔁'); loopBtn.id = 'loopBtn'; loopBtn.title = 'Toggle loop region (L)'; loopBtn.setAttribute('aria-label', 'Toggle loop');
    const metroBtn = h('button', 'tbtn', '♩'); metroBtn.id = 'metroBtn'; metroBtn.title = 'Metronome'; metroBtn.setAttribute('aria-label', 'Metronome');
    const pos = h('div', 'posdisp', '1.1.0'); pos.id = 'posDisp';
    trans.append(recBtn, playBtn, stopBtn, loopBtn, metroBtn, pos);
    top.appendChild(trans);
    // tempo / sig / key
    const tc = h('div', 'tempoctl');
    tc.appendChild(h('label', undefined, 'Tempo'));
    const tempoIn = h('input') as HTMLInputElement; tempoIn.type = 'number'; tempoIn.min = '30'; tempoIn.max = '300'; tempoIn.id = 'tempoIn'; tempoIn.setAttribute('aria-label', 'Tempo BPM');
    const tapBtn = h('button', undefined, 'Tap'); tapBtn.id = 'tapBtn'; tapBtn.title = 'Tap tempo';
    const sigNum = h('select') as HTMLSelectElement; sigNum.id = 'sigNum'; sigNum.setAttribute('aria-label', 'Time signature numerator');
    [2, 3, 4, 5, 6, 7].forEach(n => sigNum.appendChild(new Option(String(n), String(n))));
    const sigDen = h('select') as HTMLSelectElement; sigDen.id = 'sigDen'; sigDen.setAttribute('aria-label', 'Time signature denominator');
    [2, 4, 8].forEach(n => sigDen.appendChild(new Option(String(n), String(n))));
    const keySel = h('select') as HTMLSelectElement; keySel.id = 'keySel'; keySel.setAttribute('aria-label', 'Key');
    KEY_NAMES.forEach((k, i) => keySel.appendChild(new Option(k, String(i))));
    const scaleSel = h('select') as HTMLSelectElement; scaleSel.id = 'scaleSel'; scaleSel.setAttribute('aria-label', 'Scale');
    scaleSel.append(new Option('major', 'major'), new Option('minor', 'minor'));
    tc.append(tempoIn, tapBtn, h('label', undefined, '/'), sigNum, sigDen, keySel, scaleSel);
    top.appendChild(tc);
    top.appendChild(h('div', 'spacer'));
    // master
    const mast = h('div', 'tempoctl');
    mast.appendChild(h('label', undefined, 'Master'));
    const mastVol = h('input') as HTMLInputElement; mastVol.type = 'range'; mastVol.min = '0'; mastVol.max = '1.2'; mastVol.step = '0.01'; mastVol.id = 'mastVol'; mastVol.setAttribute('aria-label', 'Master volume');
    const mastMeter = h('div', 'meterwrap'); mastMeter.style.width = '80px';
    const mastFill = h('div', 'meterfill'); mastMeter.appendChild(mastFill); mastFill.dataset.meter = 'master';
    mast.append(mastVol, mastMeter);
    top.appendChild(mast);
    // export menu
    const expWrap = h('div', 'menuwrap');
    const expBtn = h('button', 'primary', 'Export ▾'); expBtn.id = 'exportBtn';
    const expMenu = h('div', 'menu'); expMenu.id = 'exportMenu';
    expWrap.append(expBtn, expMenu);
    top.appendChild(expWrap);
    const shareBtn = h('button', undefined, 'Share'); shareBtn.id = 'shareBtn'; shareBtn.title = 'Collaborate on this song';
    top.appendChild(shareBtn);
    const helpBtn = h('button', undefined, '?'); helpBtn.id = 'helpBtn'; helpBtn.title = 'Keyboard shortcuts'; helpBtn.setAttribute('aria-label', 'Keyboard shortcuts');
    top.appendChild(helpBtn);
    root.appendChild(top);
    this.els.topbar = top;
    // toolbar
    const tb = h('div', 'toolbar');
    const addLabel = h('span', 'hint', 'Add track:'); tb.appendChild(addLabel);
    const mkAdd = (label: string, kind: Track['kind']) => {
      const b = h('button', undefined, label);
      b.onclick = () => this.addTrack(kind);
      return b;
    };
    tb.append(mkAdd('+ Instrument', 'instrument'), mkAdd('+ Drums', 'drums'), mkAdd('+ Audio', 'audio'));
    const sep1 = h('div', 'sep'); tb.appendChild(sep1);
    const snapBtn = h('button', 'active', 'Snap'); snapBtn.id = 'snapBtn'; snapBtn.title = 'Snap clips/notes to grid';
    const snapSel = h('select') as HTMLSelectElement; snapSel.id = 'snapSel'; snapSel.setAttribute('aria-label', 'Snap grid');
    snapSel.append(new Option('Bar', 'bar'), new Option('1/2', '0.5'), new Option('1/4', '1'), new Option('1/8', '0.5b'), new Option('1/16', '0.25'));
    snapSel.value = '1';
    tb.append(snapBtn, snapSel);
    const sep2 = h('div', 'sep'); tb.appendChild(sep2);
    tb.appendChild(h('span', 'hint', 'Zoom'));
    const zoomOut = h('button', undefined, '−'); zoomOut.onclick = () => this.setZoom(this.pxPerBeat / 1.3);
    const zoomIn = h('button', undefined, '+'); zoomIn.onclick = () => this.setZoom(this.pxPerBeat * 1.3);
    const zoomRange = h('input') as HTMLInputElement; zoomRange.type = 'range'; zoomRange.min = '14'; zoomRange.max = '220'; zoomRange.step = '1'; zoomRange.id = 'zoomRange'; zoomRange.setAttribute('aria-label', 'Timeline zoom');
    tb.append(zoomOut, zoomIn, zoomRange);
    tb.appendChild(h('div', 'spacer'));
    const tabBtns: [string, string][] = [['piano', '🎹 Piano Roll'], ['drums', '🥁 Drums'], ['mixer', '🎚 Mixer'], ['library', '🔁 Loops'], ['record', '● Record'], ['share', '👥 Share']];
    for (const [tab, label] of tabBtns) {
      const b = h('button', undefined, label); b.dataset.tab = tab;
      b.onclick = () => this.setPanel(this.panelTab === tab ? null : tab);
      tb.appendChild(b);
    }
    root.appendChild(tb);
    this.els.toolbar = tb;
    // clip bar
    const cb = h('div', 'clipbar'); cb.id = 'clipBar'; root.appendChild(cb); this.els.clipBar = cb;
    // main timeline
    const mainEl = h('div', 'main');
    const heads = h('div', 'trackheads'); heads.id = 'trackHeads';
    const headsInner = h('div'); headsInner.id = 'headsInner'; heads.appendChild(headsInner);
    const tlScroll = h('div', 'tlscroll'); tlScroll.id = 'tlScroll'; tlScroll.setAttribute('tabindex', '0'); tlScroll.setAttribute('aria-label', 'Timeline');
    const tlInner = h('div', 'tlinner'); tlInner.id = 'tlInner';
    const ruler = h('canvas', 'ruler'); ruler.id = 'ruler'; ruler.style.position = 'sticky';
    tlInner.appendChild(ruler);
    const loopDiv = h('div', 'loopregion'); loopDiv.id = 'loopRegion'; loopDiv.title = 'Loop region — drag in the ruler to set';
    tlInner.appendChild(loopDiv);
    const rows = h('div'); rows.id = 'rows'; tlInner.appendChild(rows);
    const ph = h('div', 'playhead'); ph.id = 'playhead'; tlInner.appendChild(ph);
    tlScroll.appendChild(tlInner);
    mainEl.append(heads, tlScroll);
    root.appendChild(mainEl);
    this.els.main = mainEl; this.els.tlScroll = tlScroll; this.els.tlInner = tlInner; this.els.rows = rows; this.els.headsInner = headsInner;
    // panel splitter + panel
    const splitter = h('div', 'splitter'); splitter.id = 'splitter'; splitter.title = 'Drag to resize panel';
    root.appendChild(splitter);
    const panel = h('section', 'panel hidden'); panel.id = 'panel'; panel.setAttribute('aria-label', 'Editor panel');
    const phead = h('div', 'paneltabs');
    const ptitle = h('h2', 'paneltitle', ''); ptitle.id = 'panelTitle';
    const pclose = h('button', undefined, '✕ Close');
    pclose.onclick = () => this.setPanel(null);
    phead.append(ptitle, h('div', 'spacer'), pclose);
    const pbody = h('div', 'panelbody'); pbody.id = 'panelBody';
    panel.append(phead, pbody);
    root.appendChild(panel);
    this.els.panel = panel; this.els.panelBody = pbody; this.els.panelTitle = ptitle;
    // hidden file inputs
    const mkInput = (id: string, accept: string, multiple: boolean) => {
      const inp = h('input') as HTMLInputElement; inp.type = 'file'; inp.id = id; inp.accept = accept; inp.multiple = multiple; inp.style.display = 'none';
      root.appendChild(inp); return inp;
    };
    mkInput('audioFileIn', 'audio/*,.wav,.mp3,.ogg,.m4a,.flac,.aiff,.aif', true);
    mkInput('midiFileIn', '.mid,.midi,audio/midi', true);
    mkInput('projFileIn', '.json,application/json', false);
    const veil = h('div', 'dropveil', 'Drop to add to timeline'); veil.id = 'dropVeil'; root.appendChild(veil);
    const toasts = h('div', 'toasts'); toasts.id = 'toasts'; root.appendChild(toasts);
  }
  buildTransportBindings() {
    const q = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
    const p = this.project;
    (q('projName') as HTMLInputElement).value = p.name;
    (q('tempoIn') as HTMLInputElement).value = String(p.tempo);
    (q('sigNum') as HTMLSelectElement).value = String(p.timeSigNum);
    (q('sigDen') as HTMLSelectElement).value = String(p.timeSigDen);
    (q('keySel') as HTMLSelectElement).value = String(p.keyRoot);
    (q('scaleSel') as HTMLSelectElement).value = p.keyScale;
    (q('mastVol') as HTMLInputElement).value = String(p.masterVolume);
    q('playBtn').onclick = () => this.togglePlay();
    q('stopBtn').onclick = () => this.stopTransport();
    q('recBtn').onclick = () => void this.toggleRecord();
    q('loopBtn').onclick = () => this.toggleLoop();
    q('metroBtn').onclick = () => { this.metronome = !this.metronome; this.engine.metronomeOn = this.metronome; this.syncTransportButtons(this.engine.playing); };
    q('undoBtn').onclick = () => this.undo();
    q('redoBtn').onclick = () => this.redo();
    q('shareBtn').onclick = () => this.setPanel('share');
    q('helpBtn').onclick = () => this.showShortcuts();
    let lastTap = 0; const taps: number[] = [];
    q('tapBtn').onclick = () => {
      const now = performance.now();
      if (now - lastTap > 1800) taps.length = 0;
      taps.push(now); lastTap = now;
      if (taps.length > 1) {
        const diffs: number[] = []; for (let i = 1; i < taps.length; i++) diffs.push(taps[i] - taps[i - 1]);
        const bpm = Math.round(60000 / (diffs.reduce((a, b) => a + b, 0) / diffs.length));
        this.setTempo(clamp(bpm, 30, 300));
      }
    };
    const tempoIn = q('tempoIn') as HTMLInputElement;
    tempoIn.onchange = () => this.setTempo(clamp(parseFloat(tempoIn.value) || 120, 30, 300));
    (q('sigNum') as HTMLSelectElement).onchange = (e) => this.mutate('Time signature', pr => { pr.timeSigNum = parseInt((e.target as HTMLSelectElement).value); });
    (q('sigDen') as HTMLSelectElement).onchange = (e) => this.mutate('Time signature', pr => { pr.timeSigDen = parseInt((e.target as HTMLSelectElement).value); });
    (q('keySel') as HTMLSelectElement).onchange = (e) => this.mutate('Key', pr => { pr.keyRoot = parseInt((e.target as HTMLSelectElement).value); });
    (q('scaleSel') as HTMLSelectElement).onchange = (e) => this.mutate('Key', pr => { pr.keyScale = (e.target as HTMLSelectElement).value as Project['keyScale']; });
    const mastVol = q('mastVol') as HTMLInputElement;
    mastVol.addEventListener('pointerdown', () => this.beginTx('Master volume'));
    mastVol.addEventListener('input', () => {
      this.project.masterVolume = parseFloat(mastVol.value);
      if (this.engine.master && this.engine.ctx) this.engine.master.gain.gain.setTargetAtTime(this.project.masterVolume, this.engine.ctx.currentTime, 0.02);
    });
    mastVol.addEventListener('change', () => this.commitTx());
    const nameIn = q('projName') as HTMLInputElement;
    nameIn.addEventListener('focus', () => this.beginTx('Rename project'));
    nameIn.addEventListener('change', () => { this.project.name = nameIn.value.trim() || 'Untitled'; this.commitTx(); });
    // zoom
    const zoomRange = q('zoomRange') as HTMLInputElement;
    zoomRange.value = String(this.pxPerBeat);
    zoomRange.oninput = () => this.setZoom(parseFloat(zoomRange.value), true);
    q('snapBtn').onclick = () => {
      this.snapOn = !this.snapOn;
      q('snapBtn').classList.toggle('active', this.snapOn);
    };
    (q('snapSel') as HTMLSelectElement).onchange = (e) => {
      const v = (e.target as HTMLSelectElement).value;
      this.snapBeats = v === 'bar' ? beatsPerBar(this.project) : v === '0.5b' ? 0.5 : parseFloat(v);
    };
    // menus
    q('projMenuBtn').onclick = (e) => { e.stopPropagation(); this.toggleMenu('projMenu', () => this.renderProjectsMenu()); };
    q('exportBtn').onclick = (e) => { e.stopPropagation(); this.toggleMenu('exportMenu', () => this.renderExportMenu()); };
    document.addEventListener('click', () => document.querySelectorAll('.menu.open').forEach(m => m.classList.remove('open')));
    // splitter drag
    this.bindSplitter();
    // timeline scroll sync
    const tlScroll = this.els.tlScroll;
    tlScroll.addEventListener('scroll', () => {
      const inner = this.els.headsInner;
      inner.style.transform = `translateY(${-tlScroll.scrollTop}px)`;
    });
    tlScroll.addEventListener('wheel', (e) => {
      if (e.ctrlKey || e.metaKey) { e.preventDefault(); this.setZoom(this.pxPerBeat * (e.deltaY < 0 ? 1.12 : 0.89)); }
    }, { passive: false });
  }
  toggleMenu(id: string, fill?: () => void) {
    const m = document.getElementById(id)!;
    const was = m.classList.contains('open');
    document.querySelectorAll('.menu.open').forEach(x => x.classList.remove('open'));
    if (!was) { fill?.(); m.classList.add('open'); }
  }
  bindSplitter() {
    const splitter = document.getElementById('splitter')!;
    let dragging = false;
    splitter.addEventListener('pointerdown', (e) => { dragging = true; splitter.setPointerCapture(e.pointerId); });
    splitter.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const root = document.getElementById('app')!;
      const hgt = clamp(root.clientHeight - e.clientY, 140, Math.max(200, root.clientHeight - 220));
      this.panelH = hgt;
      this.els.panel.style.height = hgt + 'px';
      document.documentElement.style.setProperty('--panelh', hgt + 'px');
    });
    splitter.addEventListener('pointerup', () => { dragging = false; });
  }
  // ---------------- transactions / mutate ----------------
  beginTx(label: string) { this.txBefore = structuredClone(this.project); this.txLabel = label; }
  commitTx(opts: { restart?: boolean; resetGraphs?: boolean; panel?: boolean } = {}) {
    if (!this.txBefore) return;
    const before = this.txBefore; this.txBefore = null;
    const wasPlaying = this.engine.playing;
    const beat = wasPlaying ? this.engine.currentBeat(this.project) : this.playheadBeat;
    const cs = this.history.commitFromBefore(before, this.project, this.txLabel);
    if (!cs) return;
    if (opts.resetGraphs) this.engine.resetGraphs(this.project);
    if (wasPlaying && opts.restart !== false) this.engine.restartAt(beat, this.project);
    this.afterEdit();
    this.renderTimeline(); this.renderHeads(); this.renderClipBar();
    if (opts.panel !== false && this.panelTab) this.renderPanel();
    this.updateTransportFields();
  }
  mutate(label: string, fn: (p: Project) => void, opts: { restart?: boolean; resetGraphs?: boolean; panel?: boolean } = {}): boolean {
    const wasPlaying = this.engine.playing;
    const beat = wasPlaying ? this.engine.currentBeat(this.project) : this.playheadBeat;
    const cs = this.history.mutate(this.project, label, fn);
    if (!cs) { this.renderAll(); return false; }
    if (opts.resetGraphs) this.engine.resetGraphs(this.project);
    if (wasPlaying && opts.restart !== false) this.engine.restartAt(beat, this.project);
    else if (!wasPlaying) this.engine.startBeat = this.playheadBeat;
    this.afterEdit();
    this.renderTimeline(); this.renderHeads(); this.renderClipBar(); this.updateTransportFields();
    if (opts.panel !== false && this.panelTab) this.renderPanel();
    return true;
  }
  afterEdit() {
    this.dirtySinceLoad = true;
    this.collab.onLocalEdit();
    this.scheduleSave();
    this.collab.publishPresence();
  }
  scheduleSave() {
    this.setSaveStatus('Saving…');
    if (this.lastSaveTimer) window.clearTimeout(this.lastSaveTimer);
    this.lastSaveTimer = window.setTimeout(() => void this.saveNow(), 600);
  }
  async saveNow() {
    try {
      await store.saveProject(this.project);
      await store.setMeta('lastProject', this.project.id).catch(() => undefined);
      this.setSaveStatus('Saved ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
    } catch {
      this.setSaveStatus('⚠ Storage full — export a project file!', true);
      this.toast('Browser storage is full or unavailable. Your work is still in memory — export a project file now to keep it safe on another machine.', true);
    }
  }
  setSaveStatus(s: string, err = false) {
    const el = document.getElementById('saveStatus'); if (!el) return;
    el.textContent = s; el.classList.toggle('err', err);
  }
  createId = (p = '') => uid(p);
  // ---------------- transport ----------------
  getPlayhead(): number { return this.engine.playing ? this.engine.currentBeat(this.project) : this.playheadBeat; }
  seek(beat: number, play = false) {
    beat = Math.max(0, beat);
    this.playheadBeat = beat;
    if (this.engine.playing || play) this.engine.play(this.project, beat);
    else this.engine.startBeat = beat;
    this.updatePlayheadEl();
    if (!this.applyingRemote) this.collab.broadcastTransport(beat, this.engine.playing);
  }
  togglePlay() {
    this.unlockAudio();
    if (this.engine.playing) {
      // pause keeps position
      this.playheadBeat = this.engine.currentBeat(this.project);
      this.engine.stop(this.project);
      this.playheadBeat = this.engine.startBeat;
    } else this.engine.play(this.project, this.playheadBeat);
    if (!this.applyingRemote) this.collab.broadcastTransport(this.getPlayhead(), this.engine.playing);
    this.collab.publishPresence(true);
  }
  play() { this.unlockAudio(); this.engine.play(this.project, this.playheadBeat); }
  stopTransport() {
    if (this.recording) void this.stopRecording(true);
    this.engine.stop(this.project);
    this.playheadBeat = this.engine.startBeat;
    if (!this.applyingRemote) this.collab.broadcastTransport(this.getPlayhead(), false);
    this.collab.publishPresence(true);
  }
  stopAtStart() { this.stopTransport(); this.seek(0); }
  syncTransportButtons(playing: boolean) {
    const pb = document.getElementById('playBtn'); if (pb) pb.textContent = playing ? '❚❚' : '▶';
    const lb = document.getElementById('loopBtn'); if (lb) lb.classList.toggle('active', this.project.loop.enabled);
    const mb = document.getElementById('metroBtn'); if (mb) mb.classList.toggle('active', this.metronome);
    const rb = document.getElementById('recBtn'); if (rb) rb.classList.toggle('active', !!this.recording);
  }
  toggleLoop() {
    this.mutate('Loop region', p => { p.loop.enabled = !p.loop.enabled; }, { restart: true });
    this.syncTransportButtons(this.engine.playing);
    this.renderTimeline();
  }
  setTempo(bpm: number) {
    bpm = clamp(Math.round(bpm), 30, 300);
    const wasPlaying = this.engine.playing;
    const beat = this.getPlayhead();
    const changed = this.mutate('Tempo', p => { p.tempo = bpm; }, { restart: false });
    void changed;
    const el = document.getElementById('tempoIn') as HTMLInputElement | null; if (el) el.value = String(bpm);
    if (wasPlaying) this.engine.restartAt(beat, this.project);
    this.collab.broadcastTransport(beat, this.engine.playing);
  }
  updateTransportFields() {
    const q = (id: string) => document.getElementById(id) as HTMLInputElement | null;
    const p = this.project;
    const tn = q('projName'); if (tn && document.activeElement !== tn) tn.value = p.name;
    const ti = q('tempoIn'); if (ti && document.activeElement !== ti) ti.value = String(p.tempo);
    const sn = q('sigNum') as HTMLSelectElement | null; if (sn) sn.value = String(p.timeSigNum);
    const sd = q('sigDen') as HTMLSelectElement | null; if (sd) sd.value = String(p.timeSigDen);
    const ks = q('keySel') as HTMLSelectElement | null; if (ks) ks.value = String(p.keyRoot);
    const sc = q('scaleSel') as HTMLSelectElement | null; if (sc) sc.value = p.keyScale;
    const mv = q('mastVol'); if (mv && document.activeElement !== mv) mv.value = String(p.masterVolume);
    this.syncTransportButtons(this.engine.playing);
  }
  undo() {
    if (this.recording) return;
    const was = this.engine.playing; const beat = this.getPlayhead();
    if (!this.history.undo(this.project)) { this.toast('Nothing to undo.'); return; }
    this.engine.resetGraphs(this.project);
    if (was) this.engine.restartAt(beat, this.project);
    this.afterEdit(); this.renderAll();
    this.toast(`Undid: tweaks applied`);
  }
  redo() {
    if (this.recording) return;
    const was = this.engine.playing; const beat = this.getPlayhead();
    if (!this.history.redo(this.project)) { this.toast('Nothing to redo.'); return; }
    this.engine.resetGraphs(this.project);
    if (was) this.engine.restartAt(beat, this.project);
    this.afterEdit(); this.renderAll();
  }
  // ---------------- tracks / clips ----------------
  addTrack(kind: Track['kind'], instrument?: string): Track {
    const names = { instrument: 'Synth', drums: 'Drums', audio: 'Audio' } as const;
    let n = 1; const base = names[kind];
    while (this.project.tracks.some(t => t.name === `${base} ${n}`)) n++;
    const t = makeTrack(kind, `${base} ${n}`, instrument);
    t.order = Math.max(0, ...this.project.tracks.map(x => x.order)) + 1;
    this.mutate('Add track', p => { p.tracks.push(t); }, { resetGraphs: true });
    this.selectedTrackId = t.id;
    this.renderAll();
    return t;
  }
  selectedTrack(): Track | null { return this.project.tracks.find(t => t.id === this.selectedTrackId) ?? null; }
  selectedClip(): Clip | null {
    if (this.selectedClipIds.size) { const c = this.project.clips.find(x => x.id === [...this.selectedClipIds][0]); if (c) return c; }
    return null;
  }
  selectTrack(id: string | null, clipId?: string) {
    this.selectedTrackId = id;
    if (clipId !== undefined) {
      this.selectedClipIds = clipId ? new Set([clipId]) : new Set();
      this.selectedNoteIds.clear();
    }
    this.renderTimeline(); this.renderHeads(); this.renderClipBar();
    if (this.panelTab === 'piano' || this.panelTab === 'drums' || this.panelTab === 'mixer') this.renderPanel();
    this.collab.publishPresence(true);
  }
  snapBeat(v: number): number {
    if (!this.snapOn) return Math.round(v * 100) / 100;
    const g = this.snapBeats;
    return clamp(Math.round(v / g) * g, 0, 1e6);
  }
  setZoom(px: number, fromSlider = false) {
    const old = this.pxPerBeat;
    this.pxPerBeat = clamp(px, 10, 260);
    void old;
    const zr = document.getElementById('zoomRange') as HTMLInputElement | null;
    if (zr && !fromSlider) zr.value = String(Math.round(this.pxPerBeat));
    this.renderTimeline();
  }
  compatTrackFor(clip: Clip, track: Track): boolean {
    return (clip.kind === 'audio' && track.kind === 'audio') ||
      (clip.kind === 'notes' && track.kind === 'instrument') ||
      (clip.kind === 'drums' && track.kind === 'drums');
  }
  deleteSelectedClips() {
    if (!this.selectedClipIds.size) return;
    const ids = new Set(this.selectedClipIds);
    this.mutate('Delete clip(s)', p => {
      p.clips = p.clips.filter(c => !ids.has(c.id));
      for (const id of ids) p.tombstones.push({ kind: 'clip', id, v: p.lamport + 1, by: 'local' });
    });
    this.selectedClipIds.clear(); this.renderAll();
  }
  duplicateClips(ids?: string[], atBeat?: number, selectNew = true) {
    const srcIds = ids ?? [...this.selectedClipIds];
    if (!srcIds.length) return;
    const newIds: string[] = [];
    this.mutate('Duplicate clip(s)', p => {
      for (const id of srcIds) {
        const c = p.clips.find(x => x.id === id); if (!c) continue;
        const copy = structuredClone(c) as Clip;
        copy.id = uid('clp'); copy.start = atBeat !== undefined ? atBeat : c.start + c.length;
        copy.name = c.name + ' copy';
        copy.notes = c.notes.map(n => ({ ...n, id: uid('note') }));
        newIds.push(copy.id); p.clips.push(copy);
      }
    });
    if (selectNew) { this.selectedClipIds = new Set(newIds); this.renderAll(); }
  }
  pasteClips() {
    if (!this.clipboard.length) return;
    const atBeat = this.snapBeat(this.getPlayhead());
    const newIds: string[] = [];
    this.mutate('Paste clip(s)', p => {
      for (const src of this.clipboard) {
        const copy = structuredClone(src) as Clip;
        copy.id = uid('clp');
        copy.start = atBeat;
        copy.notes = src.notes.map(n => ({ ...n, id: uid('note') }));
        newIds.push(copy.id); p.clips.push(copy);
      }
    });
    this.selectedClipIds = new Set(newIds);
    this.renderAll();
  }
  splitSelectedAtPlayhead() {
    const ph = this.getPlayhead();
    const targets = this.project.clips.filter(c => this.selectedClipIds.has(c.id) && ph > c.start + 0.01 && ph < c.start + c.length - 0.01);
    if (!targets.length) { this.toast('Select a clip that the playhead is inside, then split.'); return; }
    const newIds: string[] = [];
    this.mutate('Split clip(s)', p => {
      for (const tc of targets) {
        const c = p.clips.find(x => x.id === tc.id); if (!c) continue;
        const rel = ph - c.start;
        const right = structuredClone(c) as Clip;
        right.id = uid('clp'); right.start = ph; right.length = c.length - rel;
        right.offset = c.offset + rel; right.fadeIn = 0; right.name = c.name + ' (2)';
        if (c.kind !== 'audio') {
          const kept: Note[] = []; const moved: Note[] = [];
          for (const n of c.notes) {
            const nRel = this.project === p ? n.start : n.start;
            void nRel;
            if (n.start + n.dur <= c.offset + rel) kept.push(structuredClone(n));
            else if (n.start >= c.offset + rel) moved.push({ ...structuredClone(n), id: uid('note') });
            else {
              // straddling note: shorten left, new note on right
              kept.push({ ...structuredClone(n), dur: Math.max(0.05, c.offset + rel - n.start) });
              moved.push({ ...structuredClone(n), id: uid('note'), start: c.offset + rel, dur: Math.max(0.05, n.start + n.dur - (c.offset + rel)) });
            }
          }
          c.notes = kept; right.notes = moved;
        }
        c.length = rel; c.fadeOut = 0;
        p.clips.push(right); newIds.push(right.id);
      }
    });
    this.selectedClipIds = new Set(newIds);
    this.renderAll();
  }
  // ---------------- audio assets ----------------
  async getAudioBytes(hash: string): Promise<ArrayBuffer | null> {
    if (this.bytesCache.has(hash)) return this.bytesCache.get(hash)!;
    const rec = await store.loadAudio(hash).catch(() => null);
    if (rec) { this.bytesCache.set(hash, rec.bytes); this.assetNames.set(hash, rec.name); return rec.bytes; }
    return null;
  }
  async ensureDecoded(hash: string): Promise<AudioBuffer | null> {
    if (this.bufferCache.has(hash)) return this.bufferCache.get(hash)!;
    const bytes = await this.getAudioBytes(hash); if (!bytes) return null;
    try {
      const ctx = this.engine.ensure();
      const buf = await ctx.decodeAudioData(bytes.slice(0));
      this.bufferCache.set(hash, buf); this.engine.buffers.set(hash, buf);
      this.buildPeaks(hash, buf);
      return buf;
    } catch { return null; }
  }
  async loadAllAudioBytes() {
    const hashes = [...new Set(this.project.clips.filter(c => c.audioHash).map(c => c.audioHash!))];
    for (const hsh of hashes) void this.getAudioBytes(hsh).then(() => this.renderTimeline());
  }
  unlockAudio() {
    try {
      this.engine.ensure();
      const hashes = [...new Set(this.project.clips.filter(c => c.audioHash).map(c => c.audioHash!))];
      for (const hsh of hashes) void this.ensureDecoded(hsh);
      if (this.engine.ctx && this.engine.graphs.size !== this.project.tracks.length) this.engine.resetGraphs(this.project);
    } catch { /* ctx may be blocked until gesture; first gesture handles it */ }
  }
  async importAudioFiles(files: File[], trackId?: string, atBeat?: number) {
    this.unlockAudio();
    for (const file of files) {
      try {
        const bytes = await file.arrayBuffer();
        const hash = await sha256Hex(bytes);
        const ctx = this.engine.ensure();
        const buf = await ctx.decodeAudioData(bytes.slice(0));
        this.bytesCache.set(hash, bytes); this.bufferCache.set(hash, buf); this.engine.buffers.set(hash, buf);
        this.assetNames.set(hash, file.name);
        await store.saveAudio({ id: hash, hash, name: file.name, mime: file.type || 'audio', durationSec: buf.duration, sampleRate: buf.sampleRate, channels: buf.numberOfChannels, bytes })
          .catch(e => this.toast(`Stored in memory only (${(e as Error).message}). Export a project file to keep it.`, true));
        let track = trackId ? this.project.tracks.find(t => t.id === trackId && t.kind === 'audio') : (this.selectedTrack()?.kind === 'audio' ? this.selectedTrack() : this.project.tracks.find(t => t.kind === 'audio'));
        if (!track) track = this.addTrack('audio', undefined);
        const startBeat = this.snapBeat(atBeat ?? this.getPlayhead());
        const lenBeats = Math.max(0.25, buf.duration * this.project.tempo / 60);
        const clip: Clip = {
          id: uid('clp'), trackId: track!.id, name: file.name.replace(/\.[^.]+$/, ''), kind: 'audio',
          start: startBeat, length: lenBeats, offset: 0, contentLength: lenBeats, loop: false,
          gain: 1, fadeIn: 0, fadeOut: 0, notes: [], audioId: hash, audioHash: hash, stretch: true, _v: 1, _by: 'local',
        };
        this.mutate('Import audio', p => { p.clips.push(clip); });
        this.selectedTrackId = track!.id; this.selectedClipIds = new Set([clip.id]);
        this.renderAll();
        this.toast(`Imported ${file.name} (${buf.duration.toFixed(1)}s).`);
      } catch (e) {
        this.toast(`Could not import ${file.name}: ${(e as Error).message || 'unsupported audio'}`, true);
      }
    }
  }
  async importMidiFiles(files: File[], atBeat?: number) {
    let first = true;
    for (const file of files) {
      try {
        const bytes = await file.arrayBuffer();
        const parsed = parseMidi(bytes);
        if (!parsed.tracks.length) { this.toast(`${file.name}: no notes found.`, true); continue; }
        const startBeat = this.snapBeat(atBeat ?? this.getPlayhead());
        const created: string[] = [];
        this.mutate('Import MIDI', p => {
          if (first) { p.tempo = parsed.tempo; p.timeSigNum = parsed.timeSigNum; if (parsed.timeSigDen === 2 || parsed.timeSigDen === 4 || parsed.timeSigDen === 8) p.timeSigDen = parsed.timeSigDen; }
          for (const mt of parsed.tracks) {
            const isDrums = mt.notes.every(n => [36, 38, 39, 42, 45, 46, 47, 50, 54].includes(n.pitch));
            const track = makeTrack(isDrums ? 'drums' : 'instrument', mt.name || 'MIDI');
            track.order = Math.max(0, ...p.tracks.map(x => x.order), ...created.map(() => 0)) + created.length + 1;
            p.tracks.push(track); created.push(track.id);
            const maxEnd = Math.max(1, ...mt.notes.map(n => n.start + n.dur));
            const clip = makeClip(track, startBeat, Math.ceil(maxEnd));
            clip.name = mt.name || file.name;
            clip.contentLength = clip.length;
            clip.notes = mt.notes.map(n => ({ id: uid('note'), pitch: n.pitch, start: n.start, dur: n.dur, vel: n.vel, _v: 1, _by: 'local' as string }));
            p.clips.push(clip);
          }
        }, { resetGraphs: true });
        first = false;
        if (created.length) this.selectedTrackId = created[0];
        this.timelineScrollToBeat(startBeat);
        this.renderAll();
        this.toast(`Imported MIDI ${file.name} (${parsed.tempo} BPM).`);
      } catch (e) { this.toast(`Could not import MIDI ${file.name}: ${(e as Error).message}`, true); }
    }
  }
  timelineScrollToBeat(beat: number) {
    const sc = this.els.tlScroll; if (!sc) return;
    sc.scrollLeft = Math.max(0, beat * this.pxPerBeat - 60);
  }
  // ---------------- export ----------------
  async collectBuffers(): Promise<Map<string, AudioBuffer>> {
    const map = new Map<string, AudioBuffer>();
    const hashes = [...new Set(this.project.clips.filter(c => c.audioHash).map(c => c.audioHash!))];
    for (const hsh of hashes) { const b = await this.ensureDecoded(hsh); if (b) map.set(hsh, b); }
    return map;
  }
  async exportWav() {
    this.toast('Rendering mixdown… (same signal path as playback)');
    try {
      const buffers = await this.collectBuffers();
      const rendered = await renderOffline(this.project, buffers, {});
      download(audioBufferToWav(rendered), `${this.project.name || 'mix'}.wav`);
      this.toast('WAV mixdown exported — it matches what you hear, reverb tails included.');
    } catch (e) { this.toast(`Export failed: ${(e as Error).message}`, true); }
  }
  async exportStems() {
    if (!this.project.tracks.length) { this.toast('No tracks to export.', true); return; }
    this.toast('Rendering stems…');
    try {
      const buffers = await this.collectBuffers();
      const files: { name: string; data: Uint8Array }[] = [];
      for (const t of sortTracks(this.project)) {
        const rendered = await renderOffline(this.project, buffers, { stemTrackId: t.id, tailSec: 0.5 });
        const blob = audioBufferToWav(rendered);
        files.push({ name: `${String(t.order).padStart(2, '0')}-${t.name.replace(/[^\w-]+/g, '_')}.wav`, data: new Uint8Array(await blob.arrayBuffer()) });
      }
      download(zipStore(files), `${this.project.name || 'stems'}-stems.zip`);
      this.toast(`Exported ${files.length} stems as ZIP.`);
    } catch (e) { this.toast(`Stem export failed: ${(e as Error).message}`, true); }
  }
  exportMidi() {
    const tracks = sortTracks(this.project).filter(t => t.kind !== 'audio').map(t => {
      const notes: { pitch: number; start: number; dur: number; vel: number }[] = [];
      for (const c of trackClips(this.project, t.id)) {
        const iters = c.loop ? Math.max(1, Math.floor(c.length / Math.max(0.25, c.contentLength))) : 1;
        for (let k = 0; k < iters; k++) {
          const base = c.start + k * c.contentLength - (k === 0 ? c.offset : 0);
          for (const n of c.notes) {
            if (k === 0 && n.start < c.offset) continue;
            const abs = base + n.start;
            if (abs >= c.start + c.length) continue;
            notes.push({ pitch: n.pitch, start: Math.max(0, abs), dur: n.dur, vel: n.vel });
          }
        }
      }
      return { name: t.name, notes };
    }).filter(t => t.notes.length);
    if (!tracks.length) { this.toast('No note tracks to export.', true); return; }
    download(buildMidi(this.project.tempo, this.project.timeSigNum, this.project.timeSigDen, tracks), `${this.project.name || 'song'}.mid`);
    this.toast('MIDI exported.');
  }
  async exportProjectFile() {
    const hashes = [...new Set(this.project.clips.filter(c => c.audioHash).map(c => c.audioHash!))];
    const audios: Record<string, unknown> = {};
    for (const hsh of hashes) {
      const bytes = await this.getAudioBytes(hsh);
      if (bytes) audios[hsh] = { name: this.assetNames.get(hsh) ?? 'audio', mime: 'audio/wav', b64: bufToB64(bytes) };
    }
    const data = { app: 'notbandlab', formatVersion: 1, exportedAt: new Date().toISOString(), project: this.project, audios };
    download(new Blob([JSON.stringify(data)], { type: 'application/json' }), `${this.project.name || 'project'}.notbandlab.json`);
    this.toast('Project file exported — audio included. Import it on any machine.');
  }
  async importProjectFile(file: File) {
    try {
      const text = await file.text();
      const data = JSON.parse(text) as { app?: string; formatVersion?: number; project?: Project; audios?: Record<string, { name: string; mime: string; b64: string }> };
      if (data.app !== 'notbandlab' || !data.project || !Array.isArray(data.project.tracks) || !Array.isArray(data.project.clips)) throw new Error('This is not a NotBandLab project file.');
      if ((data.formatVersion ?? 1) > 1) throw new Error('This project file was made by a newer version.'); 
      for (const [hash, a] of Object.entries(data.audios ?? {})) {
        try {
          const bytes = b64ToBuf(a.b64);
          if ((await sha256Hex(bytes)) !== hash) { this.toast('One embedded audio file failed its hash check and was skipped.', true); continue; }
          this.bytesCache.set(hash, bytes); this.assetNames.set(hash, a.name);
          await store.saveAudio({ id: hash, hash, name: a.name, mime: a.mime, durationSec: 0, sampleRate: 44100, channels: 1, bytes }).catch(() => undefined);
        } catch { /* skip bad entry */ }
      }
      this.stopTransport();
      this.freshSeed = false; this.dirtySinceLoad = true;
      this.project = data.project;
      this.history.clear();
      this.selectedTrackId = sortTracks(this.project)[0]?.id ?? null;
      this.selectedClipIds.clear();
      this.playheadBeat = this.project.loop.enabled ? this.project.loop.start : 0;
      this.engine.startBeat = this.playheadBeat;
      if (this.engine.ctx) this.engine.resetGraphs(this.project);
      this.loadAllAudioBytes();
      this.scheduleSave();
      this.renderAll();
      this.collab.onLocalEdit();
      this.toast(`Opened “${this.project.name}”.`);
    } catch (e) { this.toast(`Could not open project file: ${(e as Error).message}`, true); }
  }
  // ---------------- projects ----------------
  async renderProjectsMenu() {
    const menu = document.getElementById('projMenu')!; menu.innerHTML = '';
    const list = await store.listProjects().catch(() => []);
    const newBlank = h('button', undefined, '＋ New blank song');
    newBlank.onclick = async () => { menu.classList.remove('open'); await this.openProject(emptyProject(), true); };
    const newDemo = h('button', undefined, '＋ New demo song');
    newDemo.onclick = async () => { menu.classList.remove('open'); await this.openProject(demoProject(), true); };
    menu.append(newBlank, newDemo);
    menu.appendChild(h('div', 'hint', 'Your projects — click to open'));
    if (!list.length) menu.appendChild(h('div', 'hint', 'None yet'));
    for (const rec of list) {
      const row = h('div', 'projrow');
      const open = h('button', rec.id === this.project.id ? 'grow active' : 'grow', rec.id === this.project.id ? '● ' + rec.name : rec.name) as HTMLButtonElement;
      open.style.background = 'transparent'; open.style.border = 'none'; open.style.textAlign = 'left';
      open.onclick = async () => { menu.classList.remove('open'); await this.openById(rec.id); };
      const dup = h('button', undefined, '⧉'); dup.title = 'Duplicate project';
      dup.onclick = async (e) => { e.stopPropagation(); const copy = structuredClone(rec.project) as Project; copy.id = uid('prj'); copy.name = rec.name + ' copy'; await store.saveProject(copy); this.renderProjectsMenu(); };
      const del = h('button', 'danger', '✕'); del.title = 'Delete project';
      del.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm(`Delete “${rec.name}”? This cannot be undone (export a project file first if unsure).`)) return;
        await store.deleteProject(rec.id);
        if (rec.id === this.project.id) await this.openProject(demoProject(), true);
        this.renderProjectsMenu();
      };
      row.append(open, dup, del); menu.appendChild(row);
    }
  }
  async openById(id: string) {
    await this.saveNow().catch(() => undefined);
    const list = await store.listProjects().catch(() => []);
    const rec = list.find(x => x.id === id);
    if (!rec) { this.toast('Project not found (storage may have been cleared).', true); return; }
    await this.openProject(rec.project, false);
  }
  async openProject(p: Project, saveFirst: boolean) {
    if (this.recording) await this.stopRecording(true);
    this.stopTransport();
    if (saveFirst) await store.saveProject(p).catch(() => undefined);
    this.freshSeed = false; this.dirtySinceLoad = true;
    this.project = p;
    this.history.clear();
    this.selectedTrackId = sortTracks(p)[0]?.id ?? null;
    this.selectedClipIds.clear(); this.selectedNoteIds.clear();
    this.playheadBeat = p.loop.enabled ? p.loop.start : 0;
    this.engine.startBeat = this.playheadBeat;
    if (this.engine.ctx) this.engine.resetGraphs(p);
    await store.setMeta('lastProject', p.id).catch(() => undefined);
    this.loadAllAudioBytes();
    this.renderAll();
    this.collab.onLocalEdit();
    this.toast(`Opened “${p.name}”.`);
  }
  renderExportMenu() {
    const menu = document.getElementById('exportMenu')!; menu.innerHTML = '';
    const items: [string, string, () => void][] = [
      ['⬇ WAV mixdown', 'Full stereo mix, effects & tails rendered', () => void this.exportWav()],
      ['⬇ Track stems (.zip)', 'One WAV per track', () => void this.exportStems()],
      ['⬇ MIDI file', 'Note tracks as .mid', () => this.exportMidi()],
      ['⬇ Project file (.json)', 'Song + audio, re-importable anywhere', () => void this.exportProjectFile()],
      ['⬆ Import audio…', 'WAV, MP3, OGG, M4A, FLAC…', () => document.getElementById('audioFileIn')?.click()],
      ['⬆ Import MIDI…', '.mid files', () => document.getElementById('midiFileIn')?.click()],
      ['⬆ Open project file…', '.notbandlab.json', () => document.getElementById('projFileIn')?.click()],
    ];
    for (const [label, hint, fn] of items) {
      const b = h('button', undefined, label);
      b.onclick = () => { menu.classList.remove('open'); fn(); };
      menu.appendChild(b);
      menu.appendChild(h('div', 'hint', hint));
    }
  }
  // ---------------- recording ----------------
  async toggleRecord() {
    if (this.recording) { await this.stopRecording(false); return; }
    await this.startRecording();
  }
  async startRecording() {
    const track = this.selectedTrack();
    if (!track) { this.toast('Add a track first, then arm it with ● on its header.', true); return; }
    this.armedTrackId = track.id;
    const isAudio = track.kind === 'audio';
    this.unlockAudio();
    if (isAudio) {
      try { await this.ensureMic(); }
      catch { this.toast('Microphone access was denied. Allow it in the browser address bar, then try again — or record notes on an instrument track instead.', true); return; }
    } else if (!this.engine.ctx) this.unlockAudio();
    const ctx = this.engine.ensure();
    const countBeats = this.countInBars * beatsPerBar(this.project);
    const secPerBeat = 60 / this.project.tempo;
    // count-in clicks before transport starts
    if (countBeats > 0) {
      const t0 = ctx.currentTime + 0.08;
      for (let i = 0; i < countBeats; i++) this.engine.click(t0 + i * secPerBeat, i % beatsPerBar(this.project) === 0 ? 1800 : 1100, 0.2);
      this.toast(`Count-in: ${this.countInBars} bar(s)…`);
      await new Promise(r => setTimeout(r, countBeats * secPerBeat * 1000 + 80));
      if (this.panelTab === 'record') this.renderPanel();
    }
    const startBeat = this.getPlayhead();
    this.engine.play(this.project, startBeat);
    const startCtx = this.engine.startCtxTime;
    const rec: RecState = { trackId: track.id, mode: isAudio ? 'audio' : 'notes', startCtxTime: startCtx, startBeat, liveNotes: new Map(), captured: [], chunks: [] };
    this.recording = rec;
    this.syncTransportButtons(true);
    if (isAudio && this.micStream) {
      try {
        const mr = new MediaRecorder(this.micStream);
        rec.recorder = mr; rec.chunks = [];
        mr.ondataavailable = (e) => { if (e.data.size) rec.chunks.push(e.data); };
        mr.start(200);
      } catch (e) { this.toast(`Recorder unavailable: ${(e as Error).message}`, true); }
    }
    this.toast(isAudio ? 'Recording audio on “' + track.name + '”. Press ■ or ● to stop.' : `Recording notes into “${track.name}” — play the keyboard, piano roll keys or a MIDI controller.`);
    this.collab.publishPresence(true);
  }
  async stopRecording(stopTransport: boolean) {
    const rec = this.recording; if (!rec) return;
    this.recording = null;
    const ctx = this.engine.ctx;
    const endCtx = ctx?.currentTime ?? rec.startCtxTime;
    const endBeatMusical = this.engine.playing && ctx ? this.engine.beatAtCtxTime(this.project, endCtx) : this.getPlayhead();
    let endBeat = endBeatMusical;
    if (endBeat <= rec.startBeat) endBeat = rec.startBeat + beatsPerBar(this.project);
    const track = this.project.tracks.find(t => t.id === rec.trackId);
    if (track) {
      if (rec.mode === 'notes') {
        // flush held notes
        for (const [, held] of rec.liveNotes) {
          const sBeat = this.relBeat(rec, held.startCtx);
          const eBeat = this.relBeat(rec, endCtx);
          if (eBeat - sBeat > 0.03) rec.captured.push({ pitch: held.pitch, startBeat: sBeat, durBeats: Math.max(0.08, eBeat - sBeat) * 0.95, vel: 0.85 });
        }
        rec.liveNotes.clear();
        if (rec.captured.length) {
          const loopLen = this.project.loop.enabled ? (this.project.loop.end - this.project.loop.start) : 0;
          const clipLen = loopLen > 0 ? loopLen : Math.max(beatsPerBar(this.project), Math.ceil(Math.max(...rec.captured.map(n => n.startBeat + n.durBeats))));
          const clip = makeClip(track, this.project.loop.enabled ? this.project.loop.start : rec.startBeat, clipLen);
          clip.name = track.name + ' take ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          clip.notes = rec.captured.map(n => ({ id: uid('note'), pitch: n.pitch, start: n.startBeat, dur: n.durBeats, vel: n.vel, _v: 1, _by: 'local' as string }));
          clip.contentLength = clipLen;
          this.mutate('Record notes', p => { p.clips.push(clip); });
          this.selectedClipIds = new Set([clip.id]);
          this.toast(`Recorded ${rec.captured.length} notes.`);
        } else this.toast('No notes were captured — play something while recording.');
      } else if (rec.recorder) {
        const blob = await new Promise<Blob>((resolve) => {
          const mr = rec.recorder!;
          mr.onstop = () => resolve(new Blob(rec.chunks, { type: mr.mimeType || 'audio/webm' }));
          try { mr.stop(); } catch { resolve(new Blob(rec.chunks, { type: 'audio/webm' })); }
        });
        try {
          const bytes = await blob.arrayBuffer();
          const hash = await sha256Hex(bytes);
          const buf = await ctx!.decodeAudioData(bytes.slice(0));
          this.bytesCache.set(hash, bytes); this.bufferCache.set(hash, buf); this.engine.buffers.set(hash, buf);
          this.assetNames.set(hash, 'Recording');
          await store.saveAudio({ id: hash, hash, name: 'Recording ' + new Date().toLocaleString(), mime: blob.type, durationSec: buf.duration, sampleRate: buf.sampleRate, channels: buf.numberOfChannels, bytes })
            .catch(() => this.toast('Recording kept in memory only — browser storage is full. Export a project file to keep it.', true));
          const latencyBeats = (this.latencyMs / 1000) * (this.project.tempo / 60);
          const elapsedBeats = Math.max(0.25, this.engine.virtualBeatAt(this.project, endCtx) - rec.startBeat);
          const clip: Clip = {
            id: uid('clp'), trackId: track.id, name: track.name + ' take', kind: 'audio',
            start: Math.max(0, rec.startBeat - latencyBeats), length: elapsedBeats + latencyBeats, offset: 0, contentLength: Math.max(0.25, buf.duration * this.project.tempo / 60),
            loop: false, gain: 1, fadeIn: 0, fadeOut: 0, notes: [], audioId: hash, audioHash: hash, stretch: true, _v: 1, _by: 'local',
          };
          if (clip.start + clip.length < rec.startBeat) { clip.offset = rec.startBeat - clip.start; clip.start = rec.startBeat; }
          if (this.project.loop.enabled && this.project.loop.end > this.project.loop.start && elapsedBeats > (this.project.loop.end - this.project.loop.start) * 0.5) {
            // recorded over the loop: place one loop-length clip whose content loops
            clip.start = this.project.loop.start;
            clip.length = this.project.loop.end - this.project.loop.start;
            clip.offset = Math.min(latencyBeats, clip.contentLength);
            clip.loop = true;
          }
          this.mutate('Record audio', p => { p.clips.push(clip); });
          this.selectedClipIds = new Set([clip.id]);
          this.toast('Audio recorded and latency-compensated (' + this.latencyMs + ' ms).');
        } catch (e) { this.toast(`Recording could not be decoded: ${(e as Error).message}`, true); }
      }
    }
    this.syncTransportButtons(this.engine.playing);
    this.renderAll();
    if (stopTransport && this.engine.playing) { this.engine.stop(this.project); this.playheadBeat = this.engine.startBeat; this.syncTransportButtons(false); }
  }
  relBeat(rec: RecState, ctxTime: number): number {
    if (!this.engine.ctx) return 0;
    const v = this.engine.virtualBeatAt(this.project, ctxTime);
    let rel = v - (rec.startBeat + (rec.startCtxTime - this.engine.startCtxTime) * this.project.tempo / 60);
    // rec.startBeat corresponds to virtual beat at startCtxTime; compute directly:
    const startVirtual = this.engine.startBeat + (rec.startCtxTime - this.engine.startCtxTime) * (this.project.tempo / 60);
    rel = v - startVirtual;
    if (this.project.loop.enabled && this.project.loop.end > this.project.loop.start) {
      const len = this.project.loop.end - this.project.loop.start;
      rel = ((rel % len) + len) % len;
    }
    return Math.max(0, rel);
  }
  handleLiveNote(trackId: string, midi: number, down: boolean, vel = 0.85) {
    this.unlockAudio();
    const track = this.project.tracks.find(t => t.id === trackId); if (!track) return;
    if (down) this.engine.liveNoteOn(this.project, trackId, midi, vel);
    else this.engine.liveNoteOff(trackId, midi);
    const rec = this.recording;
    if (rec && rec.mode === 'notes' && rec.trackId === trackId && this.engine.ctx && this.engine.ctx.currentTime >= rec.startCtxTime) {
      if (down) rec.liveNotes.set(String(midi), { pitch: midi, startCtx: this.engine.ctx.currentTime });
      else {
        const held = rec.liveNotes.get(String(midi));
        if (held) {
          rec.liveNotes.delete(String(midi));
          const s = this.relBeat(rec, held.startCtx), e = this.relBeat(rec, this.engine.ctx.currentTime);
          if (e - s > 0.03) rec.captured.push({ pitch: midi, startBeat: s, durBeats: Math.max(0.08, (e - s) * 0.95), vel });
          else if (e === s) rec.captured.push({ pitch: midi, startBeat: s, durBeats: 0.15, vel });
        }
      }
    }
    if (down && track.kind !== 'drums') this.flashKey(midi);
  }
  flashKey(_midi: number) { /* piano keys highlight handled by panels' RAF via engine state */ }
  async ensureMic() {
    if (this.micStream) return this.micStream;
    const audio: MediaStreamConstraints['audio'] = this.selectedDeviceId ? { deviceId: { exact: this.selectedDeviceId }, echoCancellation: false, noiseSuppression: false } : { echoCancellation: false, noiseSuppression: false };
    const stream = await navigator.mediaDevices.getUserMedia({ audio });
    this.micStream = stream;
    const ctx = this.engine.ensure();
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser(); analyser.fftSize = 512;
    src.connect(analyser);
    const gain = ctx.createGain(); gain.gain.value = this.monitorOn ? 0.9 : 0;
    src.connect(gain); gain.connect(this.engine.master!.input);
    this.micSource = src; this.micAnalyser = analyser; this.micGain = gain;
    await this.refreshDevices().catch(() => undefined);
    return stream;
  }
  async refreshDevices() {
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      this.inputDevices = devs.filter(d => d.kind === 'audioinput').map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Input ${i + 1}` }));
    } catch { this.inputDevices = []; }
  }
  setMonitor(on: boolean) {
    this.monitorOn = on;
    if (this.micGain && this.engine.ctx) this.micGain.gain.setTargetAtTime(on ? 0.9 : 0, this.engine.ctx.currentTime, 0.03);
  }
  async enableMidi() {
    const nav = navigator as Navigator & { requestMIDIAccess?: (o?: object) => Promise<unknown> };
    if (!nav.requestMIDIAccess) { this.midiStatus = 'Web MIDI is not supported in this browser (try Chrome/Edge on desktop).'; this.midiEnabled = false; return; }
    try {
      const access = await nav.requestMIDIAccess() as unknown as MidiAccessLike;
      this.midiAccess = access;
      const attach = () => {
        const names: string[] = [];
        access.inputs.forEach(inp => {
          names.push(inp.name || inp.id);
          inp.onmidimessage = (e: MidiMsg) => this.onMidiMessage(e);
        });
        this.midiStatus = names.length ? `MIDI inputs: ${names.join(', ')}` : 'MIDI enabled — no controllers detected. Plug one in and it will appear.';
      };
      attach();
      access.onstatechange = () => attach();
      this.midiEnabled = true;
    } catch {
      this.midiStatus = 'MIDI permission was denied. Allow MIDI access in the browser prompt, then try again.';
      this.midiEnabled = false;
    }
  }
  onMidiMessage(e: MidiMsg) {
    const [st, d1, d2] = e.data;
    const cmd = st & 0xf0;
    const trackId = (this.recording?.mode === 'notes' ? this.recording.trackId : this.armedTrackId) || this.selectedTrackId;
    if (!trackId) return;
    if (cmd === 0x90 && d2 > 0) this.handleLiveNote(trackId, d1, true, d2 / 127);
    else if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) this.handleLiveNote(trackId, d1, false);
  }
  // ---------------- collab callbacks ----------------
  onRemoteProjectReplace(p: Project) {
    this.freshSeed = false;
    this.history.clear();
    this.onRemoteProject(p);
    this.selectedClipIds.clear(); this.selectedNoteIds.clear();
  }
  onRemoteProject(merged: Project) {
    const was = this.engine.playing;
    const beat = this.getPlayhead();
    this.stopTransportQuiet();
    this.project = merged;
    this.engine.resetGraphs(this.project);
    this.playheadBeat = beat;
    this.engine.startBeat = beat;
    const validSel = this.project.tracks.some(t => t.id === this.selectedTrackId);
    if (!validSel) this.selectedTrackId = sortTracks(this.project)[0]?.id ?? null;
    this.selectedClipIds = new Set([...this.selectedClipIds].filter(id => this.project.clips.some(c => c.id === id)));
    this.loadAllAudioBytes();
    this.scheduleSave();
    this.renderAll();
    if (was) this.engine.restartAt(beat, this.project);
  }
  stopTransportQuiet() {
    if (this.engine.playing) { this.engine.playing = false; }
    if (this.engine.schedTimer) { window.clearInterval(this.engine.schedTimer); this.engine.schedTimer = null; }
    this.engine.stopVoices();
  }
  onRemoteTransport(beat: number, playing: boolean) {
    if (!this.followMode) return;
    this.applyingRemote = true;
    try {
      if (playing && !this.engine.playing) { this.playheadBeat = beat; this.engine.play(this.project, beat); }
      else if (playing && this.engine.playing && Math.abs(this.getPlayhead() - beat) > 2) { this.playheadBeat = beat; this.engine.restartAt(beat, this.project); }
      else if (!playing && this.engine.playing) { this.playheadBeat = beat; this.engine.stop(this.project); this.engine.startBeat = beat; }
    } finally { this.applyingRemote = false; }
    this.syncTransportButtons(this.engine.playing);
  }
  // ---------------- rendering ----------------
  renderAll() {
    this.renderHeads();
    this.renderTimeline();
    this.renderClipBar();
    this.updateTransportFields();
    if (this.panelTab) this.renderPanel();
    document.querySelectorAll('[data-tab]').forEach(b => b.classList.toggle('active', (b as HTMLElement).dataset.tab === this.panelTab));
  }
  setPanel(tab: string | null) {
    this.panelTab = tab;
    const panel = this.els.panel;
    if (!tab) { panel.classList.add('hidden'); }
    else {
      panel.classList.remove('hidden');
      panel.style.height = this.panelH + 'px';
      const titles: Record<string, string> = { piano: 'Piano Roll', drums: 'Drum Sequencer', mixer: 'Mixer & Effects', library: 'Loop Library', record: 'Record', share: 'Share / Collaborate' };
      this.els.panelTitle.textContent = titles[tab] ?? tab;
      this.renderPanel();
    }
    document.querySelectorAll('[data-tab]').forEach(b => b.classList.toggle('active', (b as HTMLElement).dataset.tab === tab));
  }
  renderPanel() { if (this.panelTab) renderPanel(this, this.els.panelBody); }
  totalBeats(): number {
    return Math.max(projectEndBeat(this.project) + beatsPerBar(this.project) * 2, beatsPerBar(this.project) * 8, this.getPlayhead() + 16);
  }
  renderHeads() {
    const inner = this.els.headsInner; if (!inner) return;
    inner.innerHTML = '';
    this.meterEls = this.meterEls.filter(m => !m.trackId.startsWith('__'));
    const tracks = sortTracks(this.project);
    for (const track of tracks) {
      const head = h('div', 'thead' + (track.id === this.selectedTrackId ? ' selected' : ''));
      head.style.height = this.trackH + 'px';
      head.style.setProperty('--tc', track.color);
      head.dataset.trackId = track.id;
      const row1 = h('div', 'row1');
      const sw = h('input') as HTMLInputElement; sw.type = 'color'; sw.value = track.color; sw.className = 'swatch'; sw.setAttribute('aria-label', 'Track colour'); sw.title = 'Track colour';
      sw.addEventListener('pointerdown', () => this.beginTx('Track colour'));
      sw.addEventListener('input', () => { track.color = sw.value; });
      sw.addEventListener('change', () => { this.commitTx({ restart: false }); this.renderTimeline(); });
      const nameIn = h('input', 'tname', '') as HTMLInputElement; nameIn.value = track.name; nameIn.setAttribute('aria-label', 'Track name');
      nameIn.addEventListener('focus', () => this.beginTx('Rename track'));
      nameIn.addEventListener('change', () => { track.name = nameIn.value.trim() || track.name; this.commitTx({ restart: false }); });
      nameIn.addEventListener('pointerdown', (e) => e.stopPropagation());
      row1.append(sw, nameIn);
      const row2 = h('div', 'row1');
      const arm = h('button', 'msb arm' + (this.armedTrackId === track.id ? ' on' : ''), '●'); arm.title = 'Arm for recording'; arm.setAttribute('aria-label', 'Arm track for recording');
      arm.onclick = () => { this.armedTrackId = this.armedTrackId === track.id ? null : track.id; this.selectedTrackId = track.id; this.renderHeads(); this.collab.publishPresence(true); };
      const mute = h('button', 'msb mute' + (track.mute ? ' on' : ''), 'M'); mute.title = 'Mute'; mute.setAttribute('aria-label', 'Mute track');
      mute.onclick = () => this.mutate('Mute', p => { const t = p.tracks.find(x => x.id === track.id)!; t.mute = !t.mute; });
      const solo = h('button', 'msb solo' + (track.solo ? ' on' : ''), 'S'); solo.title = 'Solo'; solo.setAttribute('aria-label', 'Solo track');
      solo.onclick = () => this.mutate('Solo', p => { const t = p.tracks.find(x => x.id === track.id)!; t.solo = !t.solo; });
      row2.append(arm, mute, solo);
      if (track.kind !== 'audio') {
        const sel = h('select') as HTMLSelectElement; sel.setAttribute('aria-label', 'Instrument');
        const list = track.kind === 'drums' ? DRUM_KITS : SYNTH_PRESETS;
        for (const pr of list) sel.appendChild(new Option(pr.name, pr.id));
        sel.value = track.instrument;
        sel.onchange = () => {
          const id = sel.value;
          this.mutate('Instrument', p => {
            const t = p.tracks.find(x => x.id === track.id)!;
            t.instrument = id; t.params = { ...(presetById(id)?.params ?? {}) };
          }, { resetGraphs: true });
          if (track.kind === 'instrument') this.engine.previewNote(track, 60);
        };
        row2.appendChild(sel);
      } else {
        row2.appendChild(h('span', 'hint', 'Audio track — drag audio files here'));
      }
      const del = h('button', 'msb danger', '✕'); del.title = 'Delete track'; del.setAttribute('aria-label', 'Delete track');
      del.onclick = () => {
        if (trackClips(this.project, track.id).length && !confirm(`Delete track “${track.name}” and its clips?`)) return;
        this.mutate('Delete track', p => {
          p.tracks = p.tracks.filter(t => t.id !== track.id);
          p.clips = p.clips.filter(c => c.trackId !== track.id);
          p.automation = p.automation.filter(a => a.trackId !== track.id);
          p.tombstones.push({ kind: 'track', id: track.id, v: p.lamport + 1, by: 'local' });
        }, { resetGraphs: true });
        if (this.selectedTrackId === track.id) this.selectedTrackId = sortTracks(this.project)[0]?.id ?? null;
        this.renderAll();
      };
      row2.appendChild(del);
      const row3 = h('div', 'sliders');
      const vol = h('input') as HTMLInputElement; vol.type = 'range'; vol.min = '0'; vol.max = '1.4'; vol.step = '0.01'; vol.value = String(track.volume); vol.setAttribute('aria-label', 'Track volume'); vol.title = 'Volume';
      vol.addEventListener('pointerdown', () => this.beginTx('Track volume'));
      vol.addEventListener('input', () => {
        track.volume = parseFloat(vol.value);
        const g = this.engine.graphs.get(track.id);
        if (g && this.engine.ctx) g.vol.gain.setTargetAtTime(this.project.tracks.some(t => t.solo) && !track.solo || track.mute ? 0 : track.volume, this.engine.ctx.currentTime, 0.02);
      });
      vol.addEventListener('change', () => this.commitTx({ restart: false }));
      const pan = h('input') as HTMLInputElement; pan.type = 'range'; pan.min = '-1'; pan.max = '1'; pan.step = '0.01'; pan.value = String(track.pan); pan.setAttribute('aria-label', 'Track pan'); pan.title = 'Pan';
      pan.addEventListener('pointerdown', () => this.beginTx('Track pan'));
      pan.addEventListener('input', () => {
        track.pan = parseFloat(pan.value);
        const g = this.engine.graphs.get(track.id);
        if (g && this.engine.ctx) g.pan.pan.setTargetAtTime(track.pan, this.engine.ctx.currentTime, 0.02);
      });
      pan.addEventListener('change', () => this.commitTx({ restart: false }));
      const mw = h('div', 'meterwrap'); mw.style.flex = '0 0 46px';
      const mf = h('div', 'meterfill'); mf.dataset.meter = track.id; mw.appendChild(mf);
      this.meterEls.push({ el: mf, trackId: track.id, vertical: false });
      row3.append(vol, pan, mw);
      head.append(row1, row2, row3);
      head.addEventListener('pointerdown', () => { if (this.selectedTrackId !== track.id) { this.selectedTrackId = track.id; this.renderHeads(); this.renderTimeline(); this.collab.publishPresence(true); } });
      inner.appendChild(head);
    }
    if (!tracks.length) inner.appendChild(h('div', 'hint', 'No tracks yet — use “Add track”.'));
  }
  renderTimeline() {
    const rowsEl = this.els.rows; if (!rowsEl) return;
    const total = this.totalBeats();
    const widthPx = Math.ceil(total * this.pxPerBeat) + 80;
    this.els.tlInner.style.width = widthPx + 'px';
    // ruler canvas
    const ruler = document.getElementById('ruler') as HTMLCanvasElement;
    const dpr = window.devicePixelRatio || 1;
    ruler.width = widthPx * dpr; ruler.height = 44 * dpr;
    ruler.style.width = widthPx + 'px';
    const rc = ruler.getContext('2d')!;
    rc.scale(dpr, dpr);
    rc.fillStyle = '#171a21'; rc.fillRect(0, 0, widthPx, 44);
    const bpb = beatsPerBar(this.project);
    rc.font = '600 11px system-ui'; rc.fillStyle = '#7d8698';
    for (let b = 0; b < total; b += 1) {
      const x = b * this.pxPerBeat;
      const isBar = Math.abs(b % bpb) < 0.001;
      rc.strokeStyle = isBar ? 'rgba(255,255,255,.18)' : 'rgba(255,255,255,.05)';
      rc.beginPath(); rc.moveTo(x, isBar ? 18 : 32); rc.lineTo(x, 44); rc.stroke();
      if (isBar) rc.fillText(String(Math.floor(b / bpb) + 1), x + 4, 30);
    }
    // loop region div
    const loopEl = document.getElementById('loopRegion')!;
    const lp = this.project.loop;
    loopEl.style.left = (lp.start * this.pxPerBeat) + 'px';
    loopEl.style.width = (Math.max(0, lp.end - lp.start) * this.pxPerBeat) + 'px';
    loopEl.classList.toggle('off', !lp.enabled);
    // rows + clips
    rowsEl.innerHTML = '';
    const tracks = sortTracks(this.project);
    for (const track of tracks) {
      const row = h('div', 'rowline' + (track.id === this.selectedTrackId ? ' selected' : ''));
      row.style.height = this.trackH + 'px';
      row.style.setProperty('--barpx', (bpb * this.pxPerBeat) + 'px');
      row.style.backgroundSize = (bpb * this.pxPerBeat) + 'px 100%';
      row.dataset.trackId = track.id;
      row.addEventListener('pointerdown', (e) => {
        if ((e.target as HTMLElement).closest('.clip')) return;
        this.selectedTrackId = track.id;
        const rect = this.els.tlInner.getBoundingClientRect();
        const beat = this.snapBeat((e.clientX - rect.left) / this.pxPerBeat);
        this.seek(beat);
        this.renderTimeline(); this.renderHeads(); this.collab.publishPresence(true);
      });
      row.addEventListener('dblclick', (e) => {
        if ((e.target as HTMLElement).closest('.clip')) return;
        if (track.kind === 'audio') { this.selectedTrackId = track.id; document.getElementById('audioFileIn')?.click(); return; }
        const rect = this.els.tlInner.getBoundingClientRect();
        const beat = this.snapBeat((e.clientX - rect.left) / this.pxPerBeat);
        const clip = makeClip(track, beat, bpb);
        clip.name = track.name + ' clip';
        this.mutate('Add clip', p => { p.clips.push(clip); });
        this.selectedTrackId = track.id; this.selectedClipIds = new Set([clip.id]);
        this.setPanel(track.kind === 'drums' ? 'drums' : 'piano');
        this.renderAll();
      });
      for (const clip of trackClips(this.project, track.id)) {
        const cel = this.clipEl(track, clip);
        row.appendChild(cel);
      }
      // automation mini-lane for selected track
      if (track.id === this.selectedTrackId) this.drawAutomationLane(row, track);
      rowsEl.appendChild(row);
    }
    this.renderPresence();
    this.updatePlayheadEl();
    this.collectMeters();
  }
  drawAutomationLane(row: HTMLElement, track: Track) {
    const pts = this.project.automation.filter(a => a.trackId === track.id && a.lane === 'volume').sort((a, b) => a.time - b.time);
    if (!pts.length) return;
    const cv = h('canvas', 'autolane') as HTMLCanvasElement;
    const w = this.totalBeats() * this.pxPerBeat, hh = 34;
    cv.width = Math.min(4000, w); cv.height = hh;
    cv.style.width = w + 'px';
    const c = cv.getContext('2d')!;
    c.strokeStyle = '#e8b93b'; c.lineWidth = 1.5; c.beginPath();
    pts.forEach((pt, i) => {
      const x = pt.time * this.pxPerBeat, y = hh - clamp(pt.value, 0, 1.4) / 1.4 * (hh - 4) - 2;
      if (i === 0) c.moveTo(x, y); else c.lineTo(x, y);
    });
    c.stroke();
    c.fillStyle = '#e8b93b';
    for (const pt of pts) { const x = pt.time * this.pxPerBeat, y = hh - clamp(pt.value, 0, 1.4) / 1.4 * (hh - 4) - 2; c.beginPath(); c.arc(x, y, 3, 0, 7); c.fill(); }
    row.appendChild(cv);
  }
  clipEl(track: Track, clip: Clip): HTMLElement {
    const el = h('div', 'clip' + (this.selectedClipIds.has(clip.id) ? ' selected' : ''));
    el.dataset.clipId = clip.id;
    el.style.left = (clip.start * this.pxPerBeat) + 'px';
    el.style.width = Math.max(8, clip.length * this.pxPerBeat) + 'px';
    const col = track.color;
    el.style.background = `linear-gradient(180deg, ${col}dd, ${col}99)`;
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', `Clip ${clip.name} on ${track.name}`);
    el.tabIndex = 0;
    const cv = h('canvas') as HTMLCanvasElement;
    el.appendChild(cv);
    const nm = h('span', 'cname', clip.name + (clip.loop ? ' ⟳' : '')); el.appendChild(nm);
    if (clip.kind === 'audio' && clip.audioHash && this.missingAudio.has(clip.audioHash)) {
      el.appendChild(h('span', 'waiting', '⏳ receiving shared audio…'));
    } else if (clip.kind === 'audio' && clip.audioHash && !this.bytesCache.has(clip.audioHash)) {
      el.appendChild(h('span', 'waiting', 'audio loading…'));
    }
    requestAnimationFrame(() => this.drawClipCanvas(track, clip, cv));
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter') this.openClipEditor(clip); });
    el.addEventListener('dblclick', (e) => { e.stopPropagation(); this.openClipEditor(clip); });
    el.addEventListener('pointerdown', (e) => this.clipPointerDown(e, track, clip, el));
    return el;
  }
  openClipEditor(clip: Clip) {
    this.selectedTrackId = clip.trackId;
    if (!this.selectedClipIds.has(clip.id)) this.selectedClipIds = new Set([clip.id]);
    if (clip.kind === 'notes') this.setPanel('piano');
    else if (clip.kind === 'drums') this.setPanel('drums');
    else { this.renderClipBar(); this.toast('Audio clip selected — use the clip bar to trim, fade, stretch and loop it.'); }
    this.renderHeads(); this.renderTimeline();
  }
  drawClipCanvas(track: Track, clip: Clip, cv: HTMLCanvasElement) {
    const wpx = Math.max(10, Math.floor(clip.length * this.pxPerBeat));
    const hpx = this.trackH - 10;
    cv.width = Math.min(1600, wpx); cv.height = hpx;
    const c = cv.getContext('2d'); if (!c) return;
    c.clearRect(0, 0, cv.width, cv.height);
    if (clip.kind === 'audio') {
      c.fillStyle = 'rgba(255,255,255,.55)';
      const peaks = clip.audioHash ? this.waveformCache.get(clip.audioHash) : undefined;
      if (peaks && peaks.length) {
        const per = peaks.length / Math.max(1, cv.width);
        for (let x = 0; x < cv.width; x++) {
          const v = peaks[Math.floor(x * per)] ?? 0;
          const hh = Math.max(1, v * (hpx / 2 - 4));
          c.fillRect(x, hpx / 2 - hh, 1, hh * 2);
        }
      } else {
        c.fillRect(0, hpx / 2 - 1, cv.width, 2);
      }
      return;
    }
    if (!clip.notes.length) return;
    const pitches = clip.notes.map(n => n.pitch);
    const lo = Math.min(...pitches), hi = Math.max(...pitches);
    const range = Math.max(1, hi - lo);
    c.fillStyle = 'rgba(255,255,255,.85)';
    const iters = clip.loop ? Math.max(1, Math.floor(clip.length / Math.max(0.25, clip.contentLength))) : 1;
    for (let k = 0; k < iters; k++) {
      for (const n of clip.notes) {
        if (k === 0 && n.start < clip.offset) continue;
        const s = k * clip.contentLength + n.start - (k === 0 ? clip.offset : 0);
        if (s < 0 || s >= clip.length) continue;
        const x = s / clip.length * cv.width;
        const y = hpx - 4 - (n.pitch - lo) / range * (hpx - 14);
        const w = Math.max(2, n.dur / clip.length * cv.width);
        c.fillRect(x, y, w, 4);
      }
    }
  }
  buildPeaks(hash: string, buf: AudioBuffer) {
    if (this.waveformCache.has(hash)) return;
    const ch = buf.getChannelData(0);
    const N = 800; const peaks = new Float32Array(N);
    const per = Math.floor(ch.length / N) || 1;
    for (let i = 0; i < N; i++) {
      let m = 0; const start = i * per;
      for (let j = 0; j < per; j += Math.max(1, Math.floor(per / 50))) m = Math.max(m, Math.abs(ch[start + j] ?? 0));
      peaks[i] = m;
    }
    this.waveformCache.set(hash, peaks);
  }
  clipPointerDown(e: PointerEvent, track: Track, clip: Clip, el: HTMLElement) {
    e.stopPropagation();
    this.unlockAudio();
    if (e.button !== 0) return;
    const wasSelected = this.selectedClipIds.has(clip.id);
    if (e.shiftKey) {
      if (wasSelected) this.selectedClipIds.delete(clip.id); else this.selectedClipIds.add(clip.id);
    } else if (!wasSelected) {
      this.selectedClipIds = new Set([clip.id]); this.selectedNoteIds.clear();
    }
    this.selectedTrackId = track.id;
    this.renderClipBar(); this.renderHeads();
    document.querySelectorAll('.clip').forEach(x => x.classList.toggle('selected', this.selectedClipIds.has((x as HTMLElement).dataset.clipId ?? '')));
    const rect = el.getBoundingClientRect();
    const relX = e.clientX - rect.left;
    const mode: 'move' | 'trimL' | 'trimR' = relX < 9 ? 'trimL' : relX > rect.width - 9 ? 'trimR' : 'move';
    const startX = e.clientX, startY = e.clientY;
    const group = this.project.clips.filter(c => this.selectedClipIds.has(c.id));
    const orig = new Map(group.map(c => [c.id, { start: c.start, length: c.length, offset: c.offset, trackId: c.trackId }]));
    this.beginTx(mode === 'move' ? 'Move clip' : 'Trim clip');
    const tracksSorted = sortTracks(this.project);
    const startRowIdx = tracksSorted.findIndex(t => t.id === track.id);
    let curRowDelta = 0;
    const apply = (dxBeats: number, dyRows: number) => {
      for (const c of group) {
        const o = orig.get(c.id)!;
        const live = this.project.clips.find(x => x.id === c.id); if (!live) continue;
        if (mode === 'move') {
          live.start = Math.max(0, o.start + dxBeats);
          const targetIdx = clamp(startRowIdx + dyRows + (tracksSorted.findIndex(t => t.id === o.trackId) - startRowIdx), 0, tracksSorted.length - 1);
          const target = tracksSorted[targetIdx];
          if (target && this.compatTrackFor(live, target) && tracksSorted.findIndex(t => t.id === live.trackId) !== targetIdx) live.trackId = target.id;
          else if (target && this.compatTrackFor(live, target)) live.trackId = target.id;
        } else if (mode === 'trimL') {
          const ns = clamp(o.start + dxBeats, 0, o.start + o.length - 0.1);
          const delta = ns - o.start;
          live.offset = clamp(o.offset + delta, 0, Math.max(0, live.contentLength - 0.1));
          live.start = ns; live.length = Math.max(0.1, o.length - delta);
        } else {
          live.length = clamp(o.length + dxBeats, 0.1, 1e5);
        }
        const dom = document.querySelector(`[data-clip-id="${c.id}"]`) as HTMLElement | null;
        if (dom) {
          dom.style.left = (live.start * this.pxPerBeat) + 'px';
          dom.style.width = Math.max(8, live.length * this.pxPerBeat) + 'px';
          if (mode === 'move' && live.trackId !== o.trackId) dom.style.outline = '2px dashed #fff';
        }
      }
    };
    const move = (ev: PointerEvent) => {
      const rawBeats = (ev.clientX - startX) / this.pxPerBeat;
      const snapped = mode === 'move' ? this.snapBeat((orig.get(clip.id)?.start ?? 0) + rawBeats) - (orig.get(clip.id)?.start ?? 0) : (this.snapOn ? this.snapBeat(rawBeats + (orig.get(clip.id)?.start ?? 0)) - (orig.get(clip.id)?.start ?? 0) : rawBeats);
      curRowDelta = mode === 'move' ? Math.round((ev.clientY - startY) / this.trackH) : 0;
      apply(snapped, curRowDelta);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      const moved = group.some(c => { const o = orig.get(c.id)!; const live = this.project.clips.find(x => x.id === c.id); return live && (Math.abs(live.start - o.start) > 0.001 || Math.abs(live.length - o.length) > 0.001 || live.trackId !== o.trackId); });
      if (!moved) {
        // plain click: restore tx snapshot state (nothing changed) and discard
        this.txBefore = null;
        this.selectedTrackId = track.id; this.renderAll();
        return;
      }
      this.commitTx({ restart: true });
      this.renderAll();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }
  renderClipBar() {
    const bar = this.els.clipBar; if (!bar) return;
    const clip = this.selectedClip();
    if (!clip) { bar.classList.remove('open'); bar.innerHTML = ''; return; }
    bar.classList.add('open');
    bar.innerHTML = '';
    const track = this.project.tracks.find(t => t.id === clip.trackId);
    bar.appendChild(h('strong', undefined, `Clip: ${clip.name}`));
    if (this.selectedClipIds.size > 1) bar.appendChild(h('span', 'hint', `(${this.selectedClipIds.size} selected)`));
    const numField = (label: string, val: number, set: (v: number) => void, step = 0.25) => {
      const wrap = h('span'); wrap.appendChild(h('label', undefined, label + ' '));
      const inp = h('input') as HTMLInputElement; inp.type = 'number'; inp.step = String(step); inp.value = String(Math.round(val * 100) / 100); inp.setAttribute('aria-label', label);
      inp.addEventListener('focus', () => this.beginTx(label));
      inp.addEventListener('change', () => { const v = parseFloat(inp.value); if (isFinite(v)) set(v); this.commitTx({ restart: true }); });
      wrap.appendChild(inp); return wrap;
    };
    bar.append(
      numField('Start', clip.start, v => { clip.start = clamp(v, 0, 1e5); }),
      numField('Length', clip.length, v => { clip.length = clamp(v, 0.1, 1e5); }),
    );
    const gainWrap = h('span'); gainWrap.appendChild(h('label', undefined, 'Gain '));
    const gain = h('input') as HTMLInputElement; gain.type = 'range'; gain.min = '0'; gain.max = '1.6'; gain.step = '0.01'; gain.value = String(clip.gain); gain.setAttribute('aria-label', 'Clip gain');
    gain.addEventListener('pointerdown', () => this.beginTx('Clip gain'));
    gain.addEventListener('input', () => { clip.gain = parseFloat(gain.value); });
    gain.addEventListener('change', () => this.commitTx({ restart: true }));
    gainWrap.appendChild(gain); bar.appendChild(gainWrap);
    const fadeField = (label: string, get: () => number, set: (v: number) => void) => {
      const wrap = h('span'); wrap.appendChild(h('label', undefined, label + ' '));
      const inp = h('input') as HTMLInputElement; inp.type = 'range'; inp.min = '0'; inp.max = String(Math.max(0.25, clip.length)); inp.step = '0.05'; inp.value = String(get()); inp.setAttribute('aria-label', label + ' beats');
      inp.addEventListener('pointerdown', () => this.beginTx(label));
      inp.addEventListener('input', () => set(parseFloat(inp.value)));
      inp.addEventListener('change', () => this.commitTx({ restart: true }));
      wrap.appendChild(inp); return wrap;
    };
    bar.append(fadeField('Fade in', () => clip.fadeIn, v => { clip.fadeIn = clamp(v, 0, clip.length); }), fadeField('Fade out', () => clip.fadeOut, v => { clip.fadeOut = clamp(v, 0, clip.length); }));
    const loopBtn = h('button', clip.loop ? 'active' : undefined, '⟳ Loop'); loopBtn.title = 'Repeat clip content to fill its length';
    loopBtn.onclick = () => this.mutate('Clip loop', p => { const c = p.clips.find(x => x.id === clip.id)!; c.loop = !c.loop; });
    bar.appendChild(loopBtn);
    if (clip.kind === 'audio') {
      const st = h('label'); const cb = h('input') as HTMLInputElement; cb.type = 'checkbox'; cb.checked = clip.stretch;
      cb.onchange = () => this.mutate('Clip stretch', p => { const c = p.clips.find(x => x.id === clip.id)!; c.stretch = cb.checked; });
      st.append(cb, document.createTextNode(' Stretch to tempo')); bar.appendChild(st);
    }
    const setLoopBtn = h('button', undefined, 'Set loop region to clip');
    setLoopBtn.onclick = () => this.mutate('Loop region', p => { p.loop = { enabled: true, start: clip.start, end: clip.start + clip.length }; });
    const splitBtn = h('button', undefined, '✂ Split at playhead'); splitBtn.onclick = () => this.splitSelectedAtPlayhead();
    const dupBtn = h('button', undefined, '⧉ Duplicate'); dupBtn.onclick = () => this.duplicateClips();
    const delBtn = h('button', 'danger', '🗑 Delete'); delBtn.onclick = () => this.deleteSelectedClips();
    const editBtn = h('button', undefined, clip.kind === 'drums' ? 'Open drum editor' : clip.kind === 'notes' ? 'Open piano roll' : 'Edit in mixer');
    editBtn.onclick = () => this.openClipEditor(clip);
    bar.append(setLoopBtn, splitBtn, dupBtn, delBtn, editBtn);
    void track;
  }
  renderPresence() {
    document.querySelectorAll('.remotecursor').forEach(x => x.remove());
    const inner = this.els.tlInner; if (!inner) return;
    for (const peer of this.remotePeers) {
      if (peer.beat < 0) continue;
      const d = h('div', 'remotecursor');
      d.style.left = (peer.beat * this.pxPerBeat) + 'px';
      d.style.background = peer.color;
      d.title = peer.name;
      inner.appendChild(d);
      const sel = document.querySelector(`[data-track-id="${peer.trackId ?? ''}"]`);
      void sel;
    }
  }
  updatePlayheadEl() {
    const ph = document.getElementById('playhead'); if (!ph) return;
    ph.style.left = (this.getPlayhead() * this.pxPerBeat) + 'px';
    const disp = document.getElementById('posDisp');
    if (disp) disp.textContent = fmtPos(this.project, this.getPlayhead());
  }
  collectMeters() {
    this.meterEls = [];
    document.querySelectorAll<HTMLElement>('[data-meter]').forEach(el => {
      const id = el.dataset.meter!;
      this.meterEls.push({ el, trackId: id, vertical: el.classList.contains('vfill') });
    });
  }
  loop = () => {
    this.updatePlayheadEl();
    for (const m of this.meterEls) {
      const lvl = m.trackId === 'master' ? (this.engine.ctx ? this.engine.masterLevel() : 0) : this.engine.level(m.trackId);
      if (m.vertical) m.el.style.height = Math.round(lvl * 100) + '%';
      else m.el.style.width = Math.round(lvl * 100) + '%';
    }
    // mic meter
    const mic = document.getElementById('micMeterFill');
    if (mic && this.micAnalyser) mic.style.width = Math.round(analyserLevel(this.micAnalyser) * 100) + '%';
    // drum step highlight
    if (this.panelTab === 'drums') this.highlightDrumStep();
    if (this.panelTab === 'piano') this.highlightPianoPlayhead();
    if (this.engine.playing && performance.now() - this.lastPresence > 700) {
      this.lastPresence = performance.now();
      this.collab.publishPresence();
    }
    requestAnimationFrame(this.loop);
  };
  highlightDrumStep() { /* panels set data attrs; handled by panel RAF callback registry */ (window as unknown as { _drumHighlight?: (b: number) => void })._drumHighlight?.(this.getPlayhead()); }
  highlightPianoPlayhead() { (window as unknown as { _pianoHighlight?: (b: number) => void })._pianoHighlight?.(this.getPlayhead()); }
  // ---------------- global bindings ----------------
  bindGlobal() {
    window.addEventListener('pointerdown', () => this.unlockAudio(), { once: false });
    document.addEventListener('keydown', (e) => this.onKeyDown(e));
    document.addEventListener('keyup', (e) => {
      if (!this.keyboardPlay) return;
      const t = e.target as HTMLElement;
      if (t.closest('input,select,textarea,[contenteditable]')) return;
      const midi = KEYMAP[e.key.toLowerCase()];
      if (midi !== undefined && !e.repeat) {
        const trackId = (this.recording?.mode === 'notes' ? this.recording.trackId : this.armedTrackId) || this.selectedTrackId;
        if (trackId) this.handleLiveNote(trackId, midi, false);
      }
    });
    // ruler interactions (loop region + seek/scrub)
    this.bindRuler();
    // file inputs
    (document.getElementById('audioFileIn') as HTMLInputElement).onchange = (e) => {
      const files = [...((e.target as HTMLInputElement).files ?? [])];
      void this.importAudioFiles(files);
      (e.target as HTMLInputElement).value = '';
    };
    (document.getElementById('midiFileIn') as HTMLInputElement).onchange = (e) => {
      const files = [...((e.target as HTMLInputElement).files ?? [])];
      void this.importMidiFiles(files);
      (e.target as HTMLInputElement).value = '';
    };
    (document.getElementById('projFileIn') as HTMLInputElement).onchange = (e) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (f) void this.importProjectFile(f);
      (e.target as HTMLInputElement).value = '';
    };
    // drag & drop
    const veil = document.getElementById('dropVeil')!;
    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) { dragDepth++; veil.classList.add('on'); } });
    window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) veil.classList.remove('on'); });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      e.preventDefault(); dragDepth = 0; veil.classList.remove('on');
      const files = [...(e.dataTransfer?.files ?? [])];
      if (!files.length) return;
      const rect = this.els.tlInner.getBoundingClientRect();
      const beat = Math.max(0, (e.clientX - rect.left) / this.pxPerBeat);
      let trackId: string | undefined;
      const rowEl = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-track-id]') as HTMLElement | null;
      if (rowEl) trackId = rowEl.dataset.trackId;
      const audios = files.filter(f => f.type.startsWith('audio') || /\.(wav|mp3|ogg|m4a|flac|aif|aiff)$/i.test(f.name));
      const midis = files.filter(f => /\.mid(i)?$/i.test(f.name) || f.type.includes('midi'));
      const projs = files.filter(f => /\.notbandlab\.json$/i.test(f.name) || /project/i.test(f.name) && f.type.includes('json'));
      for (const f of projs) void this.importProjectFile(f);
      if (audios.length) void this.importAudioFiles(audios, trackId, beat);
      if (midis.length) void this.importMidiFiles(midis, beat);
    });
    document.addEventListener('visibilitychange', () => { if (document.hidden) void this.saveNow().catch(() => undefined); });
    window.addEventListener('beforeunload', () => {
      try { localStorage.setItem('nbl:emergency:' + this.project.id, JSON.stringify(this.project)); } catch { /* noop */ }
      void this.saveNow().catch(() => undefined);
    });
  }
  bindRuler() {
    const ruler = document.getElementById('ruler')!;
    let mode: 'seek' | 'loop' | null = null;
    let loopStartBeat = 0;
    const beatAt = (clientX: number) => {
      const rect = this.els.tlInner.getBoundingClientRect();
      return Math.max(0, (clientX - rect.left) / this.pxPerBeat);
    };
    ruler.addEventListener('pointerdown', (e) => {
      const rect = ruler.getBoundingClientRect();
      const y = e.clientY - rect.top;
      const b = this.snapBeat(beatAt(e.clientX));
      if (y < 16) {
        mode = 'loop'; loopStartBeat = b;
        this.beginTx('Loop region');
        this.project.loop = { enabled: true, start: b, end: b + this.snapBeats };
      } else {
        mode = 'seek';
        this.seek(b);
      }
      ruler.setPointerCapture(e.pointerId);
      const move = (ev: PointerEvent) => {
        if (mode === 'loop') {
          const b2 = this.snapBeat(beatAt(ev.clientX));
          this.project.loop.start = Math.min(loopStartBeat, b2);
          this.project.loop.end = Math.max(loopStartBeat, b2) + (this.snapOn ? 0 : 0.001);
          if (this.project.loop.end <= this.project.loop.start) this.project.loop.end = this.project.loop.start + 0.25;
          this.renderTimeline();
        } else if (mode === 'seek') this.seek(this.snapBeat(beatAt(ev.clientX)));
      };
      const up = () => {
        ruler.removeEventListener('pointermove', move);
        ruler.removeEventListener('pointerup', up);
        if (mode === 'loop') { this.commitTx({ restart: true }); this.syncTransportButtons(this.engine.playing); }
        mode = null;
      };
      ruler.addEventListener('pointermove', move);
      ruler.addEventListener('pointerup', up);
    });
  }
  onKeyDown(e: KeyboardEvent) {
    const t = e.target as HTMLElement;
    const typing = !!t.closest('input,select,textarea,[contenteditable="true"]');
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void this.saveNow(); this.toast('Project saved.'); return; }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) this.redo(); else this.undo();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); this.redo(); return; }
    if (typing) { if (e.key === 'Escape') (t as HTMLInputElement).blur(); return; }
    if (e.key === '?') { this.showShortcuts(); return; }
    if (e.code === 'Space') {
      if ((e.target as HTMLElement).closest('button')) return; // let button activation happen
      e.preventDefault(); this.togglePlay(); return;
    }
    if (e.repeat) return;
    const k = e.key.toLowerCase();
    if ((e.metaKey || e.ctrlKey) && k === 'd') { e.preventDefault(); this.duplicateClips(); return; }
    if ((e.metaKey || e.ctrlKey) && k === 'v') {
      if (this.clipboard.length) this.pasteClips();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && k === 'c') {
      const sel = this.selectedClip();
      if (sel) this.clipboard = [structuredClone(sel)];
      return;
    }
    if (k === 'r' && !e.metaKey && !e.ctrlKey) { void this.toggleRecord(); return; }
    if (k === 'l' && !e.metaKey && !e.ctrlKey) { this.toggleLoop(); return; }
    if (k === 's' && !e.metaKey && !e.ctrlKey && !this.keyboardPlay) { this.splitSelectedAtPlayhead(); return; }
    if (k === 's' && !e.metaKey && !e.ctrlKey && this.keyboardPlay) { /* 's' plays a note when keyboard input is on */ }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      if (this.panelTab === 'piano' && this.selectedNoteIds.size) { (window as unknown as { _deleteSelectedNotes?: () => void })._deleteSelectedNotes?.(); return; }
      this.deleteSelectedClips(); return;
    }
    if (e.key === 'Home') { this.seek(0); return; }
    if (e.key === 'ArrowLeft') { this.seek(this.getPlayhead() - (e.shiftKey ? beatsPerBar(this.project) : 1)); return; }
    if (e.key === 'ArrowRight') { this.seek(this.getPlayhead() + (e.shiftKey ? beatsPerBar(this.project) : 1)); return; }
    if (e.key === '+' || e.key === '=') { this.setZoom(this.pxPerBeat * 1.2); return; }
    if (e.key === '-') { this.setZoom(this.pxPerBeat / 1.2); return; }
    if (k === 'x' && !e.metaKey && !e.ctrlKey) { this.splitSelectedAtPlayhead(); return; }
    // computer keyboard playing
    if (this.keyboardPlay && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const midi = KEYMAP[e.key.toLowerCase()];
      if (midi !== undefined) {
        const trackId = (this.recording?.mode === 'notes' ? this.recording.trackId : this.armedTrackId) || this.selectedTrackId;
        if (trackId) { this.handleLiveNote(trackId, midi, true); e.preventDefault(); }
      }
    }
  }
  showShortcuts() {
    document.querySelector('.modalbk')?.remove();
    const bk = h('div', 'modalbk');
    const modal = h('div', 'modal');
    const title = h('h2', undefined, 'Keyboard shortcuts'); title.style.marginTop = '0';
    const rows: [string, string][] = [
      ['Space', 'Play / pause'], ['R', 'Record (arm a track first)'], ['L', 'Toggle loop'], ['X', 'Split selected clip at playhead'],
      ['Ctrl/⌘+Z', 'Undo your last change'], ['Ctrl/⌘+Shift+Z', 'Redo'], ['Ctrl/⌘+D', 'Duplicate selected clip(s)'],
      ['Ctrl/⌘+C / V', 'Copy / paste clip'], ['Delete', 'Delete selected clip(s) or note(s)'], ['Ctrl/⌘+S', 'Save now (autosave is always on)'],
      ['Home', 'Go to start'], ['← / →', 'Move playhead 1 beat (Shift: 1 bar)'], ['+ / −', 'Zoom timeline'],
      ['A W S E D…', 'Play instrument from computer keyboard (toggle in Record panel)'],
      ['Shift+click clip', 'Select multiple clips'], ['Double-click empty row', 'Create a clip there'], ['Drag ruler top edge', 'Set loop region'],
      ['Ctrl+scroll timeline', 'Zoom'],
    ];
    const table = h('table');
    for (const [kkey, desc] of rows) {
      const tr = h('tr');
      const td1 = h('td'); const kb = h('kbd', undefined, kkey); td1.appendChild(kb);
      const td2 = h('td', undefined, desc);
      tr.append(td1, td2); table.appendChild(tr);
    }
    const close = h('button', 'primary', 'Close');
    close.onclick = () => bk.remove();
    modal.append(title, table, h('p', 'note-sm', 'In a shared session, undo only reverses your own edits.'), close);
    bk.appendChild(modal);
    bk.addEventListener('pointerdown', (e) => { if (e.target === bk) bk.remove(); });
    document.body.appendChild(bk);
    close.focus();
  }
  toast(msg: string, err = false) {
    const wrap = document.getElementById('toasts')!; 
    const t = h('div', 'toast' + (err ? ' err' : ''), msg);
    t.setAttribute('role', 'status');
    wrap.appendChild(t);
    setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .4s'; setTimeout(() => t.remove(), 450); }, err ? 6000 : 3800);
    while (wrap.children.length > 4) wrap.firstChild?.remove();
  }
}
export { pitchName, analyserLevel, audioRate, makeFx };
export type { FxType };
