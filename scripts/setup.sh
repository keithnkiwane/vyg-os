#!/usr/bin/env bash
# VYG OS one-time Supabase setup. Run by the "Setup Supabase" GitHub Action,
# or by hand on a computer with curl, jq and the Supabase CLI.
#
# Written for Supabase CLI 3.4.0 (not yet run against a live project).
# Needs these environment variables (never commit them):
#   SUPABASE_ACCESS_TOKEN  personal access token from supabase.com/dashboard/account/tokens
#   SUPABASE_PROJECT_REF   the project id, e.g. abcdefghijklmnop (from the project URL)
#   ADMIN_EMAIL            the admin's sign-in email (Keith)
# Optional:
#   GEMINI_API_KEY         free key from aistudio.google.com/apikey (smart form scanning)
#   GEMINI_MODEL           comma-separated model ids to try, if the defaults stop working
#   SITE_URL               the live app address (GitHub Pages URL)
set -euo pipefail
: "${SUPABASE_ACCESS_TOKEN:?missing}"
: "${SUPABASE_PROJECT_REF:?missing}"
: "${ADMIN_EMAIL:?missing (the admin sign-in email)}"
cd "$(dirname "$0")/.."
API="https://api.supabase.com/v1/projects/${SUPABASE_PROJECT_REF}"
AUTH=(-H "Authorization: Bearer ${SUPABASE_ACCESS_TOKEN}" -H "Content-Type: application/json")

echo "1/4 Creating tables, security rules and the private 'forms' bucket…"
sed "s/__ADMIN_EMAIL__/$(printf '%s' "${ADMIN_EMAIL}" | tr 'A-Z' 'a-z' | sed 's/[^a-z0-9@._+-]//g')/g" supabase/schema.sql | jq -Rs '{query: .}' > /tmp/vyg-schema.json
code=$(curl -sS -o /tmp/vyg-out.json -w '%{http_code}' -X POST "${API}/database/query" "${AUTH[@]}" --data @/tmp/vyg-schema.json)
if [ "${code}" -ge 300 ]; then echo "Schema failed (HTTP ${code}):"; cat /tmp/vyg-out.json; exit 1; fi

echo "2/4 Turning off public sign-up (only the admin creates leader accounts)…"
body=$(jq -n --arg site "${SITE_URL:-}" '{disable_signup: true} + (if $site == "" then {} else {site_url: $site} end)')
code=$(curl -sS -o /tmp/vyg-out.json -w '%{http_code}' -X PATCH "${API}/config/auth" "${AUTH[@]}" --data "${body}")
if [ "${code}" -ge 300 ]; then echo "Auth settings failed (HTTP ${code}):"; cat /tmp/vyg-out.json; exit 1; fi

echo "3/4 Deploying Edge Functions (scan, admin-users)…"
supabase functions deploy scan --remote="${SUPABASE_PROJECT_REF}" --use-api --yes
supabase functions deploy admin-users --remote="${SUPABASE_PROJECT_REF}" --use-api --yes

echo "4/4 Scanner key…"
if [ -n "${GEMINI_API_KEY:-}" ]; then
  args=("GEMINI_API_KEY=${GEMINI_API_KEY}")
  [ -n "${GEMINI_MODEL:-}" ] && args+=("GEMINI_MODEL=${GEMINI_MODEL}")
  supabase secrets set "${args[@]}" --remote="${SUPABASE_PROJECT_REF}" --yes >/dev/null
  echo "   Smart scanning is on."
else
  echo "   No GEMINI_API_KEY given: the app will read forms on the phone only (Tesseract)."
fi
echo "Done."
