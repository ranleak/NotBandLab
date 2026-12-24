// WAV encode, ZIP (store) writer, MIDI read/write, hashing, base64 helpers.
export function audioBufferToWav(buf: AudioBuffer): Blob {
  const numCh = Math.min(2, buf.numberOfChannels);
  const sr = buf.sampleRate, len = buf.length;
  const bytesPerSample = 2;
  const blockAlign = numCh * bytesPerSample;
  const dataSize = len * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const v = new DataView(buffer);
  const wstr = (off: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  wstr(0, 'RIFF'); v.setUint32(4, 36 + dataSize, true); wstr(8, 'WAVE');
  wstr(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, numCh, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * blockAlign, true); v.setUint16(32, blockAlign, true); v.setUint16(34, 16, true);
  wstr(36, 'data'); v.setUint32(40, dataSize, true);
  const chans: Float32Array[] = [];
  for (let c = 0; c < numCh; c++) chans.push(buf.getChannelData(c));
  let off = 44;
  for (let i = 0; i < len; i++) for (let c = 0; c < numCh; c++) {
    const s = Math.max(-1, Math.min(1, chans[c][i]));
    v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true); off += 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
/** Minimal ZIP writer (stored, no compression) — enough for stems/project bundles. */
export function zipStore(files: { name: string; data: Uint8Array }[]): Blob {
  const parts: Uint8Array[] = []; const central: Uint8Array[] = [];
  let offset = 0;
  const enc = new TextEncoder();
  for (const f of files) {
    const nameB = enc.encode(f.name);
    const crc = crc32(f.data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x800, true);
    local.setUint16(8, 0, true); local.setUint32(14, crc, true);
    local.setUint32(18, f.data.length, true); local.setUint32(22, f.data.length, true);
    local.setUint16(26, nameB.length, true);
    parts.push(new Uint8Array(local.buffer), nameB, f.data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x800, true); cen.setUint32(16, crc, true);
    cen.setUint32(20, f.data.length, true);
    cen.setUint32(24, f.data.length, true); cen.setUint16(28, nameB.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameB);
    offset += 30 + nameB.length + f.data.length;
  }
  const cenStart = offset;
  let cenSize = 0; for (const c of central) cenSize += c.length;
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cenSize, true); end.setUint32(16, cenStart, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)] as BlobPart[], { type: 'application/zip' });
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
export function sha256BytesPure(data: ArrayBuffer | Uint8Array): Uint8Array {
  return sha256Digest(data);
}
export function hmacSha256HexPure(key: string, msg: string): string {
  const enc = new TextEncoder();
  let keyBytes = enc.encode(key);
  if (keyBytes.length > 64) keyBytes = sha256Digest(keyBytes) as Uint8Array<ArrayBuffer>;
  const block = new Uint8Array(64); block.set(keyBytes);
  const inner = new Uint8Array(64 + enc.encode(msg).length);
  const outerPad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) { inner[i] = block[i] ^ 0x36; outerPad[i] = block[i] ^ 0x5c; }
  inner.set(enc.encode(msg), 64);
  const innerHash = sha256Digest(inner);
  const outer = new Uint8Array(64 + 32); outer.set(outerPad); outer.set(innerHash, 64);
  return [...sha256Digest(outer)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function sha256Digest(data: ArrayBuffer | Uint8Array): Uint8Array {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const bitLen = bytes.length * 8;
  const withPad = new Uint8Array((((bytes.length + 9 + 63) >> 6) << 6));
  withPad.set(bytes); withPad[bytes.length] = 0x80;
  const dv = new DataView(withPad.buffer);
  dv.setUint32(withPad.length - 4, bitLen >>> 0); dv.setUint32(withPad.length - 8, Math.floor(bitLen / 4294967296));
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a, h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < withPad.length; off += 64) {
    for (let t = 0; t < 16; t++) w[t] = dv.getUint32(off + t * 4);
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, hh = h7;
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[t] + w[t]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;
      hh = g; g = f; f = e; e = (d + temp1) | 0; d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + hh) | 0;
  }
  const out = new Uint8Array(32);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((x, i) => {
    out[i * 4] = (x >>> 24) & 0xff; out[i * 4 + 1] = (x >>> 16) & 0xff; out[i * 4 + 2] = (x >>> 8) & 0xff; out[i * 4 + 3] = x & 0xff;
  });
  return out;
}
export function sha256HexPure(data: ArrayBuffer | Uint8Array): string {
  return [...sha256Digest(data)].map(b => b.toString(16).padStart(2, '0')).join('');
}
export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = data instanceof Uint8Array ? new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)) : new Uint8Array(data);
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const h = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
    return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256HexPure(bytes);
}
export function bufToB64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf); let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode(...bytes.subarray(i, i + CH));
  return btoa(s);
}
export function b64ToBuf(b64: string): ArrayBuffer {
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

// ---------------- MIDI ----------------
export interface MidiNote { pitch: number; start: number; dur: number; vel: number } // beats
export interface ParsedMidi { tempo: number; timeSigNum: number; timeSigDen: number; tracks: { name: string; notes: MidiNote[] }[] }
export function parseMidi(data: ArrayBuffer): ParsedMidi {
  const v = new DataView(data); const bytes = new Uint8Array(data);
  let pos = 0;
  const readStr = (n: number) => { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(bytes[pos + i]); pos += n; return s; };
  if (readStr(4) !== 'MThd') throw new Error('Not a MIDI file');
  const hdrLen = v.getUint32(pos); pos += 4;
  const format = v.getUint16(pos); const ntrks = v.getUint16(pos + 2); const division = v.getUint16(pos + 4);
  pos += hdrLen;
  const ticksPerBeat = division & 0x8000 ? 480 : division; // SMPTE divisions are rare; map to 480
  let tempo = 500000, timeSigNum = 4, timeSigDen = 4;
  const tracks: { name: string; notes: MidiNote[] }[] = [];
  const readVarLen = () => { let val = 0; for (;;) { const b = bytes[pos++]; val = (val << 7) | (b & 0x7f); if (!(b & 0x80)) break; } return val; };
  for (let ti = 0; ti < ntrks; ti++) {
    if (readStr(4) !== 'MTrk') break;
    const trackLen = v.getUint32(pos); pos += 4;
    const trackEnd = pos + trackLen;
    let tick = 0; let running = 0;
    const open = new Map<string, { startTick: number; vel: number }>();
    const notes: MidiNote[] = []; let name = '';
    while (pos < trackEnd) {
      tick += readVarLen();
      let status = bytes[pos];
      if (status >= 0x80) { pos++; running = status; } else status = running;
      const hi = status & 0xf0;
      if (status === 0xff) {
        const meta = bytes[pos++];
        if (meta === 0x51) { const len = readVarLen(); tempo = (bytes[pos] << 16) | (bytes[pos + 1] << 8) | bytes[pos + 2]; pos += len; }
        else if (meta === 0x58) { const len = readVarLen(); timeSigNum = bytes[pos] || 4; timeSigDen = Math.pow(2, bytes[pos + 1] || 2); pos += len; }
        else if (meta === 0x03) { const len = readVarLen(); name = new TextDecoder().decode(bytes.slice(pos, pos + len)); pos += len; }
        else { const len = readVarLen(); pos += len; }
      } else if (status === 0xf0 || status === 0xf7) {
        const len = readVarLen(); pos += len;
      } else if (hi === 0x80 || hi === 0x90 || hi === 0xa0 || hi === 0xb0 || hi === 0xe0) {
        const d1 = bytes[pos++], d2 = bytes[pos++];
        if (hi === 0x90 && d2 > 0) open.set(String(d1), { startTick: tick, vel: d2 / 127 });
        else if (hi === 0x80 || (hi === 0x90 && d2 === 0)) {
          const o = open.get(String(d1));
          if (o) { notes.push({ pitch: d1, start: o.startTick / ticksPerBeat, dur: Math.max(0.1, (tick - o.startTick) / ticksPerBeat), vel: o.vel }); open.delete(String(d1)); }
        }
      } else if (hi === 0xc0 || hi === 0xd0) pos++;
      else break;
    }
    pos = trackEnd;
    if (notes.length || format === 0) tracks.push({ name: name || `Track ${ti + 1}`, notes });
  }
  const bpm = Math.round(60000000 / tempo);
  return { tempo: Math.min(300, Math.max(30, bpm || 120)), timeSigNum, timeSigDen, tracks: tracks.filter(t => t.notes.length) };
}

function varLen(val: number): number[] {
  const out = [val & 0x7f]; val >>= 7;
  while (val) { out.unshift((val & 0x7f) | 0x80); val >>= 7; }
  return out;
}
export function buildMidi(tempo: number, timeSigNum: number, timeSigDen: number, tracks: { name: string; notes: MidiNote[] }[]): Blob {
  const tpq = 480;
  const trackChunks: number[][] = [];
  const meta = [0x00, 0xff, 0x51, 0x03, (Math.round(60000000 / tempo) >> 16) & 0xff, (Math.round(60000000 / tempo) >> 8) & 0xff, Math.round(60000000 / tempo) & 0xff,
    0x00, 0xff, 0x58, 0x04, timeSigNum, Math.log2(timeSigDen), 24, 8, 0x00, 0xff, 0x2f, 0x00];
  trackChunks.push(meta);
  for (const tr of tracks) {
    const ev: { tick: number; bytes: number[] }[] = [];
    ev.push({ tick: 0, bytes: [0xff, 0x03, Math.min(127, tr.name.length), ...[...tr.name].slice(0, 127).map(c => c.charCodeAt(0) & 0xff)] });
    for (const n of tr.notes) {
      const t0 = Math.round(n.start * tpq), t1 = t0 + Math.max(24, Math.round(n.dur * tpq));
      ev.push({ tick: t0, bytes: [0x90, n.pitch & 0x7f, Math.max(1, Math.round(Math.min(1, n.vel) * 127))] });
      ev.push({ tick: t1, bytes: [0x80, n.pitch & 0x7f, 0] });
    }
    ev.sort((a, b) => a.tick - b.tick || b.bytes[0] - a.bytes[0]);
    let last = 0; const out: number[] = [];
    for (const e of ev) { out.push(...varLen(Math.max(0, e.tick - last)), ...e.bytes); last = e.tick; }
    out.push(0x00, 0xff, 0x2f, 0x00);
    trackChunks.push(out);
  }
  const head = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, trackChunks.length > 1 ? 1 : 0, (trackChunks.length >> 8) & 0xff, trackChunks.length & 0xff, (tpq >> 8) & 0xff, tpq & 0xff];
  const all: number[] = [...head];
  for (const ch of trackChunks) {
    all.push(0x4d, 0x54, 0x72, 0x6b, (ch.length >> 24) & 0xff, (ch.length >> 16) & 0xff, (ch.length >> 8) & 0xff, ch.length & 0xff, ...ch);
  }
  return new Blob([new Uint8Array(all)], { type: 'audio/midi' });
}
export function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
