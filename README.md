# VYG OS

Private member list, membership-form scanning, Sunday check-in, follow-up alerts (WhatsApp links the leader sends),
stats, a public timetable and CSV export for VYG youth leaders. Built with React + Vite on Supabase Free and GitHub Pages.

- `src/App.tsx`: all screens (same look and features as the AppDeploy version)
- `src/backend.ts`: Supabase data layer, auth, uploads, image resizing, scan routing
- `src/ocr.ts`: phone-only form reading (Tesseract.js) with label parsing
- `supabase/schema.sql`: tables, row-level security, private `forms` bucket, keep-alive
- `supabase/functions/scan`: Gemini form reader (key stays server-side)
- `supabase/functions/admin-users`: admin creates/resets/removes leader accounts
- `.github/workflows/*`: Pages deploy and keep-alive; `scripts/setup.sh`: optional manual re-setup

See **SETUP.md** for the exact steps.
