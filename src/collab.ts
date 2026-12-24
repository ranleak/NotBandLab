// Collaboration: signaling client (exact protocol), WebRTC mesh, secret auth
// bound to DTLS fingerprints, CRDT state sync, chunked audio transfer, presence.
import { Project, mergeProjects } from './model';
import { bufToB64, b64ToBuf, sha256Hex, hmacSha256HexPure } from './io';

export interface PeerPresence { peerId: string; name: string; color: string; beat: number; trackId: string | null; clipId: string | null; playing: boolean }
export interface CollabEvents {
  onStatus: (msg: string, ok?: boolean) => void;
  onPeers: (peers: PeerPresence[]) => void;
  onRemoteProject: (merged: Project) => void;
  onRemoteTransport: (beat: number, playing: boolean) => void;
  onDirtyAudio: (missingHashes: string[]) => void;
  getProject: () => Project;
  getLocalPresence: () => Omit<PeerPresence, 'peerId'>;
  isFreshSeed: () => boolean;
  onRemoteProjectReplace: (p: Project) => void;
  getAudio: (hash: string) => Promise<ArrayBuffer | null>;
  putAudio: (hash: string, bytes: ArrayBuffer) => Promise<void>;
  collectAudioHashes: (p: Project) => string[];
}
const rand = (n: number) => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
  const a = new Uint8Array(n);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(a);
  else for (let i = 0; i < n; i++) a[i] = Math.floor(Math.random() * 256);
  return [...a].map(b => chars[b % chars.length]).join('');
};
const hmacHex = async (secret: string, msg: string) => {
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
      return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
    }
  } catch { /* fall through to pure implementation */ }
  return hmacSha256HexPure(secret, msg);
};
const timingEq = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};

interface PcEntry {
  peerId: string; pc: RTCPeerConnection; dc: RTCDataChannel | null; queue: Promise<unknown>;
  pendingIce: RTCIceCandidateInit[]; hasRemote: boolean; connected: boolean;
  authenticated: boolean; remoteAuthed: boolean; myNonce: string;
  attemptId: string; makingOffer: boolean;
}

export class Collab {
  peerId = rand(24);
  key = rand(64); // in-memory only, per page load
  room = ''; secret = '';
  ws: WebSocket | null = null;
  iceServers: RTCIceServer[] = [];
  peers = new Map<string, PcEntry>();
  presence = new Map<string, PeerPresence>();
  names = new Map<string, string>();
  joined = false; intentionallyClosed = false;
  reconnectDelay = 1000; reconnectTimer: number | null = null;
  pingTimer: number | null = null;
  sendStateTimer: number | null = null;
  incomingAudio = new Map<string, { chunks: Map<number, string>; total: number; from: string }>();
  isHost = false;
  initialSeen = new Set<string>();
  signalQueues = new Map<string, Promise<unknown>>();
  outgoingAudio = new Set<string>();
  ev: CollabEvents;
  myName = 'Guest';
  constructor(ev: CollabEvents) { this.ev = ev; }
  get connectedPeers() { return [...this.pcs().filter(p => p.authenticated)].map(p => p.peerId); }
  private pcs() { return [...this.peers.values()]; }

  start(url: string, room: string, secret: string, name: string, isHost = false) {
    this.isHost = isHost; this.initialSeen.clear();
    this.room = room; this.secret = secret; this.myName = (name || 'Guest').slice(0, 40);
    this.intentionallyClosed = false; this.reconnectDelay = 1000;
    // persist signaling URL preference (not room/secret: those live in URL fragment)
    try { localStorage.setItem('nbl:signaling-url', url); } catch { /* noop */ }
    this.connectWs(url);
  }
  leave() {
    this.intentionallyClosed = true;
    try { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'leave' })); } catch { /* noop */ }
    if (this.pingTimer) window.clearInterval(this.pingTimer);
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    try { this.ws?.close(); } catch { /* noop */ }
    for (const p of this.pcs()) { try { p.dc?.close(); p.pc.close(); } catch { /* noop */ } }
    this.peers.clear(); this.presence.clear(); this.names.clear(); this.joined = false;
    this.ev.onPeers([]); this.ev.onStatus('Left session. Your local copy is kept.');
  }
  private connectWs(url: string) {
    const wsUrl = url.replace(/\/$/, '') + '/ws';
    let ws: WebSocket;
    try { ws = new WebSocket(wsUrl); } catch { this.scheduleReconnect(url); return; }
    this.ws = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'join', v: 1, room: this.room, peerId: this.peerId, key: this.key, name: this.myName }));
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        this.handleSignal(msg);
      } catch { /* ignore malformed frames */ }
    };
    ws.onclose = (ev) => {
      if (this.pingTimer) { window.clearInterval(this.pingTimer); this.pingTimer = null; }
      this.joined = false;
      const noRetry = [4000, 4003, 4009, 4010].includes(ev.code);
      if (this.intentionallyClosed) return;
      if (noRetry) {
        const why = ev.code === 4009 ? 'This session is full (max 8 people).' : ev.code === 4010 ? 'This peer was replaced by a newer tab.' : ev.code === 4003 ? 'The signaling server forbade this connection.' : 'The signaling server rejected the join message.';
        this.ev.onStatus(why + ' Peer connections that are still up keep working; everything is saved locally.', false);
        return;
      }
      this.ev.onStatus('Signaling connection lost — peer connections (if any) keep working. Reconnecting…');
      this.scheduleReconnect(url);
    };
    ws.onerror = () => { /* close follows */ };
  }
  private scheduleReconnect(url: string) {
    if (this.intentionallyClosed) return;
    const jitter = Math.random() * 500;
    const delay = Math.min(30000, this.reconnectDelay + jitter);
    this.reconnectDelay = Math.min(30000, this.reconnectDelay * 2);
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = window.setTimeout(() => this.connectWs(url), delay);
  }
  private sendSignal(to: string, data: unknown) {
    try { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'signal', to, data })); } catch { /* noop */ }
  }
  private handleSignal(msg: Record<string, unknown>) {
    const type = String(msg.type ?? '');
    if (type === 'welcome') {
      this.joined = true; this.reconnectDelay = 1000;
      this.iceServers = (msg.iceServers as RTCIceServer[]) ?? [];
      const peers = (msg.peers as { peerId: string; name: string }[]) ?? [];
      for (const p of peers) { this.names.set(p.peerId, p.name || 'Guest'); void this.initiate(p.peerId); }
      if (this.pingTimer) window.clearInterval(this.pingTimer);
      this.pingTimer = window.setInterval(() => { try { this.ws?.send(JSON.stringify({ type: 'ping' })); } catch { /* noop */ } }, 25000);
      this.ev.onStatus(peers.length ? `Session joined — connecting to ${peers.length} peer(s)…` : 'Session started. Share the invite link to invite others.');
      this.publishPeers();
    } else if (type === 'peer-joined') {
      const peer = msg.peer as { peerId: string; name: string };
      if (peer?.peerId) { this.names.set(peer.peerId, peer.name || 'Guest'); this.publishPeers(); }
      // Existing members wait for the newcomer's offer.
    } else if (type === 'peer-left') {
      const pid = String(msg.peerId ?? '');
      this.names.delete(pid); this.presence.delete(pid);
      // Do NOT tear down a healthy peer connection on signaling loss.
      this.publishPeers();
    } else if (type === 'signal') {
      const from = String(msg.from ?? '');
      const prev = this.signalQueues.get(from) ?? Promise.resolve();
      this.signalQueues.set(from, prev.then(() => this.handlePcSignal(from, msg.data as Record<string, unknown>)).catch(() => undefined));
    } else if (type === 'error') {
      this.ev.onStatus(`Signaling: ${String(msg.message ?? msg.code ?? 'error')}`, false);
    }
  }
  private publishPeers() {
    const list: PeerPresence[] = [];
    for (const [pid, name] of this.names) list.push(this.presence.get(pid) ?? { peerId: pid, name, color: '#888', beat: -1, trackId: null, clipId: null, playing: false });
    list.sort((a, b) => a.name.localeCompare(b.name));
    this.ev.onPeers(list);
  }
  private newPc(peerId: string, attemptId: string): PcEntry {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const entry: PcEntry = {
      peerId, pc, dc: null, queue: Promise.resolve(), pendingIce: [], hasRemote: false, connected: false,
      authenticated: false, remoteAuthed: false, myNonce: rand(24), attemptId, makingOffer: false,
    };
    pc.onicecandidate = (e) => { if (e.candidate) this.sendSignal(peerId, { aid: attemptId, kind: 'ice', candidate: e.candidate.toJSON() }); };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed' || pc.connectionState === 'disconnected') {
        if (pc.connectionState === 'failed') this.ev.onStatus('Could not connect directly to a peer (some networks need a relay/TURN server). Local work is intact.', false);
        // give 'disconnected' a chance via ICE restart only when failed
        if (pc.connectionState === 'failed' && entry.dc?.readyState === 'open') { /* keep */ }
      }
    };
    pc.ondatachannel = (e) => { entry.dc = e.channel; this.wireDc(entry); };
    this.peers.set(peerId, entry);
    return entry;
  }
  private async initiate(peerId: string) {
    const existing = this.peers.get(peerId);
    if (existing && (existing.authenticated || existing.makingOffer)) return;
    if (existing && existing.connected && existing.dc?.readyState === 'open') return;
    if (existing) { try { existing.pc.close(); } catch { /* noop */ } }
    const attemptId = rand(12);
    const entry = this.newPc(peerId, attemptId);
    const dc = entry.pc.createDataChannel('project', { ordered: true });
    entry.dc = dc; this.wireDc(entry);
    try {
      entry.makingOffer = true;
      const offer = await entry.pc.createOffer();
      await entry.pc.setLocalDescription(offer);
      this.sendSignal(peerId, { aid: attemptId, kind: 'offer', sdp: entry.pc.localDescription });
    } catch { /* retry on next welcome/peer */ }
    entry.makingOffer = false;
  }
  private async getFingerprint(pc: RTCPeerConnection): Promise<string> {
    try {
      const stats = await pc.getStats();
      let fp = '';
      stats.forEach((r) => {
        if (r.type === 'certificate' && r.fingerprint) fp = String(r.fingerprint);
        if (r.type === 'transport' && (r as RTCStats & { dtlsFingerprint?: unknown }).dtlsFingerprint) fp = String((r as RTCStats & { dtlsFingerprint?: unknown }).dtlsFingerprint);
      });
      return fp;
    } catch { return ''; }
  }
  private wireDc(entry: PcEntry) {
    const dc = entry.dc; if (!dc) return;
    dc.onopen = () => {
      entry.connected = true;
      void this.getFingerprint(entry.pc).then(fp => {
        this.dcSend(entry, { kind: 'auth-hello', from: this.peerId, nonce: entry.myNonce, fp, name: this.myName });
      });
    };
    // Serialize message handling per peer: auth is async, and a state message
    // arriving right behind it must not be processed before authentication.
    dc.onmessage = (e) => { entry.queue = entry.queue.then(() => this.handleDc(entry, e.data)).catch(() => undefined); };
    dc.onclose = () => { entry.connected = false; entry.authenticated = false; };
  }
  private dcSend(entry: PcEntry, obj: unknown) {
    try {
      const s = JSON.stringify(obj);
      if (entry.dc?.readyState === 'open') entry.dc.send(s);
    } catch { /* channel closing */ }
  }
  private broadcast(obj: unknown, except?: string) {
    for (const p of this.pcs()) if (p.peerId !== except && p.authenticated) this.dcSend(p, obj);
  }
  private async handlePcSignal(from: string, data: Record<string, unknown>) {
    if (!data || typeof data !== 'object') return;
    const kind = String(data.kind ?? '');
    let entry = this.peers.get(from);
    if (kind === 'offer') {
      const aid = String(data.aid ?? '');
      // Glare: the lexicographically greater peer ID's offer wins.
      if (entry && (entry.makingOffer || entry.pc.connectionState === 'connecting' || entry.pc.signalingState === 'have-local-offer')) {
        if (this.peerId > from) return; // mine wins
        // theirs wins: abandon mine
        try { entry.pc.close(); } catch { /* noop */ }
        this.peers.delete(from); entry = undefined;
      }
      entry = entry ?? this.newPc(from, aid);
      entry.attemptId = aid;
      try {
        await entry.pc.setRemoteDescription(data.sdp as RTCSessionDescriptionInit);
        entry.hasRemote = true;
        await this.flushIce(entry);
        const answer = await entry.pc.createAnswer();
        await entry.pc.setLocalDescription(answer);
        this.sendSignal(from, { aid, kind: 'answer', sdp: entry.pc.localDescription });
      } catch { /* stale attempt */ }
    } else if (kind === 'answer') {
      if (!entry || entry.attemptId !== String(data.aid ?? '')) return; // stale
      try {
        await entry.pc.setRemoteDescription(data.sdp as RTCSessionDescriptionInit);
        entry.hasRemote = true;
        await this.flushIce(entry);
      } catch { /* stale */ }
    } else if (kind === 'ice') {
      if (!entry) return;
      const cand = data.candidate as RTCIceCandidateInit;
      if (!entry.hasRemote) entry.pendingIce.push(cand);
      else { try { await entry.pc.addIceCandidate(cand); } catch { /* noop */ } }
    }
  }
  private async flushIce(entry: PcEntry) {
    const q = entry.pendingIce.splice(0);
    for (const c of q) { try { await entry.pc.addIceCandidate(c); } catch { /* noop */ } }
  }
  private async handleDc(entry: PcEntry, raw: unknown) {
    if (typeof raw !== 'string' || raw.length > 9000000) return; // size cap, untrusted input
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
    const kind = String(msg.kind ?? '');
    if (kind === 'auth-hello') {
      const theirNonce = String(msg.nonce ?? ''), theirFp = String(msg.fp ?? '');
      (entry as unknown as { _theirFp: string })._theirFp = theirFp;
      const myFp = await this.getFingerprint(entry.pc);
      const proof = await hmacHex(this.secret, `${theirNonce}|${myFp}|${theirFp}|${this.peerId}|${entry.peerId}`);
      this.dcSend(entry, { kind: 'auth', nonce: entry.myNonce, proof });
      entry.remoteAuthed = true;
      const name = String(msg.name ?? 'Guest').slice(0, 40);
      this.names.set(entry.peerId, name);
      this.publishPeers();
      return;
    }
    if (kind === 'auth') {
      const proof = String(msg.proof ?? '');
      const myFp = await this.getFingerprint(entry.pc);
      const theirFp = (entry as unknown as { _theirFp?: string })._theirFp ?? '';
      // Hello sender computed: HMAC(secret, myNonce | theirFp | myFp | theirPeerId | myPeerId)
      const expected = await hmacHex(this.secret, `${entry.myNonce}|${theirFp}|${myFp}|${entry.peerId}|${this.peerId}`);
      if (timingEq(proof, expected)) {
        entry.authenticated = true;
        this.ev.onStatus(`Secure peer connection with ${this.names.get(entry.peerId) ?? 'peer'}.`);
        this.sendStateTo(entry.peerId);
        void this.requestMissingAudio();
        this.publishPresence(true);
      } else {
        this.ev.onStatus('A peer failed authentication; ignoring its data.', false);
        try { entry.dc?.close(); } catch { /* noop */ }
      }
      return;
    }
    if (!entry.authenticated) return; // nothing before auth
    if (kind === 'state') {
      const remote = msg.project as Project;
      if (!remote || typeof remote !== 'object' || !Array.isArray(remote.tracks) || !Array.isArray(remote.clips)) return;
      const first = !this.initialSeen.has(entry.peerId);
      if (first) {
        this.initialSeen.add(entry.peerId);
        // Initial-sync rules: the session host's project is authoritative. A guest whose
        // local project is only the untouched first-run demo adopts the host project
        // wholesale instead of merging two different demo songs into one.
        if (this.isHost) return;
        if (this.ev.isFreshSeed()) {
          this.ev.onRemoteProjectReplace(structuredClone(remote));
          void this.requestMissingAudio();
          return;
        }
      }
      const merged = mergeProjects(structuredClone(this.ev.getProject()), remote);
      this.ev.onRemoteProject(merged);
      this.requestMissingAudio();
    } else if (kind === 'sync-request') {
      this.sendStateTo(entry.peerId);
    } else if (kind === 'presence') {
      const p: PeerPresence = {
        peerId: entry.peerId,
        name: String(msg.name ?? 'Guest').slice(0, 40),
        color: /^#[0-9a-f]{6}$/i.test(String(msg.color)) ? String(msg.color) : '#888888',
        beat: typeof msg.beat === 'number' && isFinite(msg.beat) ? msg.beat : -1,
        trackId: typeof msg.trackId === 'string' ? msg.trackId : null,
        clipId: typeof msg.clipId === 'string' ? msg.clipId : null,
        playing: !!msg.playing,
      };
      this.presence.set(entry.peerId, p); this.names.set(entry.peerId, p.name);
      this.publishPeers();
    } else if (kind === 'transport') {
      if (typeof msg.beat === 'number' && isFinite(msg.beat)) this.ev.onRemoteTransport(msg.beat, !!msg.playing);
    } else if (kind === 'audio-request') {
      const hash = String(msg.hash ?? '');
      if (/^[0-9a-f]{64}$/.test(hash)) void this.serveAudio(entry, hash);
    } else if (kind === 'audio-chunk') {
      const hash = String(msg.hash ?? ''), i = Number(msg.i), total = Number(msg.total), data = String(msg.data ?? '');
      if (!/^[0-9a-f]{64}$/.test(hash) || !(i >= 0) || !(total > 0) || total > 100000 || data.length > 40000) return;
      let inc = this.incomingAudio.get(hash);
      if (!inc) { inc = { chunks: new Map(), total, from: entry.peerId }; this.incomingAudio.set(hash, inc); }
      inc.chunks.set(i, data);
      if (inc.chunks.size >= total) {
        const ordered: string[] = [];
        for (let k = 0; k < total; k++) { const c = inc.chunks.get(k); if (c === undefined) return; ordered.push(c); }
        this.incomingAudio.delete(hash);
        try {
          const bytes = b64ToBuf(ordered.join(''));
          const h = await sha256Hex(bytes);
          if (h === hash) { await this.ev.putAudio(hash, bytes); this.ev.onStatus('Received shared audio file.'); this.requestMissingAudio(); }
          else this.ev.onStatus('Received audio failed its hash check; ignoring it.', false);
        } catch { /* bad base64 */ }
      }
    }
  }
  sendStateTo(peerId: string) {
    const entry = this.peers.get(peerId); if (!entry?.authenticated) return;
    const project = this.ev.getProject();
    this.dcSend(entry, { kind: 'state', project });
  }
  /** Debounced full-state gossip after local edits (convergence via CRDT merge). */
  onLocalEdit() {
    if (!this.joined && !this.connectedPeers.length) return;
    if (this.sendStateTimer) window.clearTimeout(this.sendStateTimer);
    this.sendStateTimer = window.setTimeout(() => { this.broadcast({ kind: 'state', project: this.ev.getProject() }); }, 200);
  }
  publishPresence(force = false) {
    if (!this.connectedPeers.length && !force) { /* still fine */ }
    const p = this.ev.getLocalPresence();
    this.broadcast({ kind: 'presence', ...p, name: this.myName });
  }
  broadcastTransport(beat: number, playing: boolean) {
    this.broadcast({ kind: 'transport', beat, playing });
  }
  async requestMissingAudio() {
    const hashes = this.ev.collectAudioHashes(this.ev.getProject());
    const missing: string[] = [];
    for (const h of hashes) {
      if (!(await this.ev.getAudio(h))) missing.push(h);
    }
    if (missing.length) this.ev.onDirtyAudio(missing);
    for (const h of missing) {
      for (const p of this.pcs()) if (p.authenticated) this.dcSend(p, { kind: 'audio-request', hash: h });
    }
    return missing;
  }
  private async serveAudio(entry: PcEntry, hash: string) {
    if (this.outgoingAudio.has(hash)) return;
    const bytes = await this.ev.getAudio(hash); if (!bytes) return;
    this.outgoingAudio.add(hash);
    try {
      const b64 = bufToB64(bytes);
      const CH = 22000; // base64 chars (~16 KiB)
      const total = Math.ceil(b64.length / CH) || 1;
      for (let i = 0; i < total; i++) {
        // backpressure
        while (entry.dc && entry.dc.bufferedAmount > 1_000_000) await new Promise(r => setTimeout(r, 60));
        if (entry.dc?.readyState !== 'open') break;
        this.dcSend(entry, { kind: 'audio-chunk', hash, i, total, data: b64.slice(i * CH, (i + 1) * CH) });
      }
    } finally { this.outgoingAudio.delete(hash); }
  }
  requestSyncFromAny() {
    for (const p of this.pcs()) if (p.authenticated) this.dcSend(p, { kind: 'sync-request' });
  }
}

export function parseInviteHash(): { room: string; secret: string } | null {
  const h = new URLSearchParams(location.hash.replace(/^#/, ''));
  const room = h.get('room') ?? '', secret = h.get('secret') ?? '';
  if (/^[A-Za-z0-9_-]{16,64}$/.test(room) && secret.length >= 16) return { room, secret };
  return null;
}
export function inviteLink(room: string, secret: string): string {
  const u = new URL(location.href);
  u.hash = `room=${encodeURIComponent(room)}&secret=${encodeURIComponent(secret)}`;
  return u.toString();
}
export { rand as _rand };
