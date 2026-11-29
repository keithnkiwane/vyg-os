// Reads Supabase keys from the Edge Function environment.
// Works with the legacy anon/service_role keys and the newer publishable/secret keys.
function fromJson(name: string): string | undefined {
  const raw = Deno.env.get(name);
  if (!raw) return undefined;
  try {
    const obj = JSON.parse(raw) as Record<string, string>;
    return obj['default'] || Object.values(obj)[0];
  } catch {
    return undefined;
  }
}

export function publicKey(): string {
  const k = Deno.env.get('SUPABASE_ANON_KEY') || fromJson('SUPABASE_PUBLISHABLE_KEYS');
  if (!k) throw new Error('No publishable key in the function environment');
  return k;
}

export function serverKey(): string {
  const k = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || fromJson('SUPABASE_SECRET_KEYS');
  if (!k) throw new Error('No server key in the function environment');
  return k;
}
