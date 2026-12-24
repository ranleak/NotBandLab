// Bottom-panel editors: piano roll, drum sequencer, mixer/FX/automation,
// loop library, record settings, share/collaboration.
import type { App } from './app';
import { h } from './app';
import {
  Project, Track, Clip, Note, SYNTH_PRESETS, DRUM_KITS, DRUM_ROWS, FX_DEFS, FxType,
  makeClip, makeTrack, makeFx, presetById, trackClips, beatsPerBar, clamp, uid, pitchName,
} from './model';
import { Collab, parseInviteHash, inviteLink } from './collab';

const PARAM_LABELS: Record<string, string> = {
  cutoff: 'Cutoff Hz', resonance: 'Resonance', attack: 'Attack s', decay: 'Decay s', sustain: 'Sustain', release: 'Release s',
  kickPitch: 'Kick pitch', snareDecay: 'Snare decay', hatDecay: 'Hat decay', tone: 'Tone',
};
const PARAM_RANGES: Record<string, [number, number, number]> = {
  cutoff: [40, 12000, 10], resonance: [0.3, 8, 0.1], attack: [0.003, 1.2, 0.005], decay: [0.03, 1.2, 0.01],
  sustain: [0, 1, 0.01], release: [0.03, 2, 0.01],
  kickPitch: [-0.4, 0.4, 0.01], snareDecay: [0.04, 0.4, 0.005], hatDecay: [0.015, 0.25, 0.005], tone: [0, 1, 0.01],
};

export function renderPanel(app: App, box: HTMLElement) {
  box.innerHTML = '';
  switch (app.panelTab) {
    case 'piano': renderPiano(app, box); break;
    case 'drums': renderDrums(app, box); break;
    case 'mixer': renderMixer(app, box); break;
    case 'library': renderLibrary(app, box); break;
    case 'record': renderRecord(app, box); break;
    case 'share': renderShare(app, box); break;
    default: box.appendChild(h('p', 'hint', 'Select a panel above.'));
  }
}

function editableClip(app: App, kind: 'notes' | 'drums'): Clip | null {
  const sel = app.selectedClip();
  if (sel?.kind === kind) return sel;
  const track = app.selectedTrack();
  if (track) {
    const clips = trackClips(app.project, track.id).filter(c => c.kind === kind);
    if (clips.length) return clips[0];
  }
  return app.project.clips.find(c => c.kind === kind) ?? null;
}
function clipChooser(app: App, clip: Clip | null, kind: 'notes' | 'drums', onCreate: () => void): HTMLElement {
  const bar = h('div');
  bar.style.cssText = 'display:flex;gap:8px;align-items:center;padding:8px 12px;border-bottom:1px solid var(--line);flex-wrap:wrap';
  if (clip) {
    const track = app.project.tracks.find(t => t.id === clip.trackId);
    bar.appendChild(h('span', undefined, `Clip “${clip.name}”`));
    if (track) bar.appendChild(h('span', 'hint', `on ${track.name} · ${clip.length.toFixed(1)} beats · drag the timeline clip to move it`));
    const sel = h('select') as HTMLSelectElement; sel.setAttribute('aria-label', 'Switch clip');
    const sameKind = app.project.clips.filter(c => c.kind === kind);
    for (const c of sameKind) {
      const t = app.project.tracks.find(x => x.id === c.trackId);
      sel.appendChild(new Option(`${c.name} (${t?.name ?? ''})`, c.id));
    }
    sel.value = clip.id;
    sel.onchange = () => { const c = app.project.clips.find(x => x.id === sel.value); if (c) { app.selectedTrackId = c.trackId; app.selectedClipIds = new Set([c.id]); app.selectedNoteIds.clear(); app.renderAll(); } };
    bar.appendChild(sel);
  } else {
    bar.appendChild(h('span', 'hint', 'No clip yet for this editor.'));
  }
  const nb = h('button', 'primary', '＋ New clip at playhead');
  nb.onclick = onCreate;
  bar.appendChild(nb);
  return bar;
}
function createClipOnSelected(app: App, kind: 'notes' | 'drums') {
  let track = app.selectedTrack();
  const wantKind = kind === 'drums' ? 'drums' : 'instrument';
  if (!track || track.kind !== wantKind) track = app.project.tracks.find(t => t.kind === wantKind) ?? app.addTrack(wantKind as Track['kind']);
  const clip = makeClip(track, app.snapBeat(app.getPlayhead()), beatsPerBar(app.project) * 4);
  clip.contentLength = clip.length;
  app.mutate('Add clip', p => { p.clips.push(clip); }, {});
  app.selectedTrackId = track.id; app.selectedClipIds = new Set([clip.id]); app.selectedNoteIds.clear();
  app.renderAll();
}

// ---------------- piano roll ----------------
function renderPiano(app: App, box: HTMLElement) {
  const clip = editableClip(app, 'notes');
  box.appendChild(clipChooser(app, clip, 'notes', () => createClipOnSelected(app, 'notes')));
  if (!clip) { box.appendChild(h('p', 'hint', 'Create a clip above, then click its grid to add notes.')); return; }
  const track = app.project.tracks.find(t => t.id === clip.trackId)!;
  const prPx = 52, rowH = 14, hi = 84, lo = 36;
  const widthBeats = Math.max(clip.contentLength, clip.length);
  const quantizeVals: [string, number][] = [['1/16', 0.25], ['1/8', 0.5], ['1/4', 1], ['1/2', 2]];
  let quant = 0.25; let newLen = 1;
  const tools = h('div');
  tools.style.cssText = 'display:flex;gap:10px;align-items:center;padding:6px 12px;border-bottom:1px solid var(--line);flex-wrap:wrap';
  const qSel = h('select') as HTMLSelectElement; qSel.setAttribute('aria-label', 'Quantize grid');
  for (const [label, v] of quantizeVals) qSel.appendChild(new Option(label, String(v)));
  qSel.value = '0.25';
  qSel.onchange = () => { quant = parseFloat(qSel.value); };
  const lenSel = h('select') as HTMLSelectElement; lenSel.setAttribute('aria-label', 'New note length');
  for (const [label, v] of quantizeVals) lenSel.appendChild(new Option(label, String(v)));
  lenSel.value = '1';
  lenSel.onchange = () => { newLen = parseFloat(lenSel.value); };
  const qBtn = h('button', undefined, 'Quantize selected');
  qBtn.onclick = () => {
    const ids = app.selectedNoteIds;
    app.mutate('Quantize notes', p => {
      const c = p.clips.find(x => x.id === clip.id)!;
      for (const n of c.notes) if (!ids.size || ids.has(n.id)) n.start = Math.round(n.start / quant) * quant;
    });
    app.renderPanel();
  };
  const delBtn = h('button', 'danger', 'Delete selected notes');
  delBtn.onclick = () => deleteSelectedNotes(app, clip);
  (window as unknown as { _deleteSelectedNotes?: () => void })._deleteSelectedNotes = () => deleteSelectedNotes(app, clip);
  tools.append(h('span', 'hint', 'Grid'), qSel, h('span', 'hint', 'Note length'), lenSel, qBtn, delBtn,
    h('span', 'hint', 'Click grid to add · drag notes to move · drag right edge to resize · double-click deletes · keys on the left play the instrument'));
  box.appendChild(tools);

  const wrap = h('div', 'prwrap');
  const keys = h('div', 'prkeys');
  const keysInner = h('div'); keysInner.style.position = 'relative'; keysInner.style.height = ((hi - lo + 1) * rowH) + 'px';
  keys.appendChild(keysInner);
  for (let pitch = hi; pitch >= lo; pitch--) {
    const isBlack = [1, 3, 6, 8, 10].includes(pitch % 12);
    const key = h('div', 'prkey' + (isBlack ? ' black' : ''), pitch % 12 === 0 ? pitchName(pitch) : '');
    key.style.top = ((hi - pitch) * rowH) + 'px'; key.style.height = rowH + 'px';
    key.dataset.pitch = String(pitch);
    key.addEventListener('pointerdown', (e) => { e.preventDefault(); app.handleLiveNote(track.id, pitch, true); key.classList.add('playing'); });
    const off = () => { app.handleLiveNote(track.id, pitch, false); key.classList.remove('playing'); };
    key.addEventListener('pointerup', off); key.addEventListener('pointerleave', off);
    keysInner.appendChild(key);
  }
  const main = h('div', 'prmain');
  const scroll = h('div', 'prscroll');
  const grid = h('div', 'prgrid');
  grid.style.width = (widthBeats * prPx) + 'px';
  grid.style.height = ((hi - lo + 1) * rowH) + 'px';
  grid.style.setProperty('--prbeat', prPx + 'px');
  const bpb = beatsPerBar(app.project);
  grid.style.backgroundImage = `linear-gradient(90deg, rgba(255,255,255,.16) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,.06) 1px, transparent 1px), linear-gradient(0deg, rgba(255,255,255,.05) 1px, transparent 1px)`;
  grid.style.backgroundSize = `${prPx * bpb}px 100%, ${prPx}px 100%, 100% ${rowH}px`;
  grid.setAttribute('aria-label', 'Piano roll grid');
  const playLine = h('div', 'prplay'); playLine.style.display = 'none'; grid.appendChild(playLine);
  const drawNotes = () => {
    grid.querySelectorAll('.note').forEach(n => n.remove());
    for (const note of clip.notes) {
      if (note.pitch < lo || note.pitch > hi) continue;
      const el = h('div', 'note' + (app.selectedNoteIds.has(note.id) ? ' sel' : ''));
      el.dataset.noteId = note.id;
      el.style.left = (note.start * prPx) + 'px';
      el.style.width = Math.max(3, note.dur * prPx - 1) + 'px';
      el.style.top = ((hi - note.pitch) * rowH + 1) + 'px';
      el.style.height = (rowH - 2) + 'px';
      el.title = `${pitchName(note.pitch)} · vel ${Math.round(note.vel * 100)}`;
      el.addEventListener('pointerdown', (e) => notePointerDown(app, e, clip, note, el, prPx, quant, drawNotes, drawVel));
      el.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        app.mutate('Delete note', p => {
          const c = p.clips.find(x => x.id === clip.id)!;
          c.notes = c.notes.filter(n => n.id !== note.id);
          p.tombstones.push({ kind: 'note', id: note.id, v: p.lamport + 1, by: 'local' });
        });
        app.selectedNoteIds.delete(note.id);
        app.renderPanel(); app.renderTimeline();
      });
      grid.appendChild(el);
    }
  };
  grid.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).closest('.note')) return;
    const rect = grid.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    const start = Math.round((x / prPx) / quant) * quant;
    const pitch = hi - Math.floor(y / rowH);
    if (pitch < lo || pitch > hi) return;
    const note: Note = { id: uid('note'), pitch, start, dur: newLen, vel: 0.85, _v: 1, _by: 'local' };
    app.mutate('Add note', p => { p.clips.find(c => c.id === clip.id)!.notes.push(note); });
    app.selectedNoteIds = new Set([note.id]);
    app.handleLiveNote(track.id, pitch, true);
    setTimeout(() => app.handleLiveNote(track.id, pitch, false), 180);
    drawNotes(); drawVel();
  });
  scroll.appendChild(grid);
  // velocity lane
  const velWrap = h('div', 'velwrap');
  const velCv = h('canvas') as HTMLCanvasElement;
  velWrap.appendChild(velCv);
  const velLabel = h('span', 'hint', 'Velocity — drag a diamond ↑↓');
  velLabel.style.cssText = 'position:absolute;left:8px;top:4px;pointer-events:none';
  velWrap.appendChild(velLabel);
  const drawVel = () => {
    const w = widthBeats * prPx, hh = 58;
    velCv.width = Math.min(4000, w); velCv.height = hh;
    velCv.style.width = w + 'px';
    const c = velCv.getContext('2d')!;
    c.clearRect(0, 0, w, hh);
    c.strokeStyle = 'rgba(255,255,255,.15)'; c.beginPath(); c.moveTo(0, hh - 6); c.lineTo(w, hh - 6); c.stroke();
    c.strokeStyle = '#7ac74f'; c.beginPath();
    const sorted = [...clip.notes].sort((a, b) => a.start - b.start);
    sorted.forEach((n, i) => { const x = n.start * prPx, y = hh - 6 - n.vel * (hh - 16); if (i === 0) c.moveTo(x, y); else c.lineTo(x, y); });
    c.stroke();
    c.fillStyle = '#e8572a';
    for (const n of clip.notes) {
      const x = n.start * prPx, y = hh - 6 - n.vel * (hh - 16);
      c.save(); c.translate(x, y); c.rotate(Math.PI / 4); c.fillRect(-4, -4, 8, 8); c.restore();
    }
  };
  let velDrag: Note | null = null;
  velCv.addEventListener('pointerdown', (e) => {
    const rect = velCv.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    let best: Note | null = null, bd = 1e9;
    for (const n of clip.notes) { const d = Math.abs(n.start * prPx - x); if (d < bd) { bd = d; best = n; } }
    if (!best || bd > 14) return;
    velDrag = best;
    app.beginTx('Note velocity');
    const set = (evY: number) => { best!.vel = clamp(1 - (evY - 4) / 48, 0.05, 1); drawVel(); };
    set(y);
    const mv = (ev: PointerEvent) => { const r = velCv.getBoundingClientRect(); set(ev.clientY - r.top); };
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); app.commitTx({ restart: false }); app.renderTimeline(); velDrag = null; };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
  });
  main.append(scroll, velWrap);
  wrap.append(keys, main);
  box.appendChild(wrap);
  drawNotes(); drawVel();
  // sync keys scroll + highlight
  scroll.addEventListener('scroll', () => { keysInner.style.transform = `translateY(${-scroll.scrollLeft * 0}px)`; keysInner.style.top = (-scroll.scrollTop) + 'px'; });
  const midPitch = clip.notes.length ? Math.round(clip.notes.reduce((a, n) => a + n.pitch, 0) / clip.notes.length) : 60;
  requestAnimationFrame(() => { scroll.scrollTop = Math.max(0, (hi - midPitch - 4) * rowH); keysInner.style.top = (-scroll.scrollTop) + 'px'; });
  (window as unknown as { _pianoHighlight?: (b: number) => void })._pianoHighlight = (beat: number) => {
    const rel = beat - clip.start;
    if (rel < 0 || rel > widthBeats) { playLine.style.display = 'none'; return; }
    playLine.style.display = 'block';
    playLine.style.left = (rel * prPx) + 'px';
  };
}
function deleteSelectedNotes(app: App, clip: Clip) {
  if (!app.selectedNoteIds.size) return;
  const ids = new Set(app.selectedNoteIds);
  app.mutate('Delete note(s)', p => {
    const c = p.clips.find(x => x.id === clip.id)!;
    c.notes = c.notes.filter(n => !ids.has(n.id));
    for (const id of ids) p.tombstones.push({ kind: 'note', id, v: p.lamport + 1, by: 'local' });
  });
  app.selectedNoteIds.clear();
  app.renderPanel(); app.renderTimeline();
}
function notePointerDown(app: App, e: PointerEvent, clip: Clip, note: Note, el: HTMLElement, prPx: number, quant: number, redraw: () => void, redrawVel: () => void) {
  e.stopPropagation();
  if (e.button !== 0) return;
  if (e.shiftKey) { if (app.selectedNoteIds.has(note.id)) app.selectedNoteIds.delete(note.id); else app.selectedNoteIds.add(note.id); redraw(); return; }
  if (!app.selectedNoteIds.has(note.id)) app.selectedNoteIds = new Set([note.id]);
  const track = app.project.tracks.find(t => t.id === clip.trackId)!;
  app.handleLiveNote(track.id, note.pitch, true);
  const rect = el.getBoundingClientRect();
  const resize = e.clientX - rect.left > rect.width - 8;
  app.beginTx(resize ? 'Resize note' : 'Move note');
  const group = clip.notes.filter(n => app.selectedNoteIds.has(n.id));
  const orig = new Map(group.map(n => [n.id, { start: n.start, dur: n.dur, pitch: n.pitch }]));
  const startX = e.clientX, startY = e.clientY;
  const rowH = 14;
  const mv = (ev: PointerEvent) => {
    const dBeats = Math.round(((ev.clientX - startX) / prPx) / quant) * quant;
    if (resize) {
      note.dur = clamp((orig.get(note.id)?.dur ?? 1) + dBeats, quant, 64);
      el.style.width = Math.max(3, note.dur * prPx - 1) + 'px';
    } else {
      const dPitch = -Math.round((ev.clientY - startY) / rowH);
      for (const n of group) {
        const o = orig.get(n.id)!;
        n.start = Math.max(0, o.start + dBeats);
        n.pitch = clamp(o.pitch + dPitch, 0, 127);
        const dom = document.querySelector(`[data-note-id="${n.id}"]`) as HTMLElement | null;
        if (dom) { dom.style.left = (n.start * prPx) + 'px'; dom.style.top = ((84 - n.pitch) * rowH + 1) + 'px'; }
      }
      redrawVel();
    }
  };
  const up = (ev: PointerEvent) => {
    window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up);
    app.handleLiveNote(track.id, note.pitch, false);
    const changed = group.some(n => { const o = orig.get(n.id)!; return n.start !== o.start || n.dur !== o.dur || n.pitch !== o.pitch; }) || resize;
    if (!changed) { app.txBefore = null; redraw(); return; }
    // pitch may have changed; preview new pitch briefly
    void ev;
    app.commitTx({ restart: false });
    app.renderTimeline(); redraw(); redrawVel();
  };
  window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
}

// ---------------- drums ----------------
function renderDrums(app: App, box: HTMLElement) {
  const clip = editableClip(app, 'drums');
  box.appendChild(clipChooser(app, clip, 'drums', () => createClipOnSelected(app, 'drums')));
  if (!clip) { box.appendChild(h('p', 'hint', 'Create a drum clip above, then click cells to trigger sounds. Alt+click a hit cycles its velocity.')); return; }
  const track = app.project.tracks.find(t => t.id === clip.trackId)!;
  const domainBeats = clip.loop ? Math.max(clip.contentLength, ...clip.notes.map(n => n.start + n.dur), 4) : Math.max(clip.length, ...clip.notes.map(n => n.start + n.dur), 4);
  const steps = Math.min(256, Math.round(domainBeats * 4));
  const wrap = h('div', 'drums');
  const grid = h('div', 'dgrid');
  grid.style.gridTemplateColumns = `70px repeat(${steps}, 26px)`;
  grid.appendChild(h('div'));
  const bpb = beatsPerBar(app.project);
  for (let s = 0; s < steps; s++) {
    const beatLbl = s % 4 === 0 ? h('div', 'step beatstart', '') : h('div');
    beatLbl.style.background = 'transparent'; beatLbl.style.border = 'none'; beatLbl.style.height = '10px'; beatLbl.style.cursor = 'default';
    if (s % Math.round(bpb * 4) === 0) beatLbl.textContent = String(Math.floor(s / (bpb * 4)) + 1);
    beatLbl.style.fontSize = '10px'; beatLbl.style.color = 'var(--dim)'; beatLbl.style.textAlign = 'center';
    grid.appendChild(beatLbl);
  }
  const findNote = (pitch: number, step: number) => clip.notes.find(n => n.pitch === pitch && Math.abs(n.start - step * 0.25) < 0.13);
  let painting = false; let paintVal = true; let txOpen = false;
  const setStep = (pitch: number, step: number, on: boolean, vel = 0.9) => {
    const existing = findNote(pitch, step);
    if (on && !existing) clip.notes.push({ id: uid('note'), pitch, start: step * 0.25, dur: 0.22, vel, _v: 1, _by: 'local' });
    if (!on && existing) clip.notes = clip.notes.filter(n => n.id !== existing.id);
  };
  const refreshGrid = () => {
    grid.querySelectorAll('.step').forEach(el => {
      const pitch = Number((el as HTMLElement).dataset.pitch), step = Number((el as HTMLElement).dataset.step);
      const n = findNote(pitch, step);
      el.classList.toggle('on', !!n);
      (el as HTMLElement).style.opacity = n ? String(0.45 + n.vel * 0.55) : '1';
    });
  };
  for (const rowDef of DRUM_ROWS) {
    const lab = h('button', 'drowlab', rowDef.name) as HTMLButtonElement;
    lab.style.background = 'transparent'; lab.style.border = 'none'; lab.style.cursor = 'pointer';
    lab.title = 'Preview sound';
    lab.addEventListener('pointerdown', () => app.handleLiveNote(track.id, rowDef.pitch, true));
    lab.addEventListener('pointerup', () => app.handleLiveNote(track.id, rowDef.pitch, false));
    grid.appendChild(lab);
    for (let s = 0; s < steps; s++) {
      const cell = h('button', 'step' + (s % 4 === 0 ? ' beatstart' : ''));
      cell.dataset.pitch = String(rowDef.pitch); cell.dataset.step = String(s);
      cell.setAttribute('aria-label', `${rowDef.name} step ${s + 1}`);
      cell.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        const existing = findNote(rowDef.pitch, s);
        if (existing && e.altKey) {
          app.mutate('Drum velocity', p => { const n = p.clips.find(c => c.id === clip.id)!.notes.find(x => x.id === existing.id)!; n.vel = n.vel > 0.75 ? 0.45 : n.vel > 0.3 ? 1 : 0.8; });
          refreshGrid(); return;
        }
        painting = true; paintVal = !existing; txOpen = true;
        app.beginTx('Drum steps');
        setStep(rowDef.pitch, s, paintVal);
        app.handleLiveNote(track.id, rowDef.pitch, true);
        setTimeout(() => app.handleLiveNote(track.id, rowDef.pitch, false), 120);
        refreshGrid();
      });
      cell.addEventListener('pointerenter', (e) => {
        if (!painting || !(e.buttons & 1)) return;
        setStep(rowDef.pitch, s, paintVal);
        refreshGrid();
      });
      grid.appendChild(cell);
    }
  }
  window.addEventListener('pointerup', () => {
    if (painting) {
      painting = false;
      if (txOpen) { txOpen = false; app.commitTx({ restart: true }); refreshGrid(); app.renderTimeline(); }
    }
  }, { once: false });
  wrap.appendChild(h('p', 'hint', 'Click / drag to paint hits · Alt+click cycles velocity · press a row name to hear it. The pattern is the clip’s first content loop.'));
  wrap.appendChild(grid);
  box.appendChild(wrap);
  refreshGrid();
  (window as unknown as { _drumHighlight?: (b: number) => void })._drumHighlight = (beat: number) => {
    let rel = beat - clip.start;
    if (rel < 0) { grid.querySelectorAll('.step.now').forEach(x => x.classList.remove('now')); return; }
    if (clip.loop) rel = rel % Math.max(0.25, clip.contentLength);
    const step = Math.floor(rel * 4);
    grid.querySelectorAll('.step.now').forEach(x => { if (Number((x as HTMLElement).dataset.step) !== step) x.classList.remove('now'); });
    grid.querySelectorAll(`.step[data-step="${step}"]`).forEach(x => x.classList.add('now'));
  };
}

// ---------------- mixer ----------------
const FX_PARAM_LABELS: Record<string, string> = { low: 'Low dB', mid: 'Mid dB', high: 'High dB', threshold: 'Threshold', ratio: 'Ratio', attack: 'Attack', release: 'Release', wet: 'Wet', size: 'Size s', time: 'Time', feedback: 'Feedback', drive: 'Drive' };
function renderMixer(app: App, box: HTMLElement) {
  const wrap = h('div', 'mixer');
  const tracks = [...app.project.tracks].sort((a, b) => a.order - b.order);
  for (const track of tracks) {
    const strip = h('div', 'strip' + (track.id === app.selectedTrackId ? ' selected' : ''));
    strip.style.borderTop = `4px solid ${track.color}`;
    const nm = h('div', 'sname', track.name); strip.appendChild(nm);
    const midRow = h('div'); midRow.style.cssText = 'display:flex;gap:8px;justify-content:center;align-items:stretch';
    const fader = h('input', 'fader') as HTMLInputElement;
    fader.type = 'range'; fader.min = '0'; fader.max = '1.4'; fader.step = '0.01'; fader.value = String(track.volume);
    fader.setAttribute('aria-label', `${track.name} fader`);
    fader.addEventListener('pointerdown', () => app.beginTx('Fader'));
    fader.addEventListener('input', () => {
      track.volume = parseFloat(fader.value);
      const g = app.engine.graphs.get(track.id);
      if (g && app.engine.ctx) g.vol.gain.setTargetAtTime(track.mute || (app.project.tracks.some(t => t.solo) && !track.solo) ? 0 : track.volume, app.engine.ctx.currentTime, 0.015);
    });
    fader.addEventListener('change', () => app.commitTx({ restart: false, panel: false }));
    const mw = h('div', 'meterwrap');
    const mf = h('div', 'meterfill vfill'); mf.dataset.meter = track.id;
    mw.appendChild(mf);
    midRow.append(fader, mw);
    strip.appendChild(midRow);
    const volLab = h('div', 'hint', Math.round(track.volume * 100) + '%'); volLab.style.textAlign = 'center';
    strip.appendChild(volLab);
    const pan = h('input') as HTMLInputElement; pan.type = 'range'; pan.min = '-1'; pan.max = '1'; pan.step = '0.01'; pan.value = String(track.pan); pan.setAttribute('aria-label', `${track.name} pan`);
    pan.addEventListener('pointerdown', () => app.beginTx('Pan'));
    pan.addEventListener('input', () => {
      track.pan = parseFloat(pan.value);
      const g = app.engine.graphs.get(track.id);
      if (g && app.engine.ctx) g.pan.pan.setTargetAtTime(track.pan, app.engine.ctx.currentTime, 0.015);
    });
    pan.addEventListener('change', () => app.commitTx({ restart: false, panel: false }));
    strip.appendChild(pan);
    const ms = h('div', 'msrow');
    const mute = h('button', 'msb mute' + (track.mute ? ' on' : ''), 'M'); mute.onclick = () => app.mutate('Mute', p => { p.tracks.find(t => t.id === track.id)!.mute = !track.mute; });
    const solo = h('button', 'msb solo' + (track.solo ? ' on' : ''), 'S'); solo.onclick = () => app.mutate('Solo', p => { p.tracks.find(t => t.id === track.id)!.solo = !track.solo; });
    const arm = h('button', 'msb arm' + (app.armedTrackId === track.id ? ' on' : ''), '●'); arm.onclick = () => { app.armedTrackId = app.armedTrackId === track.id ? null : track.id; app.renderPanel(); app.renderHeads(); };
    ms.append(mute, solo, arm);
    strip.appendChild(ms);
    const inst = h('div', 'hint', track.kind === 'audio' ? 'Audio' : (presetById(track.instrument)?.name ?? track.instrument));
    inst.style.textAlign = 'center'; strip.appendChild(inst);
    strip.addEventListener('pointerdown', () => { if (app.selectedTrackId !== track.id) { app.selectedTrackId = track.id; app.renderHeads(); app.renderTimeline(); app.renderPanel(); } });
    wrap.appendChild(strip);
  }
  // master strip
  {
    const strip = h('div', 'strip');
    strip.appendChild(h('div', 'sname', 'Master'));
    const mw = h('div', 'meterwrap'); mw.style.height = '140px'; mw.style.alignSelf = 'center';
    const mf = h('div', 'meterfill vfill'); mf.dataset.meter = 'master'; mw.appendChild(mf);
    strip.appendChild(mw);
    strip.appendChild(h('div', 'hint', 'Output limiter is always on — export matches playback.'));
    wrap.appendChild(strip);
  }
  // detail
  const track = app.selectedTrack();
  const detail = h('div', 'detail');
  if (!track) detail.appendChild(h('p', 'hint', 'Add a track to mix it.'));
  else {
    const title = h('h3', undefined, `${track.name} — instrument & effects`); title.style.margin = '0 0 8px'; detail.appendChild(title);
    if (track.kind !== 'audio') {
      const row = h('div'); row.style.cssText = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px';
      row.appendChild(h('label', undefined, 'Preset'));
      const sel = h('select') as HTMLSelectElement; sel.setAttribute('aria-label', 'Instrument preset');
      for (const pr of (track.kind === 'drums' ? DRUM_KITS : SYNTH_PRESETS)) sel.appendChild(new Option(pr.name, pr.id));
      sel.value = track.instrument;
      sel.onchange = () => app.mutate('Instrument preset', p => { const t = p.tracks.find(x => x.id === track.id)!; t.instrument = sel.value; t.params = { ...(presetById(sel.value)?.params ?? {}) }; }, { resetGraphs: true });
      row.appendChild(sel);
      const prev = h('button', undefined, '▶ Preview C4');
      prev.onclick = () => { app.unlockAudio(); if (track.kind === 'drums') app.handleLiveNote(track.id, 36, true), setTimeout(() => app.handleLiveNote(track.id, 36, false), 150); else app.engine.previewNote(track, 60); };
      row.appendChild(prev);
      detail.appendChild(row);
      // instrument params
      const prow = h('div'); prow.style.cssText = 'display:flex;gap:14px;flex-wrap:wrap;margin-bottom:12px';
      for (const [kkey, raw] of Object.entries(track.params)) {
        const range = PARAM_RANGES[kkey] ?? [0, 1, 0.01];
        const wrapP = h('span', 'param');
        wrapP.appendChild(h('label', undefined, PARAM_LABELS[kkey] ?? kkey));
        const inp = h('input') as HTMLInputElement; inp.type = 'range'; inp.min = String(range[0]); inp.max = String(range[1]); inp.step = String(range[2]); inp.value = String(raw);
        inp.setAttribute('aria-label', PARAM_LABELS[kkey] ?? kkey);
        inp.addEventListener('pointerdown', () => app.beginTx('Instrument parameter'));
        inp.addEventListener('input', () => { track.params[kkey] = parseFloat(inp.value); });
        inp.addEventListener('change', () => app.commitTx({ resetGraphs: true }));
        wrapP.appendChild(inp);
        prow.appendChild(wrapP);
      }
      detail.appendChild(prow);
    }
    detail.appendChild(h('h4', undefined, 'Effects chain (top = first)'));
    const fxList = h('div');
    track.fx.forEach((fx, idx) => {
      const row = h('div', 'fxrow' + (fx.enabled ? '' : ' off'));
      const en = h('input') as HTMLInputElement; en.type = 'checkbox'; en.checked = fx.enabled; en.setAttribute('aria-label', `${FX_DEFS[fx.type].name} enabled`);
      en.onchange = () => app.mutate(`${FX_DEFS[fx.type].name} on/off`, p => { p.tracks.find(t => t.id === track.id)!.fx.find(f => f.id === fx.id)!.enabled = en.checked; }, { resetGraphs: true });
      row.appendChild(en);
      row.appendChild(h('strong', undefined, FX_DEFS[fx.type].name));
      for (const def of FX_DEFS[fx.type].params) {
        const wrapP = h('span', 'param');
        wrapP.appendChild(h('label', undefined, FX_PARAM_LABELS[def.k] ?? def.k));
        const inp = h('input') as HTMLInputElement; inp.type = 'range'; inp.min = String(def.min); inp.max = String(def.max); inp.step = String(def.step); inp.value = String(fx.params[def.k] ?? def.def);
        inp.setAttribute('aria-label', `${FX_DEFS[fx.type].name} ${def.k}`);
        inp.addEventListener('pointerdown', () => app.beginTx(`${FX_DEFS[fx.type].name} ${def.k}`));
        inp.addEventListener('input', () => { fx.params[def.k] = parseFloat(inp.value); });
        inp.addEventListener('change', () => app.commitTx({ resetGraphs: true }));
        wrapP.appendChild(inp);
        const val = h('span', 'hint', String(Math.round((fx.params[def.k] ?? def.def) * 100) / 100)); val.style.minWidth = '36px';
        inp.addEventListener('input', () => { val.textContent = String(Math.round(parseFloat(inp.value) * 100) / 100); });
        wrapP.appendChild(val);
        row.appendChild(wrapP);
      }
      const up = h('button', undefined, '↑'); up.title = 'Move effect up'; up.disabled = idx === 0;
      up.onclick = () => app.mutate('Reorder FX', p => { const fxs = p.tracks.find(t => t.id === track.id)!.fx; [fxs[idx - 1], fxs[idx]] = [fxs[idx], fxs[idx - 1]]; fxs.forEach((f, i) => { f.ord = i * 1000; }); }, { resetGraphs: true });
      const down = h('button', undefined, '↓'); down.title = 'Move effect down'; down.disabled = idx === track.fx.length - 1;
      down.onclick = () => app.mutate('Reorder FX', p => { const fxs = p.tracks.find(t => t.id === track.id)!.fx; [fxs[idx + 1], fxs[idx]] = [fxs[idx], fxs[idx + 1]]; fxs.forEach((f, i) => { f.ord = i * 1000; }); }, { resetGraphs: true });
      const rm = h('button', 'danger', '✕'); rm.title = 'Remove effect';
      rm.onclick = () => app.mutate('Remove FX', p => { const t = p.tracks.find(x => x.id === track.id)!; t.fx = t.fx.filter(f => f.id !== fx.id); }, { resetGraphs: true });
      row.append(up, down, rm);
      fxList.appendChild(row);
    });
    detail.appendChild(fxList);
    const addRow = h('div'); addRow.style.cssText = 'display:flex;gap:8px;margin:8px 0 14px';
    const addSel = h('select') as HTMLSelectElement; addSel.setAttribute('aria-label', 'Effect to add');
    (Object.keys(FX_DEFS) as FxType[]).forEach(t => addSel.appendChild(new Option(FX_DEFS[t].name, t)));
    const addBtn = h('button', undefined, '＋ Add effect');
    addBtn.onclick = () => app.mutate('Add FX', p => { p.tracks.find(t => t.id === track.id)!.fx.push(makeFx(addSel.value as FxType)); }, { resetGraphs: true });
    addRow.append(addSel, addBtn);
    detail.appendChild(addRow);
    // automation
    detail.appendChild(h('h4', undefined, 'Automation — click to add a point, drag to move, double-click to delete'));
    renderAutomation(app, detail, track);
  }
  wrap.appendChild(detail);
  box.appendChild(wrap);
  app.collectMeters();
}
function renderAutomation(app: App, detail: HTMLElement, track: Track) {
  const lanes: [string, string, number, number][] = [['volume', 'Volume', 0, 1.4], ['pan', 'Pan', -1, 1], ['reverb', 'Reverb wet', 0, 1]];
  let lane: 'volume' | 'pan' | 'reverb' = 'volume';
  const row = h('div'); row.style.cssText = 'display:flex;gap:8px;align-items:center;margin-bottom:6px;flex-wrap:wrap';
  const sel = h('select') as HTMLSelectElement; sel.setAttribute('aria-label', 'Automation lane');
  for (const [v, label] of lanes) sel.appendChild(new Option(label, v));
  sel.value = lane;
  row.appendChild(h('label', undefined, 'Lane')); row.appendChild(sel);
  row.appendChild(h('span', 'hint', 'Applies during playback & export. “Reverb wet” needs a reverb in the chain.'));
  detail.appendChild(row);
  const totalBeats = Math.max(32, app.totalBeats());
  const pxB = 20;
  const wrapA = h('div', 'autowrap');
  wrapA.style.overflowX = 'auto';
  const inner = h('div'); inner.style.cssText = `position:relative;width:${totalBeats * pxB}px;height:118px`;
  const cv = h('canvas') as HTMLCanvasElement; cv.width = Math.min(4000, totalBeats * pxB); cv.height = 118; cv.style.cssText = 'position:absolute;inset:0;height:118px';
  inner.appendChild(cv);
  const [, , vMin, vMax] = lanes[0];
  const yFor = (v: number) => 112 - ((clamp(v, vMin, vMax) - vMin) / (vMax - vMin)) * 104;
  const valForY = (y: number) => vMax - ((112 - y) / 104) * (vMax - vMin);
  let pts: { id: string; time: number; value: number }[] = [];
  const loadPts = () => { pts = app.project.automation.filter(a => a.trackId === track.id && a.lane === lane).sort((a, b) => a.time - b.time); };
  const draw = () => {
    loadPts();
    const c = cv.getContext('2d')!;
    c.clearRect(0, 0, cv.width, 118);
    c.strokeStyle = 'rgba(255,255,255,.12)';
    for (let b = 0; b < totalBeats; b++) { c.beginPath(); c.moveTo(b * pxB, 0); c.lineTo(b * pxB, 118); c.stroke(); }
    c.strokeStyle = '#e8b93b'; c.lineWidth = 2; c.beginPath();
    pts.forEach((pt, i) => { const x = pt.time * pxB, y = yFor(pt.value); if (i === 0) c.moveTo(x, y); else c.lineTo(x, y); });
    c.stroke();
    inner.querySelectorAll('.autopt').forEach(x => x.remove());
    for (const pt of pts) {
      const el = h('div', 'autopt'); el.dataset.autoId = pt.id;
      el.style.left = (pt.time * pxB) + 'px'; el.style.bottom = (118 - yFor(pt.value) - 6) + 'px';
      el.title = `${lane} ${pt.value.toFixed(2)} @ beat ${pt.time.toFixed(2)}`;
      el.addEventListener('pointerdown', (e) => {
        e.stopPropagation(); e.preventDefault();
        app.beginTx('Automation point');
        const ptObj = app.project.automation.find(a => a.id === pt.id)!;
        const mv = (ev: PointerEvent) => {
          const r = inner.getBoundingClientRect();
          ptObj.time = clamp(app.snapBeat((ev.clientX - r.left) / pxB), 0, totalBeats);
          const [, , mn, mx] = lanes.find(l => l[0] === lane)!;
          ptObj.value = clamp(mx - ((ev.clientY - r.top - 6) / 104) * (mx - mn), mn, mx);
          el.style.left = (ptObj.time * pxB) + 'px';
          const yv = 112 - ((ptObj.value - mn) / (mx - mn)) * 104;
          el.style.bottom = (118 - yv - 6) + 'px';
          draw();
        };
        const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); app.commitTx({ restart: true }); app.renderTimeline(); };
        window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
      });
      el.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        app.mutate('Delete automation point', p => { p.automation = p.automation.filter(a => a.id !== pt.id); p.tombstones.push({ kind: 'automation', id: pt.id, v: p.lamport + 1, by: 'local' }); });
        draw();
      });
      inner.appendChild(el);
    }
  };
  sel.onchange = () => { lane = sel.value as typeof lane; draw(); };
  inner.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).closest('.autopt')) return;
    const r = inner.getBoundingClientRect();
    const time = app.snapBeat((e.clientX - r.left) / pxB);
    const val = clamp(valForY(e.clientY - r.top), vMin, vMax);
    const [, , mn, mx] = lanes.find(l => l[0] === lane)!;
    const v = clamp(mx - ((e.clientY - r.top - 6) / 104) * (mx - mn), mn, mx);
    void val;
    app.mutate('Add automation point', p => { p.automation.push({ id: uid('auto'), trackId: track.id, lane, time: clamp(time, 0, totalBeats), value: v, _v: 1, _by: 'local' }); });
    draw(); app.renderTimeline();
  });
  wrapA.appendChild(inner);
  detail.appendChild(wrapA);
  draw();
}

// ---------------- library ----------------
interface LoopDef { id: string; name: string; desc: string; tags: string[]; kind: 'drums' | 'instrument'; preset: string; notes: { pitch: number; start: number; dur: number; vel: number }[]; loopBeats: number }
const LOOPS: LoopDef[] = [
  { id: 'backbeat', name: 'Backbeat Groove', desc: 'Kick, snare, hats & shaker — a ready drum loop.', tags: ['drums', 'groove'], kind: 'drums', preset: 'kit-classic', loopBeats: 4, notes: [
    { pitch: 36, start: 0, dur: .22, vel: .95 }, { pitch: 42, start: 0, dur: .18, vel: .55 },
    { pitch: 42, start: .5, dur: .18, vel: .7 }, { pitch: 38, start: 1, dur: .2, vel: .9 },
    { pitch: 42, start: 1.5, dur: .18, vel: .6 }, { pitch: 36, start: 2, dur: .22, vel: .9 },
    { pitch: 42, start: 2.5, dur: .18, vel: .7 }, { pitch: 54, start: 2.75, dur: .15, vel: .5 },
    { pitch: 38, start: 3, dur: .2, vel: .9 }, { pitch: 42, start: 3.5, dur: .18, vel: .75 },
    { pitch: 36, start: 3.5, dur: .22, vel: .8 }, { pitch: 46, start: 3.75, dur: .4, vel: .5 },
  ] },
  { id: 'basspulse', name: 'Bass Pulse', desc: 'Sub-bass ostinato that locks to the kick.', tags: ['bass', 'electronic'], kind: 'instrument', preset: 'sub-bass', loopBeats: 4, notes: [
    { pitch: 36, start: 0, dur: .45, vel: .9 }, { pitch: 36, start: .75, dur: .45, vel: .7 },
    { pitch: 36, start: 1.5, dur: .45, vel: .85 }, { pitch: 39, start: 2.5, dur: .45, vel: .7 },
    { pitch: 41, start: 3, dur: .8, vel: .8 },
  ] },
  { id: 'warmchords', name: 'Warm Chords', desc: 'Slow minor pad chords — plays well under anything.', tags: ['pad', 'chords'], kind: 'instrument', preset: 'warm-pad', loopBeats: 8, notes: [
    { pitch: 48, start: 0, dur: 3.8, vel: .5 }, { pitch: 51, start: 0, dur: 3.8, vel: .5 }, { pitch: 55, start: 0, dur: 3.8, vel: .5 },
    { pitch: 46, start: 4, dur: 3.8, vel: .5 }, { pitch: 50, start: 4, dur: 3.8, vel: .5 }, { pitch: 53, start: 4, dur: 3.8, vel: .5 },
  ] },
  { id: 'sparkle', name: 'Sparkle Arp', desc: 'Bright plucked arpeggio in C minor.', tags: ['arp', 'lead'], kind: 'instrument', preset: 'bright-pluck', loopBeats: 4, notes: [
    ...[60, 63, 67, 72, 67, 63, 60, 63].map((p, i) => ({ pitch: p, start: i * 0.5, dur: .4, vel: .65 + (i % 2) * .15 })),
  ] },
  { id: 'stab', name: 'House Stabs', desc: 'Short saw chord stabs on off-beats.', tags: ['stab', 'house'], kind: 'instrument', preset: 'saw-stab', loopBeats: 4, notes: [
    { pitch: 60, start: .5, dur: .3, vel: .8 }, { pitch: 63, start: .5, dur: .3, vel: .8 }, { pitch: 67, start: .5, dur: .3, vel: .8 },
    { pitch: 60, start: 1.5, dur: .3, vel: .7 }, { pitch: 63, start: 1.5, dur: .3, vel: .7 }, { pitch: 67, start: 1.5, dur: .3, vel: .7 },
    { pitch: 58, start: 2.5, dur: .3, vel: .75 }, { pitch: 62, start: 2.5, dur: .3, vel: .75 }, { pitch: 65, start: 2.5, dur: .3, vel: .75 },
    { pitch: 60, start: 3.5, dur: .3, vel: .8 }, { pitch: 63, start: 3.5, dur: .3, vel: .8 }, { pitch: 67, start: 3.5, dur: .3, vel: .8 },
  ] },
  { id: 'keysline', name: 'Soft Keys Line', desc: 'Gentle sine melody with space to breathe.', tags: ['keys', 'melody'], kind: 'instrument', preset: 'soft-keys', loopBeats: 8, notes: [
    { pitch: 60, start: 0, dur: 1.8, vel: .7 }, { pitch: 63, start: 2, dur: .9, vel: .75 }, { pitch: 65, start: 3, dur: 1.8, vel: .7 },
    { pitch: 63, start: 5, dur: .9, vel: .65 }, { pitch: 60, start: 6, dur: 1.8, vel: .7 }, { pitch: 58, start: 7, dur: .8, vel: .6 },
  ] },
];
function renderLibrary(app: App, box: HTMLElement) {
  const intro = h('p', 'hint', 'Original procedural loops, generated in your browser (no samples to license). Preview runs in time with the project tempo — if the transport is playing, it starts on the next beat. Add drops the loop on a matching track, repeating for 4 bars.');
  intro.style.padding = '10px 12px 0'; box.appendChild(intro);
  const cards = h('div', 'cards');
  for (const loop of LOOPS) {
    const card = h('div', 'card');
    card.appendChild(h('h3', undefined, loop.name));
    const tags = h('div');
    for (const t of loop.tags) tags.appendChild(h('span', 'tag', t));
    tags.appendChild(h('span', 'tag', `${loop.loopBeats} beats`));
    card.appendChild(tags);
    card.appendChild(h('p', undefined, loop.desc));
    const row = h('div'); row.style.cssText = 'display:flex;gap:8px';
    const previewId = (app as unknown as { _previewId?: string })._previewId;
    const prevBtn = h('button', previewId === loop.id && app.engine.isPreviewing() ? 'active' : undefined, previewId === loop.id && app.engine.isPreviewing() ? '■ Stop' : '▶ Preview');
    prevBtn.onclick = () => {
      app.unlockAudio();
      if (app.engine.isPreviewing() && previewId === loop.id) { app.engine.stopPreview(); (app as unknown as { _previewId?: string })._previewId = undefined; }
      else {
        const tmp = makeTrack(loop.kind, loop.name, loop.preset);
        app.engine.previewPattern(app.project, tmp, loop.notes, loop.loopBeats);
        (app as unknown as { _previewId?: string })._previewId = loop.id;
      }
      app.renderPanel();
    };
    const addBtn = h('button', 'primary', '＋ Add to song');
    addBtn.onclick = () => {
      let track = app.project.tracks.find(t => t.kind === loop.kind && t.instrument === loop.preset);
      if (!track) track = app.addTrack(loop.kind, loop.preset);
      track = track!;
      const startBeat = app.snapBeat(app.getPlayhead());
      const clip = makeClip(track, startBeat, loop.loopBeats * 4);
      clip.name = loop.name;
      clip.contentLength = loop.loopBeats;
      clip.loop = true;
      clip.notes = loop.notes.map(n => ({ id: uid('note'), ...n, _v: 1, _by: 'local' as string }));
      app.mutate('Add loop', p => { p.clips.push(clip); });
      app.selectedTrackId = track.id; app.selectedClipIds = new Set([clip.id]);
      app.renderAll();
      app.toast(`Added “${loop.name}” to ${track.name} at bar ${Math.floor(startBeat / beatsPerBar(app.project)) + 1}.`);
    };
    row.append(prevBtn, addBtn);
    card.appendChild(row);
    cards.appendChild(card);
  }
  box.appendChild(cards);
}

// ---------------- record ----------------
function renderRecord(app: App, box: HTMLElement) {
  const g = h('div', 'grid2');
  // input box
  const b1 = h('div', 'box'); b1.appendChild(h('h3', undefined, 'Audio input'));
  const micBtn = h('button', 'primary', app.micStream ? '🎤 Microphone live' : '🎤 Enable microphone');
  micBtn.onclick = async () => {
    try { await app.ensureMic(); app.toast('Microphone enabled. Use the meter to check levels. Monitoring stays OFF by default to avoid feedback.'); }
    catch { app.toast('Microphone permission was denied. Allow access in the browser address bar, then click again. (Chrome needs HTTPS or localhost for mic access.)', true); }
    app.renderPanel();
  };
  b1.appendChild(micBtn);
  if (app.inputDevices.length) {
    const lab = h('label', undefined, 'Input device');
    const sel = h('select') as HTMLSelectElement; sel.setAttribute('aria-label', 'Input device');
    sel.appendChild(new Option('Default input', ''));
    for (const d of app.inputDevices) sel.appendChild(new Option(d.label, d.deviceId));
    sel.value = app.selectedDeviceId;
    sel.onchange = async () => {
      app.selectedDeviceId = sel.value;
      // restart stream with new device
      app.micStream?.getTracks().forEach(t => t.stop());
      app.micStream = null; app.micSource = null; app.micAnalyser = null; app.micGain = null;
      try { await app.ensureMic(); } catch { app.toast('Could not open that input device.', true); }
      app.renderPanel();
    };
    lab.appendChild(sel); b1.appendChild(lab);
  }
  const meterW = h('div', 'meterwrap'); meterW.style.margin = '10px 0';
  const mf = h('div', 'meterfill'); mf.id = 'micMeterFill'; meterW.appendChild(mf);
  b1.appendChild(h('label', undefined, 'Input level')); b1.appendChild(meterW);
  const monLab = h('label');
  const mon = h('input') as HTMLInputElement; mon.type = 'checkbox'; mon.checked = app.monitorOn;
  mon.onchange = () => { app.setMonitor(mon.checked); if (mon.checked) app.toast('Monitoring ON — headphones recommended to avoid feedback.', true); app.renderPanel(); };
  monLab.append(mon, document.createTextNode(' Monitor input through the armed track (off by default)'));
  b1.appendChild(monLab);
  g.appendChild(b1);
  // recording box
  const b2 = h('div', 'box'); b2.appendChild(h('h3', undefined, 'Recording'));
  const armSel = h('select') as HTMLSelectElement; armSel.setAttribute('aria-label', 'Armed track');
  armSel.appendChild(new Option('(selected track)', ''));
  for (const t of [...app.project.tracks].sort((a, b) => a.order - b.order)) armSel.appendChild(new Option(`${t.name} (${t.kind})`, t.id));
  armSel.value = app.armedTrackId ?? '';
  armSel.onchange = () => { app.armedTrackId = armSel.value || null; app.renderHeads(); app.renderPanel(); };
  b2.appendChild(h('label', undefined, 'Arm track ')); b2.appendChild(armSel);
  const ciLab = h('label', undefined, ' Count-in ');
  const ciSel = h('select') as HTMLSelectElement; ciSel.setAttribute('aria-label', 'Count-in bars');
  [0, 1, 2, 4].forEach(n => ciSel.appendChild(new Option(n === 0 ? 'Off' : `${n} bar${n > 1 ? 's' : ''}`, String(n))));
  ciSel.value = String(app.countInBars);
  ciSel.onchange = () => { app.countInBars = parseInt(ciSel.value); };
  ciLab.appendChild(ciSel); b2.appendChild(ciLab);
  const metroLab = h('label');
  const metro = h('input') as HTMLInputElement; metro.type = 'checkbox'; metro.checked = app.metronome;
  metro.onchange = () => { app.metronome = metro.checked; app.engine.metronomeOn = metro.checked; app.syncTransportButtons(app.engine.playing); };
  metroLab.append(metro, document.createTextNode(' Metronome during playback & count-in'));
  b2.appendChild(metroLab);
  const kbLab = h('label');
  const kb = h('input') as HTMLInputElement; kb.type = 'checkbox'; kb.checked = app.keyboardPlay;
  kb.onchange = () => { app.keyboardPlay = kb.checked; };
  kbLab.append(kb, document.createTextNode(' Play instruments from computer keyboard (A W S E D F…)'));
  b2.appendChild(kbLab);
  const recBtn = h('button', app.recording ? 'danger' : 'primary', app.recording ? '■ Stop recording' : '● Record (with count-in)');
  recBtn.onclick = async () => { await app.toggleRecord(); app.renderPanel(); };
  b2.appendChild(h('div')).appendChild(recBtn);
  b2.appendChild(h('p', 'note-sm', 'Audio tracks record from the microphone; instrument/drum tracks record notes from keyboard, piano-roll keys or MIDI. Recording uses the loop region if one is set.'));
  g.appendChild(b2);
  // latency box
  const b3 = h('div', 'box'); b3.appendChild(h('h3', undefined, 'Latency calibration'));
  const latLab = h('label', undefined, 'Record offset (ms) ');
  const latIn = h('input') as HTMLInputElement; latIn.type = 'number'; latIn.min = '-100'; latIn.max = '500'; latIn.value = String(app.latencyMs);
  latIn.onchange = () => { app.latencyMs = clamp(parseFloat(latIn.value) || 0, -100, 500); };
  latLab.appendChild(latIn); b3.appendChild(latLab);
  const sugBtn = h('button', undefined, 'Suggest from this browser');
  sugBtn.onclick = () => { app.unlockAudio(); app.latencyMs = app.engine.suggestedLatencyMs(); app.toast(`Suggested offset: ${app.latencyMs} ms (output + base latency). Fine-tune with the loopback test below.`); app.renderPanel(); };
  b3.appendChild(sugBtn);
  b3.appendChild(h('p', 'note-sm', 'Recordings are shifted earlier by this offset so they land on the grid. To measure: route the metronome output back into your input (loopback cable / virtual device, monitoring off), record the clicks at your tempo, and nudge the offset until the recorded clicks sit exactly on the beat lines.'));
  g.appendChild(b3);
  // midi box
  const b4 = h('div', 'box'); b4.appendChild(h('h3', undefined, 'MIDI'));
  b4.appendChild(h('p', 'note-sm', app.midiStatus));
  const midiBtn = h('button', undefined, app.midiEnabled ? 'Re-scan MIDI devices' : 'Enable MIDI');
  midiBtn.onclick = async () => { await app.enableMidi(); app.renderPanel(); };
  b4.appendChild(midiBtn);
  b4.appendChild(h('p', 'note-sm', 'Web MIDI works in Chrome/Edge (desktop). In Safari/Firefox it is unavailable — on-screen piano keys and the computer keyboard still play and record notes.'));
  g.appendChild(b4);
  box.appendChild(g);
}

// ---------------- share ----------------
const randStr = (n: number) => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
  const a = new Uint8Array(n); crypto.getRandomValues(a);
  return [...a].map(b => chars[b % chars.length]).join('');
};
function renderShare(app: App, box: HTMLElement) {
  const g = h('div', 'grid2');
  const url = app.signalingUrl();
  const b1 = h('div', 'box'); b1.appendChild(h('h3', undefined, 'Real-time collaboration'));
  const status = app.collab.connectedPeers.length ? `Connected to ${app.collab.connectedPeers.length} peer(s).` : app.collab.joined ? 'Signaling connected — waiting for peers…' : url ? 'Not in a session.' : 'Not configured.';
  b1.appendChild(h('p', 'note-sm', status));
  const nameLab = h('label', undefined, 'Your display name');
  const nameIn = h('input') as HTMLInputElement; nameIn.value = localStorage.getItem('nbl:name') || 'Guest'; nameIn.maxLength = 40;
  nameIn.onchange = () => { localStorage.setItem('nbl:name', nameIn.value.slice(0, 40) || 'Guest'); app.collab.myName = nameIn.value.slice(0, 40) || 'Guest'; app.collab.publishPresence(true); app.renderPanel(); };
  nameLab.appendChild(nameIn); b1.appendChild(nameLab);
  const sigLab = h('label', undefined, 'Signaling server URL');
  const sigIn = h('input') as HTMLInputElement; sigIn.value = url; sigIn.placeholder = 'wss://your-signaling-server.example.com'; sigIn.style.width = '100%';
  sigIn.setAttribute('aria-label', 'Signaling server URL');
  sigLab.appendChild(sigIn); b1.appendChild(sigLab);
  if (!url) {
    b1.appendChild(h('p', 'note-sm', 'Collaboration is unavailable until a signaling server URL is configured: enter the URL of a deployed signaling_server.py (the provided Python/Modal server), or rebuild the app with VITE_SIGNALING_URL set. The app itself is fully usable offline without it. Only the room ID is ever sent to that server — project audio and edits travel peer-to-peer over WebRTC, and the room secret in the invite link never leaves your browser except to your peers.'));
  }
  const saveBtn = h('button', undefined, 'Save signaling URL');
  saveBtn.onclick = () => {
    localStorage.setItem('nbl:signaling-url', sigIn.value.trim());
    app.toast(sigIn.value.trim() ? 'Signaling URL saved.' : 'Cleared signaling URL.');
    app.renderPanel();
  };
  b1.appendChild(saveBtn);
  const invite = parseInviteHash();
  const rowBtns = h('div'); rowBtns.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin-top:10px';
  const startBtn = h('button', 'primary', '▶ Start session (new invite link)');
  startBtn.disabled = !url && !sigIn.value.trim();
  startBtn.onclick = () => {
    const u = sigIn.value.trim() || url;
    if (!u) return;
    localStorage.setItem('nbl:signaling-url', u);
    app.collab.leave();
    const room = randStr(28), secret = randStr(48);
    const newUrl = inviteLink(room, secret);
    history.replaceState(null, '', newUrl);
    app.collab.start(u, room, secret, localStorage.getItem('nbl:name') || 'Guest', true);
    app.toast('Session started. Copy the invite link below and send it to your bandmates (up to 8 people).');
    app.renderPanel();
  };
  rowBtns.appendChild(startBtn);
  if (invite && !app.collab.joined) {
    const joinBtn = h('button', 'primary', 'Join session from this link');
    joinBtn.onclick = () => {
      const u = sigIn.value.trim() || url;
      if (!u) { app.toast('Enter a signaling server URL first.', true); return; }
      localStorage.setItem('nbl:signaling-url', u);
      app.collab.start(u, invite.room, invite.secret, localStorage.getItem('nbl:name') || 'Guest');
      setTimeout(() => app.collab.requestSyncFromAny(), 2000);
      app.renderPanel();
    };
    rowBtns.appendChild(joinBtn);
  }
  if (app.collab.room) {
    const copyBtn = h('button', undefined, '⧉ Copy invite link');
    copyBtn.onclick = async () => {
      const link = inviteLink(app.collab.room, app.collab.secret);
      try { await navigator.clipboard.writeText(link); app.toast('Invite link copied. Anyone opening it joins this session.'); }
      catch { app.toast('Copy this link: ' + link, true); }
    };
    rowBtns.appendChild(copyBtn);
    const leaveBtn = h('button', 'danger', 'Leave session');
    leaveBtn.onclick = () => { app.collab.leave(); history.replaceState(null, '', location.pathname + location.search); app.renderPanel(); };
    rowBtns.appendChild(leaveBtn);
  }
  b1.appendChild(rowBtns);
  b1.appendChild(h('p', 'note-sm', 'How it works: peers connect directly (WebRTC data channels, up to 8 people). Each pair proves knowledge of the invite secret with HMAC bound to their connection certificates before any project data flows. Edits merge conflict-free (per-entity versioning with tombstones); shared audio transfers by content hash. Undo only ever reverses your own edits. Playback is independent per person — turn on Follow (right) to mirror the leader’s playhead. Everyone keeps a full local copy.'));
  g.appendChild(b1);
  const b2 = h('div', 'box'); b2.appendChild(h('h3', undefined, 'People in this session'));
  const peers = app.remotePeers;
  if (!peers.length) b2.appendChild(h('p', 'note-sm', 'No peers yet.'));
  for (const peer of peers) {
    const row = h('div', 'peerrow');
    const av = h('div', 'avatar', (peer.name[0] ?? '?').toUpperCase()); av.style.background = peer.color;
    row.appendChild(av);
    const track = peer.trackId ? app.project.tracks.find(t => t.id === peer.trackId) : null;
    const txt = h('span', undefined, `${peer.name}${peer.playing ? ' ▶ playing' : ''}${track ? ' · editing ' + track.name : ''}`);
    row.appendChild(txt);
    b2.appendChild(row);
  }
  const followLab = h('label');
  const fol = h('input') as HTMLInputElement; fol.type = 'checkbox'; fol.checked = app.followMode;
  fol.onchange = () => { app.followMode = fol.checked; };
  followLab.append(fol, document.createTextNode(' Follow the leader’s playback position (when someone presses play/stop)'));
  b2.appendChild(followLab);
  b2.appendChild(h('p', 'note-sm', 'Presence cursors (colored lines) show where collaborators are in the timeline. If a direct connection can’t be made on a strict network, you’ll see a plain message — your local work is never affected, and any connected peer can bring a newcomer up to date.'));
  g.appendChild(b2);
  box.appendChild(g);
}
export { Collab };
