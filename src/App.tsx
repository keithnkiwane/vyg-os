import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, auth, configured, image, scanForm, uploadForm } from './backend';
import type { PreparedImage } from './backend';

/* ---------------- Shared types and attendance logic ---------------- */

type FileRef = { path: string; name: string; type: string };
type FollowUp = { at: string; by: string; note: string };

type Member = {
  id: string;
  fullName: string;
  phone?: string;
  dob?: string;
  gender?: string;
  guardianName?: string;
  guardianPhone?: string;
  address?: string;
  joinDate?: string;
  pattern?: string;
  status?: string;
  notes?: string;
  files?: FileRef[];
  followUps?: FollowUp[];
  createdAt?: string;
  source?: string;
};

type Day = { id: string; date: string; present: string[] };
type EventItem = { id: string; date: string; time?: string; title: string; details?: string };

const PATTERNS: Array<{ value: string; label: string; expectedOf4: number }> = [
  { value: 'unknown', label: 'Not sure yet', expectedOf4: 0 },
  { value: 'weekly', label: 'Every Sunday', expectedOf4: 3 },
  { value: 'twice-monthly', label: '2 Sundays a month', expectedOf4: 2 },
  { value: 'monthly', label: 'About once a month', expectedOf4: 1 },
  { value: 'occasional', label: 'Now and then', expectedOf4: 0 },
];

function patternLabel(value?: string): string {
  return PATTERNS.find((p) => p.value === value)?.label || 'Not sure yet';
}

function todayISO(): string {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() + '-' + m + '-' + day;
}

function fmtDate(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso.length === 10 ? iso + 'T12:00:00' : iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function ageFrom(dob?: string): number | null {
  if (!dob || !/^\d{4}-\d{2}-\d{2}$/.test(dob)) return null;
  const b = new Date(dob + 'T12:00:00');
  const now = new Date();
  let age = now.getFullYear() - b.getFullYear();
  const mm = now.getMonth() - b.getMonth();
  if (mm < 0 || (mm === 0 && now.getDate() < b.getDate())) age--;
  return age >= 0 && age < 120 ? age : null;
}

// Liberia default: local numbers like 0777 123 456 become 231777123456.
function waNumber(raw?: string, countryCode = '231'): string | null {
  if (!raw) return null;
  let digits = raw.replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  else if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = countryCode + digits.slice(1);
  else if (digits.length <= 9) digits = countryCode + digits;
  digits = digits.replace(/\D/g, '');
  return digits.length >= 8 ? digits : null;
}

type Standing = 'new' | 'regular' | 'drifting' | 'inactive';

type Insight = {
  member: Member;
  eligible: string[]; // session dates since joining, newest first
  attended: number; // of last 8 eligible
  consecutiveMissed: number;
  lastSeen: string | null;
  standing: Standing;
  alert: boolean;
  reason: string;
  followedUpRecently: boolean;
};

function sessionDates(days: Day[]): string[] {
  return days
    .filter((d) => Array.isArray(d.present) && d.present.length > 0)
    .map((d) => d.date)
    .sort((a, b) => b.localeCompare(a));
}

function analyse(members: Member[], days: Day[]): Insight[] {
  const sessions = sessionDates(days);
  const byDate = new Map<string, Set<string>>();
  days.forEach((d) => byDate.set(d.date, new Set(d.present || [])));

  return members.map((m) => {
    const join = m.joinDate || (m.createdAt || '').slice(0, 10) || '0000-00-00';
    const eligible = sessions.filter((s) => s >= join);
    let consecutiveMissed = 0;
    for (const s of eligible) {
      if (byDate.get(s)?.has(m.id)) break;
      consecutiveMissed++;
    }
    const last8 = eligible.slice(0, 8);
    const attended = last8.filter((s) => byDate.get(s)?.has(m.id)).length;
    const lastSeen = eligible.find((s) => byDate.get(s)?.has(m.id)) || null;

    let standing: Standing;
    if (eligible.length < 2) standing = 'new';
    else if (consecutiveMissed >= 4) standing = 'inactive';
    else if (attended / last8.length >= 0.5) standing = 'regular';
    else standing = 'drifting';

    const last4 = eligible.slice(0, 4);
    const attended4 = last4.filter((s) => byDate.get(s)?.has(m.id)).length;
    const expected = PATTERNS.find((p) => p.value === m.pattern)?.expectedOf4 || 0;

    let reason = '';
    if (consecutiveMissed >= 2) {
      reason = 'Missed the last ' + consecutiveMissed + ' Sundays';
    } else if (last4.length >= 4 && expected > 0 && attended4 < expected) {
      reason = 'Came ' + attended4 + ' of the last 4 Sundays (usually ' + patternLabel(m.pattern).toLowerCase() + ')';
    }

    const lastFollow = (m.followUps || []).map((f) => f.at.slice(0, 10)).sort().pop();
    const latestSession = sessions[0];
    const followedUpRecently = !!lastFollow && !!latestSession && lastFollow >= latestSession;

    const alert = !!reason && m.status !== 'inactive' && !followedUpRecently;

    return { member: m, eligible, attended, consecutiveMissed, lastSeen, standing, alert, reason, followedUpRecently };
  });
}

function csvCell(v: unknown): string {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function toCSV(rows: unknown[][]): string {
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
}

function downloadText(filename: string, text: string): void {
  const blob = new Blob(['\ufeff' + text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function errMsg(err: unknown): string {
  const e = err as { response?: { data?: { error?: string; message?: string } }; message?: string };
  return e?.response?.data?.error || e?.response?.data?.message || e?.message || 'Something went wrong';
}


/* ---------------- PDF to images (loaded only when a PDF is scanned) ---------------- */

async function pdfToImages(file: File, maxPages = 2): Promise<Blob[]> {
  const pdfjs = await import('pdfjs-dist');
  const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjs.getDocument({ data }).promise;
  const out: Blob[] = [];
  const pages = Math.min(doc.numPages, maxPages);
  for (let i = 1; i <= pages; i++) {
    const page = await doc.getPage(i);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(2.5, 1600 / Math.max(base.width, base.height));
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) break;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, canvasContext: ctx, viewport }).promise;
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/jpeg', 0.85));
    if (blob) out.push(blob);
  }
  return out;
}

type Me = { email: string | null; name: string | null; role: 'admin' | 'leader' | null };
type Tab = 'home' | 'members' | 'checkin' | 'scan' | 'more';

const APP_NAME = 'VYG OS';

function timetableLink(): string {
  return window.location.origin + window.location.pathname + '#/timetable';
}
function appLink(): string {
  return window.location.origin + window.location.pathname;
}

/* ---------------- Root ---------------- */

export default function App() {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const on = () => setHash(window.location.hash);
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  if (hash.startsWith('#/timetable')) return <PublicTimetable />;
  return <Gate />;
}

function Gate() {
  const [state, setState] = useState<'loading' | 'out' | 'in' | 'error'>('loading');
  const [me, setMe] = useState<Me | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  const boot = useCallback(async () => {
    try {
      const user = await auth.getUser();
      if (!user) {
        setState('out');
        return;
      }
      const res = await api.get('/api/me');
      setMe(res.data as Me);
      setState('in');
    } catch (e) {
      setMsg(errMsg(e));
      setState('error');
    }
  }, []);

  useEffect(() => {
    boot();
  }, [boot]);

  const signIn = async (ev: { preventDefault: () => void }) => {
    ev.preventDefault();
    setBusy(true);
    setMsg('');
    try {
      await auth.signIn(email, password);
      setPassword('');
      setState('loading');
      await boot();
    } catch (e) {
      setMsg(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const signOut = async () => {
    await auth.signOut();
    window.location.reload();
  };

  if (state === 'loading') return <Splash text="Loading…" />;
  if (state === 'out' || state === 'error') {
    return (
      <div className="login">
        <form className="login-card" onSubmit={signIn}>
          <Logo big />
          <h1>{APP_NAME}</h1>
          <p className="muted">Members, Sunday check-in and follow-up for VYG youth leaders.</p>
          {!configured && <p className="err">Not connected to the database yet. See SETUP.md.</p>}
          <input type="email" autoComplete="username" placeholder="Leader email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          <input type="password" autoComplete="current-password" placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          <button className="btn gold wide" type="submit" disabled={busy || !configured}>
            {busy ? 'Signing in…' : 'Leader sign in'}
          </button>
          {msg && <p className="err">{msg}</p>}
          <p className="small muted">Accounts are created by the admin. Forgot your password? Ask the admin to set a new one.</p>
          <a className="link" href="#/timetable">View the youth timetable →</a>
        </form>
      </div>
    );
  }
  if (!me || !me.role) {
    return (
      <div className="login">
        <div className="login-card">
          <Logo big />
          <h1>Almost there</h1>
          <p>
            You are signed in as <b>{me?.email || 'an unknown account'}</b>, but this email is not on the leader list.
          </p>
          <p className="muted">Ask the VYG OS admin to add exactly this email under More → Leaders.</p>
          <button className="btn wide" onClick={signOut}>Sign out</button>
        </div>
      </div>
    );
  }
  return <Shell me={me} onSignOut={signOut} />;
}

/* ---------------- Shell + data ---------------- */

function Shell({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const [tab, setTab] = useState<Tab>('home');
  const [members, setMembers] = useState<Member[]>([]);
  const [days, setDays] = useState<Day[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadErr, setLoadErr] = useState('');
  const [openMember, setOpenMember] = useState<string | null>(null);
  const [toast, setToast] = useState('');

  const flash = useCallback((t: string) => {
    setToast(t);
    window.setTimeout(() => setToast(''), 2600);
  }, []);

  const reload = useCallback(async () => {
    try {
      const [m, a] = await Promise.all([api.get('/api/members'), api.get('/api/attendance')]);
      const list = ((m.data.members || []) as Member[]).sort((x, y) => x.fullName.localeCompare(y.fullName));
      setMembers(list);
      setDays((a.data.days || []) as Day[]);
      setLoadErr('');
    } catch (e) {
      setLoadErr(errMsg(e));
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  const insights = useMemo(() => analyse(members, days), [members, days]);

  const upsertMember = (m: Member) => {
    setMembers((prev) => {
      const rest = prev.filter((x) => x.id !== m.id);
      return [...rest, m].sort((x, y) => x.fullName.localeCompare(y.fullName));
    });
  };
  const removeMember = (id: string) => {
    setMembers((prev) => prev.filter((x) => x.id !== id));
    setDays((prev) => prev.map((d) => ({ ...d, present: d.present.filter((p) => p !== id) })));
  };
  const upsertDay = (d: Day) => setDays((prev) => [...prev.filter((x) => x.date !== d.date), d]);

  const current = openMember ? members.find((m) => m.id === openMember) : null;

  return (
    <div className="app">
      <header className="top">
        <div className="brand" onClick={() => { setTab('home'); setOpenMember(null); }}>
          <Logo />
          <span>{APP_NAME}</span>
        </div>
        <div className="who">
          <span className="role">{me.role === 'admin' ? 'Admin' : 'Leader'}</span>
        </div>
      </header>

      <main className="content">
        {!loaded ? (
          <Splash text="Loading members…" inline />
        ) : loadErr ? (
          <div className="card err-card">
            <p>Could not load data: {loadErr}</p>
            <button className="btn" onClick={reload}>Try again</button>
          </div>
        ) : current ? (
          <MemberDetail
            member={current}
            insight={insights.find((i) => i.member.id === current.id)}
            days={days}
            onBack={() => setOpenMember(null)}
            onSaved={(m) => { upsertMember(m); flash('Saved'); }}
            onDeleted={(id) => { removeMember(id); setOpenMember(null); flash('Member deleted'); }}
          />
        ) : tab === 'home' ? (
          <Home insights={insights} members={members} days={days} me={me} go={setTab} open={setOpenMember} onMember={upsertMember} flash={flash} />
        ) : tab === 'members' ? (
          <Members insights={insights} open={setOpenMember} onAdded={(m) => { upsertMember(m); flash('Member added'); }} />
        ) : tab === 'checkin' ? (
          <CheckIn members={members} days={days} onDay={upsertDay} onMember={upsertMember} flash={flash} />
        ) : tab === 'scan' ? (
          <Scan onSaved={(m) => { upsertMember(m); flash('Member saved from form'); }} />
        ) : (
          <More me={me} members={members} days={days} onSignOut={onSignOut} flash={flash} />
        )}
      </main>

      {toast && <div className="toast">{toast}</div>}

      <nav className="tabs">
        {([
          ['home', 'Home', '⌂'],
          ['members', 'Members', '☰'],
          ['checkin', 'Check-in', '✓'],
          ['scan', 'Scan form', '⎙'],
          ['more', 'More', '⋯'],
        ] as Array<[Tab, string, string]>).map(([key, label, icon]) => (
          <button
            key={key}
            className={tab === key && !openMember ? 'on' : ''}
            onClick={() => { setTab(key); setOpenMember(null); }}
          >
            <span className="ico">{icon}</span>
            <span>{label}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}

/* ---------------- Home: alerts + stats ---------------- */

function Home(props: {
  insights: Insight[];
  members: Member[];
  days: Day[];
  me: Me;
  go: (t: Tab) => void;
  open: (id: string) => void;
  onMember: (m: Member) => void;
  flash: (t: string) => void;
}) {
  const { insights, members, days, me, go, open, onMember, flash } = props;
  const [wa, setWa] = useState<Member | null>(null);
  const alerts = insights.filter((i) => i.alert).sort((a, b) => b.consecutiveMissed - a.consecutiveMissed);
  const sessions = sessionDates(days);
  const counts: Record<Standing, number> = { new: 0, regular: 0, drifting: 0, inactive: 0 };
  insights.forEach((i) => counts[i.standing]++);
  const month = todayISO().slice(0, 7);
  const newThisMonth = members.filter((m) => (m.joinDate || '').slice(0, 7) === month).length;
  const trend = sessions.slice(0, 10).reverse().map((d) => ({
    date: d,
    n: days.find((x) => x.date === d)?.present.length || 0,
  }));
  const max = Math.max(1, ...trend.map((t) => t.n));

  if (members.length === 0) {
    return (
      <div className="stack">
        <div className="card hero">
          <h2>Welcome to {APP_NAME}</h2>
          <p>No members yet. Here is how to get started:</p>
          <ol className="steps">
            {me.role === 'admin' && (
              <li><b>Add your leaders</b> under More → Leaders, using the email each leader signs in with.</li>
            )}
            <li><b>Scan membership forms</b>: take a photo of each paper form and check the details it reads.</li>
            <li><b>Or add members by hand</b> on the Members tab.</li>
            <li><b>Every Sunday</b>, open Check-in and tap who came. Follow-up alerts start after 2 Sundays.</li>
          </ol>
          <div className="row">
            <button className="btn gold" onClick={() => go('scan')}>Scan a form</button>
            <button className="btn" onClick={() => go('members')}>Add a member</button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="stack">
      <section className="card">
        <div className="card-head">
          <h2>Follow up</h2>
          <span className="pill gold-pill">{alerts.length}</span>
        </div>
        {sessions.length < 2 ? (
          <p className="muted">Alerts appear once you have checked in at least 2 Sundays.</p>
        ) : alerts.length === 0 ? (
          <p className="muted">Nobody needs a follow-up right now. 🙌</p>
        ) : (
          <ul className="list">
            {alerts.map((i) => (
              <li key={i.member.id} className="alert-row">
                <div className="grow" onClick={() => open(i.member.id)}>
                  <div className="name">{i.member.fullName}</div>
                  <div className="small warn">{i.reason}</div>
                  <div className="small muted">Last seen: {i.lastSeen ? fmtDate(i.lastSeen) : 'not yet checked in'}</div>
                </div>
                <button className="btn wa" onClick={() => setWa(i.member)}>WhatsApp</button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="grid3">
        <Stat label="Members" value={members.length} />
        <Stat label="Last Sunday" value={trend.length ? trend[trend.length - 1].n : '–'} />
        <Stat label="New this month" value={newThisMonth} />
      </section>

      <section className="card">
        <h2>Who is coming</h2>
        <div className="standing">
          <Badge kind="regular" n={counts.regular} label="Regular" />
          <Badge kind="drifting" n={counts.drifting} label="Drifting" />
          <Badge kind="inactive" n={counts.inactive} label="Inactive" />
          <Badge kind="new" n={counts.new} label="New" />
        </div>
        <p className="small muted">
          Regular: came to half or more of their last 8 Sundays. Inactive: missed 4+ in a row. New: fewer than 2 Sundays since joining.
        </p>
      </section>

      <section className="card">
        <h2>Weekly headcount</h2>
        {trend.length === 0 ? (
          <p className="muted">No check-ins yet.</p>
        ) : (
          <div className="bars">
            {trend.map((t) => (
              <div className="bar" key={t.date} title={fmtDate(t.date) + ': ' + t.n}>
                <span className="bar-n">{t.n}</span>
                <div className="bar-fill" style={{ height: Math.max(4, (t.n / max) * 110) + 'px' }} />
                <span className="bar-d">{t.date.slice(8)}/{t.date.slice(5, 7)}</span>
              </div>
            ))}
          </div>
        )}
      </section>

      {wa && (
        <WhatsAppSheet
          member={wa}
          onClose={() => setWa(null)}
          onFollowed={(m) => { onMember(m); setWa(null); flash('Marked as followed up'); }}
        />
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="stat">
      <div className="stat-v">{value}</div>
      <div className="stat-l">{label}</div>
    </div>
  );
}

function Badge({ kind, n, label }: { kind: Standing; n: number; label: string }) {
  return (
    <div className={'badge b-' + kind}>
      <b>{n}</b>
      <span>{label}</span>
    </div>
  );
}

/* ---------------- WhatsApp + follow-up ---------------- */

function WhatsAppSheet({ member, onClose, onFollowed }: { member: Member; onClose: () => void; onFollowed: (m: Member) => void }) {
  const first = member.fullName.split(' ')[0];
  const [to, setTo] = useState<'member' | 'guardian'>(member.phone ? 'member' : 'guardian');
  const [text, setText] = useState(
    'Hi ' + first + ', we missed you at VYG youth on Sunday! We hope you are doing well. We would love to see you this Sunday. God bless 🙏'
  );
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const number = waNumber(to === 'member' ? member.phone : member.guardianPhone);

  const openWa = () => {
    if (!number) return;
    window.open('https://wa.me/' + number + '?text=' + encodeURIComponent(text), '_blank', 'noopener');
  };
  const mark = async () => {
    setBusy(true);
    setErr('');
    try {
      const res = await api.post('/api/members/' + member.id + '/followup', { note: note || 'Sent WhatsApp message' });
      onFollowed(res.data.member as Member);
    } catch (e) {
      setErr(errMsg(e));
      setBusy(false);
    }
  };

  return (
    <Sheet title={'Follow up ' + member.fullName} onClose={onClose}>
      <div className="seg">
        <button className={to === 'member' ? 'on' : ''} onClick={() => setTo('member')} disabled={!member.phone}>
          Member {member.phone ? '' : '(no number)'}
        </button>
        <button className={to === 'guardian' ? 'on' : ''} onClick={() => setTo('guardian')} disabled={!member.guardianPhone}>
          Parent/guardian {member.guardianPhone ? '' : '(no number)'}
        </button>
      </div>
      <label>Message (edit before sending)</label>
      <textarea rows={5} value={text} onChange={(e) => setText(e.target.value)} />
      {number ? (
        <button className="btn wa wide" onClick={openWa}>Open WhatsApp (+{number})</button>
      ) : (
        <p className="warn">No phone number saved. Add one on the member page.</p>
      )}
      <p className="small muted">WhatsApp opens with your message. You press send yourself; {APP_NAME} never sends messages.</p>
      <hr />
      <label>Follow-up note (optional)</label>
      <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Called mum, he was sick" />
      <button className="btn gold wide" onClick={mark} disabled={busy}>{busy ? 'Saving…' : 'Mark as followed up'}</button>
      {err && <p className="err">{err}</p>}
    </Sheet>
  );
}

/* ---------------- Members ---------------- */

const STANDING_LABEL: Record<Standing, string> = { new: 'New', regular: 'Regular', drifting: 'Drifting', inactive: 'Inactive' };

function Members({ insights, open, onAdded }: { insights: Insight[]; open: (id: string) => void; onAdded: (m: Member) => void }) {
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<'all' | Standing>('all');
  const [adding, setAdding] = useState(false);
  const shown = insights
    .filter((i) => filter === 'all' || i.standing === filter)
    .filter((i) => {
      const s = q.trim().toLowerCase();
      if (!s) return true;
      const m = i.member;
      return [m.fullName, m.phone, m.guardianName, m.address].some((v) => (v || '').toLowerCase().includes(s));
    });

  if (adding) {
    return (
      <MemberForm
        title="Add member"
        initial={{}}
        source="manual"
        onCancel={() => setAdding(false)}
        onSaved={(m) => { onAdded(m); setAdding(false); }}
      />
    );
  }

  return (
    <div className="stack">
      <div className="row space">
        <h2 className="h-inline">Members ({insights.length})</h2>
        <button className="btn gold" onClick={() => setAdding(true)}>+ Add</button>
      </div>
      <input className="search" placeholder="Search name, phone, parent, area…" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="chips">
        {(['all', 'regular', 'drifting', 'inactive', 'new'] as const).map((f) => (
          <button key={f} className={filter === f ? 'chip on' : 'chip'} onClick={() => setFilter(f)}>
            {f === 'all' ? 'All' : STANDING_LABEL[f]}
          </button>
        ))}
      </div>
      {shown.length === 0 ? (
        <p className="muted center">{insights.length === 0 ? 'No members yet. Add one or scan a form.' : 'No matches.'}</p>
      ) : (
        <ul className="list card">
          {shown.map((i) => (
            <li key={i.member.id} onClick={() => open(i.member.id)} className="tap">
              <div className="avatar">{initials(i.member.fullName)}</div>
              <div className="grow">
                <div className="name">{i.member.fullName}</div>
                <div className="small muted">
                  {[ageText(i.member.dob), i.member.phone, i.member.status === 'visitor' ? 'Visitor' : ''].filter(Boolean).join(' · ')}
                </div>
              </div>
              <span className={'tag t-' + i.standing}>{STANDING_LABEL[i.standing]}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]!.toUpperCase()).join('');
}
function ageText(dob?: string): string {
  const a = ageFrom(dob);
  return a == null ? '' : a + ' yrs';
}

function MemberDetail(props: {
  member: Member;
  insight?: Insight;
  days: Day[];
  onBack: () => void;
  onSaved: (m: Member) => void;
  onDeleted: (id: string) => void;
}) {
  const { member, insight, days, onBack, onSaved, onDeleted } = props;
  const [editing, setEditing] = useState(false);
  const [wa, setWa] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  if (editing) {
    return (
      <MemberForm
        title="Edit member"
        initial={member}
        memberId={member.id}
        onCancel={() => setEditing(false)}
        onSaved={(m) => { onSaved(m); setEditing(false); }}
      />
    );
  }

  const openFile = async (f: FileRef) => {
    try {
      const res = await api.get('/api/files/url', { params: { path: f.path } });
      if (res.data.url) window.open(res.data.url, '_blank', 'noopener');
    } catch (e) {
      setErr(errMsg(e));
    }
  };
  const del = async () => {
    if (!window.confirm('Delete ' + member.fullName + ' and their attached forms? This cannot be undone.')) return;
    setBusy(true);
    try {
      await api.delete('/api/members/' + member.id);
      onDeleted(member.id);
    } catch (e) {
      setErr(errMsg(e));
      setBusy(false);
    }
  };

  const history = sessionDates(days).filter((d) => d >= (member.joinDate || '0000')).slice(0, 12);
  const present = new Set(days.filter((d) => d.present.includes(member.id)).map((d) => d.date));

  return (
    <div className="stack">
      <button className="back" onClick={onBack}>← Back</button>
      <div className="card">
        <div className="row">
          <div className="avatar big">{initials(member.fullName)}</div>
          <div className="grow">
            <h2 className="h-inline">{member.fullName}</h2>
            {insight && <div><span className={'tag t-' + insight.standing}>{STANDING_LABEL[insight.standing]}</span>{insight.reason && <span className="small warn"> · {insight.reason}</span>}</div>}
          </div>
        </div>
        <dl className="facts">
          <Fact k="Phone / WhatsApp" v={member.phone} />
          <Fact k="Date of birth" v={member.dob ? fmtDate(member.dob) + (ageText(member.dob) ? ' (' + ageText(member.dob) + ')' : '') : ''} />
          <Fact k="Gender" v={member.gender} />
          <Fact k="Parent / guardian" v={member.guardianName} />
          <Fact k="Guardian phone" v={member.guardianPhone} />
          <Fact k="Address / area" v={member.address} />
          <Fact k="Joined" v={fmtDate(member.joinDate)} />
          <Fact k="Usually comes" v={patternLabel(member.pattern)} />
          <Fact k="Status" v={member.status === 'visitor' ? 'Visitor' : member.status === 'inactive' ? 'Inactive (no alerts)' : 'Active'} />
          <Fact k="Notes" v={member.notes} />
        </dl>
        <div className="row wrap">
          <button className="btn gold" onClick={() => setEditing(true)}>Edit</button>
          <button className="btn wa" onClick={() => setWa(true)}>WhatsApp</button>
        </div>
      </div>

      <div className="card">
        <h3>Membership forms</h3>
        {(member.files || []).length === 0 ? (
          <p className="muted small">No form attached.</p>
        ) : (
          <ul className="files">
            {(member.files || []).map((f) => (
              <li key={f.path}><button className="link" onClick={() => openFile(f)}>📄 {f.name}</button></li>
            ))}
          </ul>
        )}
      </div>

      <div className="card">
        <h3>Recent Sundays</h3>
        {history.length === 0 ? (
          <p className="muted small">No check-ins since joining.</p>
        ) : (
          <div className="dots">
            {history.slice().reverse().map((d) => (
              <span key={d} className={present.has(d) ? 'dot yes' : 'dot no'} title={fmtDate(d)}>
                {d.slice(8)}/{d.slice(5, 7)}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <h3>Follow-ups</h3>
        {(member.followUps || []).length === 0 ? (
          <p className="muted small">None yet.</p>
        ) : (
          <ul className="list">
            {(member.followUps || []).slice().reverse().map((f, i) => (
              <li key={i}>
                <div className="grow">
                  <div className="small"><b>{fmtDate(f.at)}</b> · {f.by}</div>
                  <div>{f.note}</div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <button className="btn danger" onClick={del} disabled={busy}>Delete member</button>
      {err && <p className="err">{err}</p>}
      {wa && <WhatsAppSheet member={member} onClose={() => setWa(false)} onFollowed={(m) => { onSaved(m); setWa(false); }} />}
    </div>
  );
}

function Fact({ k, v }: { k: string; v?: string }) {
  if (!v) return null;
  return (
    <>
      <dt>{k}</dt>
      <dd>{v}</dd>
    </>
  );
}

/* ---------------- Member form (add / edit / review scan) ---------------- */

type FormValues = Partial<Member>;

function MemberForm(props: {
  title: string;
  initial: FormValues;
  memberId?: string;
  source?: string;
  banner?: ReactNode;
  onCancel: () => void;
  onSaved: (m: Member) => void;
}) {
  const { title, initial, memberId, source, banner, onCancel, onSaved } = props;
  const [v, setV] = useState<FormValues>({
    pattern: 'unknown',
    status: 'active',
    joinDate: todayISO(),
    files: [],
    ...initial,
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [uploading, setUploading] = useState(false);
  const set = (k: keyof Member) => (e: { target: { value: string } }) => setV((p) => ({ ...p, [k]: e.target.value }));

  const attach = async (fl: FileList | null) => {
    if (!fl || !fl.length) return;
    setUploading(true);
    setErr('');
    try {
      const added: FileRef[] = [];
      for (const f of Array.from(fl)) {
        added.push(await uploadOriginal(f));
      }
      setV((p) => ({ ...p, files: [...(p.files || []), ...added] }));
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setUploading(false);
    }
  };

  const save = async () => {
    if (!v.fullName || !v.fullName.trim()) {
      setErr('Name is required');
      return;
    }
    setBusy(true);
    setErr('');
    try {
      const payload = {
        fullName: v.fullName,
        phone: v.phone || '',
        dob: v.dob || '',
        gender: v.gender || '',
        guardianName: v.guardianName || '',
        guardianPhone: v.guardianPhone || '',
        address: v.address || '',
        joinDate: v.joinDate || '',
        pattern: v.pattern || 'unknown',
        status: v.status || 'active',
        notes: v.notes || '',
        files: v.files || [],
        source,
      };
      const res = memberId ? await api.put('/api/members/' + memberId, payload) : await api.post('/api/members', payload);
      onSaved(res.data.member as Member);
    } catch (e) {
      setErr(errMsg(e));
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <button className="back" onClick={onCancel}>← Cancel</button>
      <div className="card form">
        <h2>{title}</h2>
        {banner}
        <label>Full name *</label>
        <input value={v.fullName || ''} onChange={set('fullName')} />
        <label>Phone / WhatsApp</label>
        <input inputMode="tel" value={v.phone || ''} onChange={set('phone')} placeholder="e.g. 0777 123 456" />
        <div className="two">
          <div>
            <label>Date of birth</label>
            <input type="date" value={v.dob || ''} onChange={set('dob')} />
          </div>
          <div>
            <label>Gender</label>
            <select value={v.gender || ''} onChange={set('gender')}>
              <option value="">–</option>
              <option>Male</option>
              <option>Female</option>
            </select>
          </div>
        </div>
        <label>Parent / guardian name</label>
        <input value={v.guardianName || ''} onChange={set('guardianName')} />
        <label>Parent / guardian phone</label>
        <input inputMode="tel" value={v.guardianPhone || ''} onChange={set('guardianPhone')} />
        <label>Address / area</label>
        <input value={v.address || ''} onChange={set('address')} />
        <div className="two">
          <div>
            <label>Join date</label>
            <input type="date" value={v.joinDate || ''} onChange={set('joinDate')} />
          </div>
          <div>
            <label>Status</label>
            <select value={v.status || 'active'} onChange={set('status')}>
              <option value="active">Active</option>
              <option value="visitor">Visitor</option>
              <option value="inactive">Inactive (no alerts)</option>
            </select>
          </div>
        </div>
        <label>Usually comes</label>
        <select value={v.pattern || 'unknown'} onChange={set('pattern')}>
          {PATTERNS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
        </select>
        <label>Notes</label>
        <textarea rows={3} value={v.notes || ''} onChange={set('notes')} />

        <label>Membership form files</label>
        <ul className="files">
          {(v.files || []).map((f) => (
            <li key={f.path}>
              📄 {f.name}{' '}
              <button className="link" onClick={() => setV((p) => ({ ...p, files: (p.files || []).filter((x) => x.path !== f.path) }))}>remove</button>
            </li>
          ))}
        </ul>
        <label className="btn file-btn">
          {uploading ? 'Uploading…' : '+ Attach photo or PDF'}
          <input type="file" accept="image/*,application/pdf" multiple hidden onChange={(e) => attach(e.target.files)} />
        </label>

        {err && <p className="err">{err}</p>}
        <button className="btn gold wide" onClick={save} disabled={busy || uploading}>{busy ? 'Saving…' : 'Save member'}</button>
      </div>
    </div>
  );
}

async function uploadOriginal(f: File | Blob, name?: string): Promise<FileRef> {
  const fileName = name || (f instanceof File ? f.name : 'form.jpg');
  return uploadForm(f, fileName);
}

/* ---------------- Check-in ---------------- */

function CheckIn(props: { members: Member[]; days: Day[]; onDay: (d: Day) => void; onMember: (m: Member) => void; flash: (t: string) => void }) {
  const { members, days, onDay, onMember, flash } = props;
  const [date, setDate] = useState(todayISO());
  const [present, setPresent] = useState<Set<string>>(new Set());
  const [dirty, setDirty] = useState(false);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [quick, setQuick] = useState(false);

  useEffect(() => {
    const d = days.find((x) => x.date === date);
    setPresent(new Set(d ? d.present : []));
    setDirty(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date]);

  const toggle = (id: string) => {
    setPresent((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
    setDirty(true);
  };

  const save = async (set?: Set<string>) => {
    setBusy(true);
    setErr('');
    try {
      const res = await api.put('/api/attendance/' + date, { present: Array.from(set || present) });
      onDay(res.data.day as Day);
      setDirty(false);
      flash('Check-in saved: ' + (set || present).size + ' present');
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const s = q.trim().toLowerCase();
  const shown = members.filter((m) => !s || m.fullName.toLowerCase().includes(s) || (m.phone || '').includes(s));
  const isSunday = new Date(date + 'T12:00:00').getDay() === 0;

  return (
    <div className="stack pad-bottom">
      <div className="card">
        <div className="row space">
          <h2 className="h-inline">Sunday check-in</h2>
          <span className="pill gold-pill">{present.size} here</span>
        </div>
        <label>Date</label>
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        {!isSunday && <p className="small muted">Note: this date is not a Sunday.</p>}
      </div>
      <input className="search" placeholder="Quick search…" value={q} onChange={(e) => setQ(e.target.value)} />
      <button className="btn" onClick={() => setQuick(true)}>+ Visitor or new member</button>
      {members.length === 0 ? (
        <p className="muted center">No members yet. Add a visitor above or scan forms first.</p>
      ) : (
        <ul className="list card">
          {shown.map((m) => {
            const on = present.has(m.id);
            return (
              <li key={m.id} className={'tap check ' + (on ? 'is-on' : '')} onClick={() => toggle(m.id)}>
                <span className="box">{on ? '✓' : ''}</span>
                <div className="grow">
                  <div className="name">{m.fullName}</div>
                  {m.status === 'visitor' && <div className="small muted">Visitor</div>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {err && <p className="err">{err}</p>}
      <div className="savebar">
        <button className="btn gold wide" onClick={() => save()} disabled={busy || (!dirty && present.size === 0)}>
          {busy ? 'Saving…' : dirty ? 'Save check-in (' + present.size + ')' : 'Saved ✓'}
        </button>
      </div>
      {quick && (
        <QuickAdd
          date={date}
          onClose={() => setQuick(false)}
          onAdded={(m) => {
            onMember(m);
            const n = new Set(present);
            n.add(m.id);
            setPresent(n);
            setQuick(false);
            save(n);
          }}
        />
      )}
    </div>
  );
}

function QuickAdd({ date, onClose, onAdded }: { date: string; onClose: () => void; onAdded: (m: Member) => void }) {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [status, setStatus] = useState('visitor');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const add = async () => {
    if (!name.trim()) {
      setErr('Name is required');
      return;
    }
    setBusy(true);
    try {
      const res = await api.post('/api/members', { fullName: name, phone, status, joinDate: date, source: 'checkin' });
      onAdded(res.data.member as Member);
    } catch (e) {
      setErr(errMsg(e));
      setBusy(false);
    }
  };
  return (
    <Sheet title="Add on the spot" onClose={onClose}>
      <label>Name *</label>
      <input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
      <label>Phone / WhatsApp</label>
      <input inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
      <div className="seg">
        <button className={status === 'visitor' ? 'on' : ''} onClick={() => setStatus('visitor')}>Visitor</button>
        <button className={status === 'active' ? 'on' : ''} onClick={() => setStatus('active')}>New member</button>
      </div>
      <p className="small muted">They are marked present and saved. Fill in the rest later on their member page.</p>
      {err && <p className="err">{err}</p>}
      <button className="btn gold wide" onClick={add} disabled={busy}>{busy ? 'Adding…' : 'Add and mark present'}</button>
    </Sheet>
  );
}

/* ---------------- Scan forms ---------------- */

type ScanItem = {
  key: string;
  name: string;
  status: 'waiting' | 'reading' | 'ready' | 'error' | 'saved';
  file: File;
  fields?: Record<string, string>;
  fileRef?: FileRef;
  error?: string;
  mode?: 'smart' | 'phone';
};

function Scan({ onSaved }: { onSaved: (m: Member) => void }) {
  const [items, setItems] = useState<ScanItem[]>([]);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [phoneOnly, setPhoneOnly] = useState(() => localStorage.getItem('vyg-phone-only') === '1');
  const phoneOnlyRef = useRef(phoneOnly);
  phoneOnlyRef.current = phoneOnly;
  const running = useRef(false);

  const patch = (key: string, p: Partial<ScanItem>) => setItems((prev) => prev.map((x) => (x.key === key ? { ...x, ...p } : x)));

  const add = (fl: FileList | null) => {
    if (!fl) return;
    const next: ScanItem[] = Array.from(fl).slice(0, 20).map((f, i) => ({
      key: Date.now() + '-' + i + '-' + f.name,
      name: f.name || 'photo.jpg',
      status: 'waiting',
      file: f,
    }));
    setItems((prev) => [...prev, ...next]);
  };

  useEffect(() => {
    if (running.current) return;
    const nextItem = items.find((x) => x.status === 'waiting');
    if (!nextItem) return;
    running.current = true;
    (async () => {
      patch(nextItem.key, { status: 'reading' });
      try {
        const f = nextItem.file;
        const isPdf = f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
        let blobs: Blob[] = [f];
        if (isPdf) {
          blobs = await pdfToImages(f, 2);
          if (!blobs.length) throw new Error('Could not read this PDF');
        } else if (!f.type.startsWith('image/')) {
          throw new Error('Please use a photo or a PDF');
        }
        const images: PreparedImage[] = [];
        for (const b of blobs) {
          images.push(await image.resizeIfNeeded(b));
        }
        const scan = await scanForm(images, phoneOnlyRef.current);
        const fileRef = await uploadOriginal(f, nextItem.name);
        const raw = (scan.fields || {}) as Record<string, unknown>;
        const fields: Record<string, string> = {};
        Object.entries(raw).forEach(([k, val]) => {
          if (val != null && String(val).trim()) fields[k] = String(val).trim();
        });
        patch(nextItem.key, { status: 'ready', fields, fileRef, mode: scan.mode });
      } catch (e) {
        patch(nextItem.key, { status: 'error', error: errMsg(e) });
      } finally {
        running.current = false;
        setItems((prev) => [...prev]);
      }
    })();
  }, [items]);

  const discard = async (it: ScanItem) => {
    if (it.fileRef) {
      try {
        await api.post('/api/files/delete', { path: it.fileRef.path });
      } catch {
        // ignore
      }
    }
    setItems((prev) => prev.filter((x) => x.key !== it.key));
  };

  const current = items.find((x) => x.key === reviewing);
  if (current && current.fields) {
    const f = current.fields;
    const dob = /^\d{4}-\d{2}-\d{2}$/.test(f.dob || '') ? f.dob : '';
    const joinDate = /^\d{4}-\d{2}-\d{2}$/.test(f.joinDate || '') ? f.joinDate : todayISO();
    let notes = f.notes || '';
    if (!dob && f.dob) notes = ('Date of birth on form: ' + f.dob + '\n' + notes).trim();
    if (f.age) notes = (notes + '\nAge on form: ' + f.age).trim();
    const gender = /^m/i.test(f.gender || '') ? 'Male' : /^f/i.test(f.gender || '') ? 'Female' : '';
    return (
      <MemberForm
        title="Check the scanned details"
        source="scan"
        initial={{
          fullName: f.fullName || '',
          phone: f.phone || '',
          dob,
          gender,
          guardianName: f.guardianName || '',
          guardianPhone: f.guardianPhone || '',
          address: f.address || '',
          joinDate,
          notes,
          files: current.fileRef ? [current.fileRef] : [],
        }}
        banner={
          <div className="notice">
            Read from <b>{current.name}</b>{current.mode === 'phone' ? ' on this phone' : ''}. Check every field against the paper form before saving.
            {current.mode === 'phone' && <div className="small">Phone-only reading works best on printed forms with labels like "Name:". Handwriting is often missed.</div>}
            {f.unreadable && <div className="warn">Hard to read: {f.unreadable}</div>}
          </div>
        }
        onCancel={() => setReviewing(null)}
        onSaved={(m) => {
          patch(current.key, { status: 'saved' });
          setReviewing(null);
          onSaved(m);
        }}
      />
    );
  }

  return (
    <div className="stack">
      <div className="card">
        <h2>Scan membership forms</h2>
        <p className="muted">Take a clear photo of each paper form (flat, good light, whole page), or upload photos or PDFs. You can pick several at once.</p>
        <div className="row wrap">
          <label className="btn gold file-btn">
            📷 Take photo
            <input type="file" accept="image/*" capture="environment" hidden onChange={(e) => { add(e.target.files); e.target.value = ''; }} />
          </label>
          <label className="btn file-btn">
            Upload files
            <input type="file" accept="image/*,application/pdf" multiple hidden onChange={(e) => { add(e.target.files); e.target.value = ''; }} />
          </label>
        </div>
      </div>
      <label className="toggle card">
        <input
          type="checkbox"
          checked={phoneOnly}
          onChange={(e) => {
            setPhoneOnly(e.target.checked);
            localStorage.setItem('vyg-phone-only', e.target.checked ? '1' : '0');
          }}
        />
        <span>
          <b>Read on this phone only</b>
          <br />
          <span className="small muted">More private (nothing is sent to Google) but less accurate, especially with handwriting.</span>
        </span>
      </label>
      {items.length > 0 && (
        <ul className="list card">
          {items.map((it) => (
            <li key={it.key}>
              <div className="grow">
                <div className="name">{it.fields?.fullName || it.name}</div>
                <div className="small muted">
                  {it.status === 'waiting' && 'Waiting…'}
                  {it.status === 'reading' && 'Reading the form…'}
                  {it.status === 'ready' && 'Ready to check'}
                  {it.status === 'saved' && 'Saved ✓'}
                  {it.status === 'error' && <span className="err">{it.error}</span>}
                </div>
              </div>
              {it.status === 'ready' && <button className="btn gold" onClick={() => setReviewing(it.key)}>Review</button>}
              {(it.status === 'ready' || it.status === 'error') && <button className="btn ghost" onClick={() => discard(it)}>✕</button>}
            </li>
          ))}
        </ul>
      )}
      <p className="small muted">
        Smart scanning reads printed and clear handwriting using Google's free Gemini service. It can miss or misread messy writing, so a leader always checks before saving.
      </p>
    </div>
  );
}

/* ---------------- More: timetable, leaders, export ---------------- */

function More({ me, members, days, onSignOut, flash }: { me: Me; members: Member[]; days: Day[]; onSignOut: () => void; flash: (t: string) => void }) {
  const [view, setView] = useState<'menu' | 'timetable' | 'leaders'>('menu');
  if (view === 'timetable') return <TimetableAdmin onBack={() => setView('menu')} flash={flash} />;
  if (view === 'leaders') return <Leaders onBack={() => setView('menu')} flash={flash} />;

  const exportMembers = () => {
    const rows: unknown[][] = [[
      'Name', 'Phone', 'Date of birth', 'Age', 'Gender', 'Guardian', 'Guardian phone', 'Address', 'Join date', 'Usually comes', 'Status', 'Notes', 'Forms attached',
    ]];
    members.forEach((m) => rows.push([
      m.fullName, m.phone, m.dob, ageFrom(m.dob) ?? '', m.gender, m.guardianName, m.guardianPhone, m.address, m.joinDate, patternLabel(m.pattern), m.status, m.notes, (m.files || []).length,
    ]));
    downloadText('vyg-members-' + todayISO() + '.csv', toCSV(rows));
  };
  const exportAttendance = () => {
    const sessions = sessionDates(days).slice().reverse();
    const rows: unknown[][] = [['Name', ...sessions, 'Total']];
    members.forEach((m) => {
      const marks = sessions.map((d) => (days.find((x) => x.date === d)?.present.includes(m.id) ? 1 : 0));
      rows.push([m.fullName, ...marks, marks.reduce((a: number, b) => a + b, 0)]);
    });
    rows.push(['Headcount', ...sessions.map((d) => days.find((x) => x.date === d)?.present.length || 0), '']);
    downloadText('vyg-attendance-' + todayISO() + '.csv', toCSV(rows));
  };

  return (
    <div className="stack">
      <div className="card menu">
        <button onClick={() => setView('timetable')}>📅 Timetable &amp; events</button>
        {me.role === 'admin' && <button onClick={() => setView('leaders')}>👥 Leaders</button>}
        <button onClick={exportMembers}>⬇ Export members (CSV)</button>
        <button onClick={exportAttendance}>⬇ Export attendance (CSV)</button>
      </div>
      <ChangePassword flash={flash} />
      <div className="card">
        <p className="small muted">Signed in as {me.email}</p>
        <button className="btn wide" onClick={onSignOut}>Sign out</button>
      </div>
    </div>
  );
}

function ChangePassword({ flash }: { flash: (t: string) => void }) {
  const [open, setOpen] = useState(false);
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  if (!open) {
    return (
      <div className="card menu">
        <button onClick={() => setOpen(true)}>🔒 Change my password</button>
      </div>
    );
  }
  const save = async () => {
    setErr('');
    if (p1 !== p2) {
      setErr('The two passwords do not match');
      return;
    }
    setBusy(true);
    try {
      await auth.changePassword(p1);
      flash('Password changed');
      setOpen(false);
      setP1('');
      setP2('');
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card form">
      <h3>Change my password</h3>
      <label>New password (8+ characters)</label>
      <input type="password" autoComplete="new-password" value={p1} onChange={(e) => setP1(e.target.value)} />
      <label>Type it again</label>
      <input type="password" autoComplete="new-password" value={p2} onChange={(e) => setP2(e.target.value)} />
      {err && <p className="err">{err}</p>}
      <div className="row">
        <button className="btn gold" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
        <button className="btn ghost" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </div>
  );
}

function TimetableAdmin({ onBack, flash }: { onBack: () => void; flash: (t: string) => void }) {
  const [events, setEvents] = useState<EventItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [edit, setEdit] = useState<Partial<EventItem> | null>(null);
  const [err, setErr] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await api.get('/api/timetable');
      setEvents(res.data.events || []);
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const save = async () => {
    if (!edit) return;
    setErr('');
    try {
      const body = { date: edit.date, time: edit.time || '', title: edit.title || '', details: edit.details || '' };
      if (edit.id) await api.put('/api/events/' + edit.id, body);
      else await api.post('/api/events', body);
      setEdit(null);
      flash('Timetable updated');
      load();
    } catch (e) {
      setErr(errMsg(e));
    }
  };
  const del = async (id: string) => {
    if (!window.confirm('Delete this programme?')) return;
    await api.delete('/api/events/' + id);
    load();
  };
  const share = async () => {
    const link = timetableLink();
    try {
      await navigator.clipboard.writeText(link);
      flash('Timetable link copied');
    } catch {
      window.prompt('Copy this link', link);
    }
  };

  const today = todayISO();
  const upcoming = events.filter((e) => e.date >= today);
  const past = events.filter((e) => e.date < today).reverse().slice(0, 10);

  return (
    <div className="stack">
      <button className="back" onClick={onBack}>← More</button>
      <div className="row space">
        <h2 className="h-inline">Timetable</h2>
        <button className="btn gold" onClick={() => setEdit({ date: today })}>+ Add</button>
      </div>
      <div className="card">
        <p className="small muted">Members can open a read-only timetable. It shows programmes only, no names or numbers.</p>
        <div className="row wrap">
          <button className="btn" onClick={share}>Copy link</button>
          <a className="btn wa" href={'https://wa.me/?text=' + encodeURIComponent('VYG youth timetable: ' + timetableLink())} target="_blank" rel="noopener">Share on WhatsApp</a>
        </div>
      </div>
      {loading ? <p className="muted">Loading…</p> : (
        <>
          {upcoming.length === 0 && <p className="muted center">No upcoming programmes. Add the next Sunday's plan.</p>}
          <ul className="list card">
            {upcoming.map((e) => (
              <li key={e.id}>
                <div className="date-box"><b>{e.date.slice(8)}</b><span>{new Date(e.date + 'T12:00:00').toLocaleDateString(undefined, { month: 'short' })}</span></div>
                <div className="grow">
                  <div className="name">{e.title}</div>
                  <div className="small muted">{[e.time, e.details].filter(Boolean).join(' · ')}</div>
                </div>
                <button className="btn ghost" onClick={() => setEdit(e)}>Edit</button>
                <button className="btn ghost" onClick={() => del(e.id)}>✕</button>
              </li>
            ))}
          </ul>
          {past.length > 0 && (
            <>
              <h3>Past</h3>
              <ul className="list card faded">
                {past.map((e) => (
                  <li key={e.id}>
                    <div className="grow"><div className="name">{e.title}</div><div className="small muted">{fmtDate(e.date)}</div></div>
                    <button className="btn ghost" onClick={() => del(e.id)}>✕</button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
      {err && <p className="err">{err}</p>}
      {edit && (
        <Sheet title={edit.id ? 'Edit programme' : 'New programme'} onClose={() => setEdit(null)}>
          <label>Date</label>
          <input type="date" value={edit.date || ''} onChange={(e) => setEdit({ ...edit, date: e.target.value })} />
          <label>Time (optional)</label>
          <input value={edit.time || ''} onChange={(e) => setEdit({ ...edit, time: e.target.value })} placeholder="e.g. 2:00 PM" />
          <label>Title</label>
          <input value={edit.title || ''} onChange={(e) => setEdit({ ...edit, title: e.target.value })} placeholder="e.g. Youth Bible study" />
          <label>Details</label>
          <textarea rows={3} value={edit.details || ''} onChange={(e) => setEdit({ ...edit, details: e.target.value })} />
          {err && <p className="err">{err}</p>}
          <button className="btn gold wide" onClick={save}>Save</button>
        </Sheet>
      )}
    </div>
  );
}

function newTempPassword(): string {
  const words = ['Grace', 'Faith', 'Hope', 'Light', 'Peace', 'Joy', 'Psalm', 'Zion'];
  const a = new Uint32Array(2);
  crypto.getRandomValues(a);
  return words[a[0]! % words.length] + '-' + String(1000 + (a[1]! % 9000)) + '-vyg';
}

type LeaderRec = { id: string; email: string; name?: string; addedAt?: string };

function Leaders({ onBack, flash }: { onBack: () => void; flash: (t: string) => void }) {
  const [leaders, setLeaders] = useState<LeaderRec[]>([]);
  const [admins, setAdmins] = useState<string[]>([]);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [tempPass, setTempPass] = useState(newTempPassword());
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [lastAdded, setLastAdded] = useState<{ email: string; name: string; pass: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.get('/api/leaders');
      setLeaders(res.data.leaders || []);
      setAdmins(res.data.admins || []);
    } catch (e) {
      setErr(errMsg(e));
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const add = async () => {
    setBusy(true);
    setErr('');
    try {
      await api.post('/api/leaders', { email, name, password: tempPass });
      setLastAdded({ email: email.trim().toLowerCase(), name, pass: tempPass });
      setEmail('');
      setName('');
      setTempPass(newTempPassword());
      flash('Leader added');
      load();
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (l: LeaderRec) => {
    if (!window.confirm('Remove ' + l.email + '? They will lose access.')) return;
    try {
      await api.delete('/api/leaders/' + encodeURIComponent(l.id));
    } catch (e) {
      setErr(errMsg(e));
    }
    load();
  };
  const reset = async (l: LeaderRec) => {
    const pass = newTempPassword();
    if (!window.confirm('Give ' + l.email + ' a new temporary password?')) return;
    try {
      await api.post('/api/leaders/reset', { email: l.email, password: pass });
      setLastAdded({ email: l.email, name: l.name || '', pass });
    } catch (e) {
      setErr(errMsg(e));
    }
  };
  const inviteText = (n: string) =>
    'Hi ' + (n || 'there') + ', you now have leader access to ' + APP_NAME + ' for VYG youth. Open ' + appLink() +
    ' and sign in with the email and temporary password I will give you. Then change your password under More.';

  return (
    <div className="stack">
      <button className="back" onClick={onBack}>← More</button>
      <h2>Leaders</h2>
      <div className="card form">
        <p className="small muted">Enter the leader's email. The app creates their account with the temporary password below. Give them the password in person or by private message, then they change it under More.</p>
        <label>Leader email</label>
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@gmail.com" />
        <label>Name (optional)</label>
        <input value={name} onChange={(e) => setName(e.target.value)} />
        <label>Temporary password</label>
        <input value={tempPass} onChange={(e) => setTempPass(e.target.value)} />
        {err && <p className="err">{err}</p>}
        <button className="btn gold wide" onClick={add} disabled={busy || !email || tempPass.length < 8}>{busy ? 'Adding…' : 'Add leader'}</button>
      </div>
      {lastAdded && (
        <div className="card notice">
          <b>{lastAdded.email}</b> can now sign in with the temporary password <b>{lastAdded.pass}</b>. Tell them privately;
          it is not shown again.
          <div className="row wrap" style={{ marginTop: 8 }}>
            <a className="btn wa" href={'https://wa.me/?text=' + encodeURIComponent(inviteText(lastAdded.name))} target="_blank" rel="noopener">Send app link</a>
            <button className="btn ghost" onClick={() => setLastAdded(null)}>Done</button>
          </div>
        </div>
      )}
      <ul className="list card">
        {admins.map((a) => (
          <li key={a}><div className="grow"><div className="name">{a}</div><div className="small muted">Admin</div></div></li>
        ))}
        {leaders.map((l) => (
          <li key={l.id}>
            <div className="grow">
              <div className="name">{l.name || l.email}</div>
              <div className="small muted">{l.email}</div>
            </div>
            <button className="btn ghost" onClick={() => reset(l)}>New password</button>
            <button className="btn ghost" onClick={() => remove(l)}>✕</button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ---------------- Public timetable ---------------- */

function PublicTimetable() {
  const [events, setEvents] = useState<EventItem[] | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api.get('/api/timetable')
      .then((r) => setEvents(r.data.events || []))
      .catch((e) => setErr(errMsg(e)));
  }, []);
  const today = todayISO();
  const upcoming = (events || []).filter((e) => e.date >= today);
  return (
    <div className="public">
      <header className="pub-head">
        <Logo big />
        <h1>VYG Youth Timetable</h1>
        <p>Upcoming Sunday programmes and events</p>
      </header>
      <main className="pub-list">
        {err && <p className="err">{err}</p>}
        {!events && !err && <p className="muted center">Loading…</p>}
        {events && upcoming.length === 0 && <p className="muted center">No upcoming programmes posted yet. Check back soon.</p>}
        {upcoming.map((e) => (
          <div className="pub-item" key={e.id}>
            <div className="date-box big"><b>{e.date.slice(8)}</b><span>{new Date(e.date + 'T12:00:00').toLocaleDateString(undefined, { month: 'short' })}</span></div>
            <div>
              <div className="name">{e.title}</div>
              <div className="small">{new Date(e.date + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long' })}{e.time ? ' · ' + e.time : ''}</div>
              {e.details && <p className="details">{e.details}</p>}
            </div>
          </div>
        ))}
        <p className="small muted center">See you there! 🙏</p>
      </main>
    </div>
  );
}

/* ---------------- Small UI bits ---------------- */

function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="sheet-bg" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="row space">
          <h3 className="h-inline">{title}</h3>
          <button className="btn ghost" onClick={onClose}>✕</button>
        </div>
        <div className="form">{children}</div>
      </div>
    </div>
  );
}

function Logo({ big }: { big?: boolean }) {
  return (
    <svg className={big ? 'logo big' : 'logo'} viewBox="0 0 40 40" aria-hidden="true">
      <circle cx="20" cy="20" r="19" fill="#0f2147" stroke="#d4a72c" strokeWidth="2" />
      <path d="M20 9v22M13 16h14" stroke="#d4a72c" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

function Splash({ text, inline }: { text: string; inline?: boolean }) {
  return (
    <div className={inline ? 'splash inline' : 'splash'}>
      <Logo big />
      <p>{text}</p>
    </div>
  );
}
