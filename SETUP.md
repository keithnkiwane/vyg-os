# VYG OS: free setup ($0, no card)

**Stack:** Supabase Free (login, Postgres database, private file storage, Edge Functions) +
GitHub Pages (hosting the app) + GitHub Actions (deploys, keep-alive) + optional Google Gemini free API key (smart form scanning).
If there's no key, forms are read on the phone with Tesseract.js.

## Current state (set up 29 Nov 2026)
- Supabase project **vyg-os**, ref `akvcfqvupbxnvkwlqqhs`, region **eu-west-2 (London)**, Free plan ($0).
  The schema, row-level security, the private `forms` bucket and the `scan` and `admin-users` Edge Functions are all in place.
  A database rule blocks accounts for any email that isn't the admin or a listed leader.
- App: https://keithnkiwane.github.io/vyg-os/ (built by `.github/workflows/deploy.yml` on every push to `main`, served from the `gh-pages` branch).
- Keep-awake: `.github/workflows/keepalive.yml` pings the database every 2 days using only public values.

## What Keith still has to do

### 1. Create your admin login (you choose the password)
1. Open https://supabase.com/dashboard/project/akvcfqvupbxnvkwlqqhs/auth/users
2. **Add user → Create new user**
3. Email: your Gmail address, the one set as admin in the database. Password: one you choose. Tick **Auto Confirm User**. Click **Create user**.
4. Open https://keithnkiwane.github.io/vyg-os/ and sign in.
   To use a different email, it must be added to the `admins` table first (SQL Editor: `insert into admins(email) values ('you@example.com');`).

### 2. Turn off public sign-up (recommended, 3 taps)
Dashboard → **Authentication → Sign In / Providers** → turn off **Allow new users to sign up** → Save.
(Already safe without it: the database refuses accounts for unlisted emails. This just closes the door completely.)

### 3. Add the Gemini key for smart scanning (when you have it)
1. Get a free key at https://aistudio.google.com/apikey (no card).
2. Dashboard → **Edge Functions → Secrets** (https://supabase.com/dashboard/project/akvcfqvupbxnvkwlqqhs/functions/secrets)
   → add a secret named exactly `GEMINI_API_KEY` with the key as its value → Save. Don't paste the key anywhere else.
3. That's it: the next scan uses Gemini. Until then, forms are read on the phone (Tesseract).
   ⚠ **Privacy:** on Google's free tier, the form photos you send may be used by Google to improve its products, and may be seen by human reviewers.
   Leaders can tick "Read on this phone only" for any scan.
   Optional secret `GEMINI_MODEL` (e.g. `gemini-3.5-flash-lite,gemini-3.1-flash-lite`) if Google renames models.

### 4. Add leaders (inside the app)
More → **Leaders** → email (and name). The app creates their account with a temporary password shown once.
Give it to them privately and send the app link. They change it under More → **Change my password**. Forgotten password: **New password** next to their name.

## Free limits that matter here (checked 29 Nov 2026)
| Service | Free allowance | VYG OS use (~70 members) |
|---|---|---|
| Supabase database | 500 MB | a few MB |
| Supabase file storage | 1 GB, 50 MB max per file | ~70–150 form photos ≈ 50–150 MB |
| Supabase egress | 5 GB/month (+5 GB cached) | tiny |
| Supabase auth | 50,000 monthly active users | a handful of leaders |
| Supabase Edge Functions | 500,000 calls/month | a few dozen |
| Supabase projects | 2 active | 1 |
| Supabase pausing | pauses after ~7 days with too little activity | the "Keep Supabase awake" Action pings every 2 days. If paused anyway: Dashboard → Resume (data kept for up to 1 year) |
| Supabase backups | none on Free | export CSVs from More now and then |
| Gemini free tier | Flash-Lite models: 10 requests/min, 500/day (Flash: 5/min, 20/day). Card not required | a few scans a week |
| GitHub Pages + Actions | free for public repos | builds take ~1 min |

No step needs a credit card. Supabase only asks for a card for paid plans. Gemini needs billing only for paid tiers.

## Notes
- Supabase's built-in email can only send to the project team and only 2 emails an hour, so the app **doesn't use email at all**.
  Accounts use email + password, created by the admin. Public sign-up is off, so nobody can register with a leader's email first.
- `GEMINI_MODEL` (optional repo variable) lets you change the model list, e.g. `gemini-3.5-flash-lite,gemini-3.1-flash-lite`, if Google renames models.
- `scripts/setup.sh` can rebuild a fresh project by hand (Supabase CLI + an access token). It isn't needed for the current project.
- To change the database later, edit `supabase/schema.sql` (it's safe to re-run) and run it in the SQL Editor.
