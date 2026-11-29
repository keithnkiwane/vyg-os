// VYG OS data layer on Supabase (free plan).
// It keeps the same small `api.get/post/put/delete('/api/...')` interface the screens
// already use, but every call goes straight to Supabase. Row level security in
// supabase/schema.sql decides who may read or change what.
import { createClient } from '@supabase/supabase-js';
import type { Session } from '@supabase/supabase-js';

const URL_ = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const KEY = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

export const configured = !!(URL_ && KEY);
export const supabase = createClient(URL_ || 'https://not-configured.supabase.co', KEY || 'not-configured', {
  auth: { persistSession: true, autoRefreshToken: true },
});

type Dict = Record<string, any>;
type Resp = { data: any };

/* ---------- mapping between screen fields and table columns ---------- */

const MEMBER_MAP: Array<[string, string]> = [
  ['fullName', 'full_name'],
  ['phone', 'phone'],
  ['dob', 'dob'],
  ['gender', 'gender'],
  ['guardianName', 'guardian_name'],
  ['guardianPhone', 'guardian_phone'],
  ['address', 'address'],
  ['joinDate', 'join_date'],
  ['pattern', 'pattern'],
  ['status', 'status'],
  ['notes', 'notes'],
  ['files', 'files'],
  ['source', 'source'],
];

function memberOut(r: Dict): Dict {
  return {
    id: r.id,
    fullName: r.full_name,
    phone: r.phone || '',
    dob: r.dob || '',
    gender: r.gender || '',
    guardianName: r.guardian_name || '',
    guardianPhone: r.guardian_phone || '',
    address: r.address || '',
    joinDate: r.join_date || '',
    pattern: r.pattern || 'unknown',
    status: r.status || 'active',
    notes: r.notes || '',
    files: r.files || [],
    followUps: r.follow_ups || [],
    source: r.source || '',
    createdAt: r.created_at,
  };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function memberIn(b: Dict): Dict {
  const row: Dict = {};
  for (const [k, col] of MEMBER_MAP) {
    if (!(k in b) || b[k] === undefined) continue;
    let v = b[k];
    if (typeof v === 'string') v = v.trim().slice(0, k === 'notes' ? 2000 : 200);
    if ((k === 'dob' || k === 'joinDate') && !DATE_RE.test(String(v || ''))) v = k === 'dob' ? null : undefined;
    if (k === 'source' && !v) v = undefined;
    if (v !== undefined) row[col] = v;
  }
  return row;
}

async function myEmail(): Promise<string> {
  const { data } = await supabase.auth.getSession();
  return (data.session?.user.email || '').toLowerCase();
}

function check<T>(res: { data: T; error: { message: string } | null }): T {
  if (res.error) throw new Error(friendly(res.error.message));
  return res.data;
}

function friendly(msg: string): string {
  if (/row-level security|permission denied/i.test(msg)) return 'You do not have access to this. Ask the admin to add you as a leader.';
  if (/JWT|session/i.test(msg)) return 'Your sign-in expired. Please sign in again.';
  return msg;
}

async function invoke(name: string, body: Dict): Promise<Dict> {
  const { data, error } = await supabase.functions.invoke(name, { body });
  if (error) {
    let message = error.message;
    let status = 0;
    const ctx = (error as { context?: Response }).context;
    if (ctx && typeof ctx.json === 'function') {
      status = ctx.status;
      try {
        const j = await ctx.json();
        if (j && j.error) message = j.error;
        if (j && j.configured === false) return { configured: false, status };
      } catch {
        // keep the generic message
      }
    }
    const e = new Error(message) as Error & { status?: number };
    e.status = status;
    throw e;
  }
  return data as Dict;
}

/* ---------- routes ---------- */

type Handler = (p: Dict, body: Dict, query: Dict) => Promise<unknown>;

const routes: Array<[string, RegExp, string[], Handler]> = [];
function route(method: string, path: string, h: Handler) {
  const keys: string[] = [];
  const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push([method, re, keys, h]);
}

route('GET', '/api/me', async () => {
  const email = await myEmail();
  const role = check(await supabase.rpc('my_role'));
  return { email, name: null, role: role || null };
});

route('GET', '/api/members', async () => {
  const rows = check(await supabase.from('members').select('*').order('full_name').limit(2000));
  return { members: (rows || []).map(memberOut) };
});

route('POST', '/api/members', async (_p, b) => {
  const row = memberIn(b);
  if (!row.full_name) throw new Error('Name is required');
  const r = check(await supabase.from('members').insert(row).select().single());
  return { member: memberOut(r) };
});

route('PUT', '/api/members/:id', async (p, b) => {
  const row = memberIn(b);
  if ('full_name' in row && !row.full_name) throw new Error('Name is required');
  row.updated_at = new Date().toISOString();
  row.updated_by = await myEmail();
  const r = check(await supabase.from('members').update(row).eq('id', p.id).select().single());
  return { member: memberOut(r) };
});

route('POST', '/api/members/:id/followup', async (p, b) => {
  const cur = check(await supabase.from('members').select('follow_ups').eq('id', p.id).single()) as Dict;
  const entry = { at: new Date().toISOString(), by: await myEmail(), note: String(b.note || '').slice(0, 1000) };
  const follow_ups = [...(cur.follow_ups || []), entry].slice(-30);
  const r = check(await supabase.from('members').update({ follow_ups }).eq('id', p.id).select().single());
  return { member: memberOut(r) };
});

route('DELETE', '/api/members/:id', async (p) => {
  const cur = check(await supabase.from('members').select('files').eq('id', p.id).maybeSingle()) as Dict | null;
  const paths = ((cur?.files || []) as Dict[]).map((f) => String(f.path)).filter(Boolean);
  if (paths.length) await supabase.storage.from('forms').remove(paths);
  check(await supabase.from('members').delete().eq('id', p.id));
  return { ok: true };
});

route('GET', '/api/files/url', async (_p, _b, q) => {
  const r = check(await supabase.storage.from('forms').createSignedUrl(String(q.path), 900));
  return { url: r?.signedUrl || null };
});

route('POST', '/api/files/delete', async (_p, b) => {
  await supabase.storage.from('forms').remove([String(b.path)]);
  return { ok: true };
});

route('GET', '/api/attendance', async () => {
  const rows = check(await supabase.from('attendance').select('date,present').order('date', { ascending: false }).limit(1000));
  return { days: (rows || []).map((r: Dict) => ({ id: r.date, date: r.date, present: r.present || [] })) };
});

route('PUT', '/api/attendance/:date', async (p, b) => {
  if (!DATE_RE.test(p.date)) throw new Error('Bad date');
  const present = Array.from(new Set(((b.present || []) as unknown[]).filter((x) => typeof x === 'string'))) as string[];
  const r = check(
    await supabase
      .from('attendance')
      .upsert({ date: p.date, present, updated_at: new Date().toISOString(), updated_by: await myEmail() })
      .select('date,present')
      .single(),
  ) as Dict;
  return { day: { id: r.date, date: r.date, present: r.present || [] } };
});

route('GET', '/api/timetable', async () => {
  const rows = check(await supabase.from('events').select('id,date,time,title,details').order('date').limit(500));
  return { events: rows || [] };
});

function eventIn(b: Dict): Dict {
  if (!DATE_RE.test(String(b.date || ''))) throw new Error('Pick a date');
  const title = String(b.title || '').trim().slice(0, 120);
  if (!title) throw new Error('Title is required');
  return { date: b.date, time: String(b.time || '').slice(0, 20), title, details: String(b.details || '').slice(0, 1500) };
}

route('POST', '/api/events', async (_p, b) => {
  const r = check(await supabase.from('events').insert(eventIn(b)).select().single());
  return { event: r };
});
route('PUT', '/api/events/:id', async (p, b) => {
  check(await supabase.from('events').update(eventIn(b)).eq('id', p.id));
  return { ok: true };
});
route('DELETE', '/api/events/:id', async (p) => {
  check(await supabase.from('events').delete().eq('id', p.id));
  return { ok: true };
});

route('GET', '/api/leaders', async () => {
  const admins = check(await supabase.from('admins').select('email')) as Dict[];
  const leaders = check(await supabase.from('leaders').select('email,name,added_at').order('added_at')) as Dict[];
  return {
    admins: (admins || []).map((a) => a.email),
    leaders: (leaders || []).map((l) => ({ id: l.email, email: l.email, name: l.name, addedAt: l.added_at })),
  };
});
route('POST', '/api/leaders', async (_p, b) => invoke('admin-users', { action: 'create', email: b.email, name: b.name, password: b.password }));
route('POST', '/api/leaders/reset', async (_p, b) => invoke('admin-users', { action: 'reset', email: b.email, password: b.password }));
route('DELETE', '/api/leaders/:id', async (p) => invoke('admin-users', { action: 'remove', email: decodeURIComponent(p.id) }));

async function dispatch(method: string, url: string, body: Dict = {}, query: Dict = {}): Promise<Resp> {
  if (!configured) throw new Error('VYG OS is not connected to its database yet (see SETUP.md).');
  for (const [m, re, keys, h] of routes) {
    if (m !== method) continue;
    const hit = re.exec(url);
    if (!hit) continue;
    const params: Dict = {};
    keys.forEach((k, i) => (params[k] = decodeURIComponent(hit[i + 1])));
    return { data: await h(params, body || {}, query || {}) };
  }
  throw new Error('Unknown request ' + method + ' ' + url);
}

export const api = {
  get: (url: string, cfg?: { params?: Dict }) => dispatch('GET', url, {}, cfg?.params || {}),
  post: (url: string, body?: Dict) => dispatch('POST', url, body || {}),
  put: (url: string, body?: Dict) => dispatch('PUT', url, body || {}),
  delete: (url: string, cfg?: { params?: Dict }) => dispatch('DELETE', url, {}, cfg?.params || {}),
};

/* ---------- auth ---------- */

export const auth = {
  async getUser(): Promise<{ email: string } | null> {
    if (!configured) return null;
    const { data } = await supabase.auth.getSession();
    const s: Session | null = data.session;
    return s ? { email: s.user.email || '' } : null;
  },
  async signIn(email: string, password: string): Promise<void> {
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim().toLowerCase(), password });
    if (error) throw new Error(/invalid/i.test(error.message) ? 'Wrong email or password' : error.message);
  },
  async changePassword(password: string): Promise<void> {
    if (password.length < 8) throw new Error('Use at least 8 characters');
    const { error } = await supabase.auth.updateUser({ password });
    if (error) throw new Error(error.message);
  },
  async signOut(): Promise<void> {
    await supabase.auth.signOut();
  },
};

/* ---------- files ---------- */

export type FileRef = { path: string; name: string; type: string };

export async function uploadForm(blob: Blob, name: string): Promise<FileRef> {
  let body: Blob = blob;
  let type = blob.type || 'application/octet-stream';
  if (body.size > 4_000_000 && type.startsWith('image/')) {
    const p = await image.resizeIfNeeded(body, { maxDimension: 2200, maxPixels: 4_000_000, quality: 0.85 });
    body = p.blob;
    type = p.mimeType;
  }
  if (body.size > 10_000_000) throw new Error(name + ' is larger than 10 MB. Please use a smaller file.');
  if (!type.startsWith('image/') && type !== 'application/pdf') type = 'application/pdf';
  const safe = (name || 'form').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80);
  const path = new Date().toISOString().slice(0, 7) + '/' + crypto.randomUUID() + '-' + safe;
  const { error } = await supabase.storage.from('forms').upload(path, body, { contentType: type, upsert: false });
  if (error) throw new Error(friendly(error.message));
  return { path, name: name || safe, type };
}

/* ---------- images ---------- */

export type PreparedImage = { data: string; mimeType: string; blob: Blob; width: number; height: number };

async function loadBitmap(blob: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if ('createImageBitmap' in window) {
    try {
      return await createImageBitmap(blob, { imageOrientation: 'from-image' } as ImageBitmapOptions);
    } catch {
      // fall through to <img>
    }
  }
  return await new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not open this image. Try a JPG or PNG photo.'));
    img.src = URL.createObjectURL(blob);
  });
}

export const image = {
  async resizeIfNeeded(
    blob: Blob,
    opts: { maxDimension?: number; maxPixels?: number; quality?: number } = {},
  ): Promise<PreparedImage> {
    const maxDim = opts.maxDimension || 1600;
    const maxPx = opts.maxPixels || 2_000_000;
    const bmp = await loadBitmap(blob);
    const w0 = bmp.width;
    const h0 = bmp.height;
    let scale = Math.min(1, maxDim / Math.max(w0, h0));
    if (w0 * h0 * scale * scale > maxPx) scale = Math.sqrt(maxPx / (w0 * h0));
    const w = Math.max(1, Math.round(w0 * scale));
    const h = Math.max(1, Math.round(h0 * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('This browser cannot process images');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    const out = await new Promise<Blob>((res, rej) =>
      canvas.toBlob((b) => (b ? res(b) : rej(new Error('Could not process image'))), 'image/jpeg', opts.quality || 0.82),
    );
    const dataUrl = await new Promise<string>((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result));
      r.onerror = () => rej(r.error);
      r.readAsDataURL(out);
    });
    return { data: dataUrl.slice(dataUrl.indexOf(',') + 1), mimeType: 'image/jpeg', blob: out, width: w, height: h };
  },
};

/* ---------- scanning ---------- */

export type ScanResult = { fields: Record<string, string>; mode: 'smart' | 'phone' };

// Smart scan (Gemini via the `scan` Edge Function) when it is set up and allowed;
// otherwise read the text on the phone with Tesseract.js and pick out labelled fields.
export async function scanForm(images: PreparedImage[], phoneOnly: boolean): Promise<ScanResult> {
  if (!phoneOnly) {
    try {
      const res = await invoke('scan', { images: images.map((i) => ({ data: i.data, mimeType: i.mimeType })) });
      if (res.configured !== false && res.fields) return { fields: res.fields as Record<string, string>, mode: 'smart' };
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status !== 501) throw e;
    }
  }
  const { readOnPhone } = await import('./ocr');
  return { fields: await readOnPhone(images.map((i) => i.blob)), mode: 'phone' };
}
