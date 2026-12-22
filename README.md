# Harmony

Audio web application built with Node.js, Express, SQLite (`db/schema.sql`), and a single-file frontend (`public/index.html`), deployed on Render.

- **Live:** https://harmony-hrl9.onrender.com/
- **Repo:** https://github.com/Parfaitkel6/Harmony_

## Highlights
- Amber-and-charcoal UI with Discovery stats, settings view, and playlist management
- Backend upload flow targeting the `harmony_` storage bucket
- Cleaned repository history with no `.env` or local database files tracked

## Structure
- `public/index.html` — Frontend UI, playback controls, and upload client
- `db/schema.sql` — SQLite schema
- `test-db.js` — Local database check script

## Running Locally
Install dependencies and start the server per `package.json` (keep `.env` local and untracked):

```bash
npm install