// VYG OS leader accounts (Supabase Edge Function, Deno).
// Only the admin can call it. Public sign-up is switched off, so this is the only way
// leader accounts get created. No emails are sent: the admin passes the temporary
// password to the leader personally.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { publicKey, serverKey } from './keys.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return reply({ error: 'POST only' }, 405);

  const url = Deno.env.get('SUPABASE_URL')!;
  const asCaller = createClient(url, publicKey(), {
    global: { headers: { Authorization: req.headers.get('Authorization') || '' } },
  });
  const { data: role } = await asCaller.rpc('my_role');
  if (role !== 'admin') return reply({ error: 'Admin only' }, 403);
  const { data: me } = await asCaller.auth.getUser();
  const adminEmail = (me?.user?.email || '').toLowerCase();

  const svc = createClient(url, serverKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let body: { action?: string; email?: string; name?: string; password?: string };
  try {
    body = await req.json();
  } catch {
    return reply({ error: 'Bad request' }, 400);
  }
  const email = String(body.email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return reply({ error: 'Enter a valid email address' }, 400);

  async function findUser(e: string) {
    for (let page = 1; page <= 10; page++) {
      const { data, error } = await svc.auth.admin.listUsers({ page, perPage: 100 });
      if (error) throw error;
      const hit = data.users.find((u) => (u.email || '').toLowerCase() === e);
      if (hit) return hit;
      if (data.users.length < 100) return null;
    }
    return null;
  }

  try {
    if (body.action === 'create' || body.action === 'reset') {
      const password = String(body.password || '');
      if (password.length < 8) return reply({ error: 'Temporary password must be at least 8 characters' }, 400);
      // The leader row must exist first: a database rule only lets listed emails get accounts.
      if (body.action === 'create') {
        const { error } = await svc.from('leaders').upsert({ email, name: String(body.name || '').slice(0, 120), added_by: adminEmail });
        if (error) throw error;
      }
      const existing = await findUser(email);
      if (existing) {
        const { error } = await svc.auth.admin.updateUserById(existing.id, { password, email_confirm: true });
        if (error) throw error;
      } else {
        const { error } = await svc.auth.admin.createUser({ email, password, email_confirm: true });
        if (error) throw error;
      }
      return reply({ ok: true });
    }
    if (body.action === 'remove') {
      const { data: isAdmin } = await svc.from('admins').select('email').eq('email', email).maybeSingle();
      if (isAdmin) return reply({ error: 'You cannot remove an admin here' }, 400);
      await svc.from('leaders').delete().eq('email', email);
      const existing = await findUser(email);
      if (existing) await svc.auth.admin.deleteUser(existing.id);
      return reply({ ok: true });
    }
    return reply({ error: 'Unknown action' }, 400);
  } catch (e) {
    return reply({ error: (e as Error).message || 'Failed' }, 500);
  }
});
