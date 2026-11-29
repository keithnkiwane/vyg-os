// VYG OS form scanner (Supabase Edge Function, Deno).
// Reads a photo of a paper membership form with Google Gemini (free tier key) and
// returns the fields. Only signed-in leaders can call it. The key stays on the server.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { publicKey } from './keys.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

const FIELDS = [
  'fullName', 'phone', 'dob', 'age', 'gender', 'guardianName', 'guardianPhone', 'address', 'joinDate', 'notes', 'unreadable',
];

const SCHEMA = {
  type: 'OBJECT',
  properties: Object.fromEntries(FIELDS.map((f) => [f, { type: 'STRING' }])),
  required: ['fullName'],
};

const PROMPT = `You read paper church youth membership forms.
Copy only what is actually written on the form. Never guess or invent values; use an empty string when a field is blank or unreadable.
Fields:
- fullName: member full name
- phone: member phone / WhatsApp, exactly as written
- dob: date of birth as YYYY-MM-DD when the full date is readable, otherwise copy it as written
- age: age if written
- gender: Male or Female if written
- guardianName, guardianPhone: parent or guardian
- address: address, community or area
- joinDate: date joined or form date as YYYY-MM-DD if written
- notes: other useful written info (school, talents, ministry interest, emergency contact)
- unreadable: comma-separated names of fields that were present but hard to read`;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return reply({ error: 'POST only' }, 405);

  const authHeader = req.headers.get('Authorization') || '';
  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, publicKey(), {
    global: { headers: { Authorization: authHeader } },
  });
  const { data: role, error: roleErr } = await supabase.rpc('my_role');
  if (roleErr || !role) return reply({ error: 'Leaders only' }, 403);

  const key = Deno.env.get('GEMINI_API_KEY');
  if (!key) return reply({ configured: false, error: 'Smart scanning is not set up' }, 501);

  let body: { images?: Array<{ data?: string; mimeType?: string }> };
  try {
    body = await req.json();
  } catch {
    return reply({ error: 'Bad request' }, 400);
  }
  const images = (body.images || [])
    .filter((i) => typeof i.data === 'string' && typeof i.mimeType === 'string')
    .slice(0, 3);
  if (!images.length) return reply({ error: 'No image to scan' }, 400);

  const models = (Deno.env.get('GEMINI_MODEL') || 'gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-flash-lite-latest')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);

  const payload = {
    contents: [
      {
        role: 'user',
        parts: [
          { text: PROMPT },
          ...images.map((i) => ({ inline_data: { mime_type: i.mimeType, data: i.data } })),
        ],
      },
    ],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: SCHEMA },
  };

  let lastStatus = 0;
  for (const model of models) {
    const res = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(payload),
      },
    );
    lastStatus = res.status;
    if (res.status === 404 || res.status === 400) continue; // model name not available, try the next one
    if (res.status === 429) return reply({ error: 'The free scanner limit is reached for now. Try again later or use phone-only reading.' }, 429);
    if (!res.ok) return reply({ error: 'Scan failed (' + res.status + ')' }, 502);
    const out = await res.json();
    const text = out?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text || '').join('') || '{}';
    try {
      const parsed = JSON.parse(text);
      const fields: Record<string, string> = {};
      for (const f of FIELDS) if (parsed[f] != null) fields[f] = String(parsed[f]);
      return reply({ fields, model });
    } catch {
      return reply({ error: 'The scanner gave an unreadable answer. Try a clearer photo.' }, 502);
    }
  }
  return reply({ error: 'No Gemini model available (' + lastStatus + '). Set GEMINI_MODEL.' }, 502);
});
