// IndexedDB storage: projects + audio blobs (by content hash). localStorage fallback.
import { Project } from './model';

export interface AudioAsset {
  id: string; hash: string; name: string; mime: string;
  durationSec: number; sampleRate: number; channels: number;
  bytes: ArrayBuffer;
}
interface StoredProject { id: string; name: string; updatedAt: number; project: Project }

const DB_NAME = 'notbandlab-v1';
let dbPromise: Promise<IDBDatabase | null> | null = null;
function openDb(): Promise<IDBDatabase | null> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      if (!('indexedDB' in window)) { resolve(null); return; }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('audios')) db.createObjectStore('audios', { keyPath: 'hash' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'k' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
  }
  return dbPromise;
}
function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(db => new Promise<T>((resolve, reject) => {
    if (!db) return reject(new Error('IndexedDB unavailable'));
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    t.onerror = () => reject(t.error);
  }));
}
const LS_KEY = 'notbandlab-projects-v1';

export async function listProjects(): Promise<StoredProject[]> {
  try {
    const all = await tx<StoredProject[]>('projects', 'readonly', s => s.getAll() as IDBRequest<StoredProject[]>);
    return all.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    try { return JSON.parse(localStorage.getItem(LS_KEY) ?? '[]') as StoredProject[]; } catch { return []; }
  }
}
export async function saveProject(p: Project): Promise<void> {
  const rec: StoredProject = { id: p.id, name: p.name, updatedAt: Date.now(), project: p };
  try {
    await tx('projects', 'readwrite', s => s.put(rec) as IDBRequest);
  } catch (e) {
    // Fallback: localStorage (small projects only). Surface quota errors to caller.
    try { localStorage.setItem(LS_KEY, JSON.stringify([rec])); }
    catch { throw e instanceof Error ? e : new Error('Storage full'); }
  }
}
export async function deleteProject(id: string): Promise<void> {
  try { await tx('projects', 'readwrite', s => s.delete(id) as IDBRequest); }
  catch { /* localStorage fallback copy */ 
    try { const arr = (JSON.parse(localStorage.getItem(LS_KEY) ?? '[]') as StoredProject[]).filter(x => x.id !== id); localStorage.setItem(LS_KEY, JSON.stringify(arr)); } catch { /* noop */ }
  }
}
export async function saveAudio(a: AudioAsset): Promise<void> {
  try { await tx('audios', 'readwrite', s => s.put(a) as IDBRequest); }
  catch (e) { throw e instanceof Error && /quota/i.test(e.message) ? new Error('Storage full — export a project file to keep this audio safely.') : (e as Error); }
}
export async function loadAudio(hash: string): Promise<AudioAsset | null> {
  try { return await tx<AudioAsset | undefined>('audios', 'readonly', s => s.get(hash) as IDBRequest<AudioAsset | undefined>).then(v => v ?? null); }
  catch { return null; }
}
export async function getMeta(k: string): Promise<string | null> {
  try { const r = await tx<{ k: string; v: string } | undefined>('meta', 'readonly', s => s.get(k) as IDBRequest<{ k: string; v: string } | undefined>); return r?.v ?? null; }
  catch { return localStorage.getItem('nbl:' + k); }
}
export async function setMeta(k: string, v: string): Promise<void> {
  try { await tx('meta', 'readwrite', s => s.put({ k, v }) as IDBRequest); }
  catch { try { localStorage.setItem('nbl:' + k, v); } catch { /* noop */ } }
}
