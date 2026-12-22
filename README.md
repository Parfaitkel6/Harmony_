# Harmony

Audio web application built with Node.js, Express, PostgreSQL (`pg`), Supabase Storage (`harmony_`), and a single-file frontend (`public/index.html`), deployed on Render.

- **Live:** https://harmony-hrl9.onrender.com/
- **Repo:** https://github.com/Parfaitkel6/Harmony_

## Highlights
- Amber-and-charcoal UI with Discovery stats, settings view, and playlist management
- Backend upload flow (`POST /api/tracks`) with SHA-256 deduplication targeting the `harmony_` storage bucket
- Cleaned repository history with no `.env` or local database files tracked

## Structure
- `server.js` — Express API, PostgreSQL schema init, and Supabase Storage upload/delete logic
- `public/index.html` — Frontend UI, playback controls, and upload client
- `db/schema.sql` — Database schema reference
- `test-db.js` — Local database check script

## Running Locally
Install dependencies and start the server per `package.json` (keep `.env` local and untracked):

```bash
npm install
npm start