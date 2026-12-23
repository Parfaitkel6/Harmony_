require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const { createClient } = require('@supabase/supabase-js');
const path = require('path');
const multer = require('multer');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 5000;
const STORAGE_BUCKET = 'harmony_';

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// PostgreSQL Database Connection Pool (Supabase Session Pooler via DATABASE_URL or local fallback)
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
    })
  : new Pool({
      user: 'music_admin',
      host: 'localhost',
      database: 'music_db',
      password: 'secure_password_123',
      port: 5432,
    });

// Supabase Storage Client (server-side secret key bypasses RLS for backend uploads/deletes)
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
  console.warn('Warning: SUPABASE_URL or SUPABASE_SECRET_KEY is not set in environment variables.');
}

const supabase = createClient(
  process.env.SUPABASE_URL || '',
  process.env.SUPABASE_SECRET_KEY || ''
);

// Verify DB Connection on Startup
pool.connect((err, client, release) => {
  if (err) {
    console.error('Database connection error:', err.stack);
  } else {
    console.log('Successfully connected to PostgreSQL database');
    release();
  }
});

async function initDatabaseSchema() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS tracks (
        id SERIAL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        artist VARCHAR(255) NOT NULL DEFAULT 'Unknown Artist',
        file_path TEXT NOT NULL,
        artwork_path TEXT,
        file_hash VARCHAR(64) UNIQUE,
        size_bytes BIGINT NOT NULL DEFAULT 0,
        duration DOUBLE PRECISION,
        is_favorite BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await pool.query(`
      ALTER TABLE tracks
      ADD COLUMN IF NOT EXISTS size_bytes BIGINT NOT NULL DEFAULT 0;
    `);

    await pool.query(`
      ALTER TABLE tracks
      ADD COLUMN IF NOT EXISTS duration DOUBLE PRECISION;
    `);

    await pool.query(`
      ALTER TABLE tracks
      ADD COLUMN IF NOT EXISTS is_favorite BOOLEAN NOT NULL DEFAULT FALSE;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS playlists (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL UNIQUE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS playlist_tracks (
        playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
        track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
        position INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (playlist_id, track_id)
      );
    `);

    console.log('Database schema ready (tracks, playlists, playlist_tracks)');
  } catch (err) {
    console.error('Schema initialization error:', err.message);
  }
}

initDatabaseSchema();

// Health check endpoint
app.get('/api/health', async (req, res) => {
  try {
    const result = await pool.query('SELECT NOW()');
    res.json({ status: 'healthy', databaseTime: result.rows[0].now });
  } catch (err) {
    res.status(500).json({ status: 'unhealthy', error: err.message });
  }
});

// Store uploaded files in memory so they can be hashed, inspected, and sent to Supabase Storage
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

function getBufferSha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function uploadToBucket(objectPath, buffer, contentType) {
  const { error } = await supabase.storage
    .from(STORAGE_BUCKET)
    .upload(objectPath, buffer, {
      contentType: contentType || 'application/octet-stream',
      upsert: false,
    });

  if (error) {
    throw new Error(`Supabase Storage upload failed (${objectPath}): ${error.message}`);
  }

  const { data } = supabase.storage.from(STORAGE_BUCKET).getPublicUrl(objectPath);
  return data.publicUrl;
}

// Extract the object key inside harmony_ from a public URL or raw object path
function extractBucketObjectPath(fileUrlOrPath) {
  if (!fileUrlOrPath || typeof fileUrlOrPath !== 'string') {
    return null;
  }

  // Ignore legacy local /uploads/... paths
  if (fileUrlOrPath.startsWith('/uploads/')) {
    return null;
  }

  const publicPrefix = `/storage/v1/object/public/${STORAGE_BUCKET}/`;
  const idx = fileUrlOrPath.indexOf(publicPrefix);
  if (idx !== -1) {
    return decodeURIComponent(fileUrlOrPath.slice(idx + publicPrefix.length).split('?')[0]);
  }

  if (!fileUrlOrPath.startsWith('http://') && !fileUrlOrPath.startsWith('https://')) {
    return fileUrlOrPath.replace(/^\/+/, '');
  }

  return null;
}

// Upload a track (and optional cover/artwork) to Supabase Storage and index in Postgres
app.post(
  '/api/tracks',
  upload.fields([
    { name: 'audio', maxCount: 1 },
    { name: 'cover', maxCount: 1 },
    { name: 'artwork', maxCount: 1 },
  ]),
  async (req, res) => {
    const audioFile = req.files?.audio?.[0];
    const coverUpload = req.files?.cover?.[0] || req.files?.artwork?.[0];

    if (!audioFile || !audioFile.buffer) {
      return res.status(400).json({ error: 'Audio file ("audio") is required.' });
    }

    const uploadedObjects = [];

    try {
      const fileHash = getBufferSha256(audioFile.buffer);
      const sizeBytes = Number(audioFile.size) || audioFile.buffer.length || 0;

      const existing = await pool.query(
        'SELECT * FROM tracks WHERE file_hash = $1 LIMIT 1',
        [fileHash]
      );

      if (existing.rows.length > 0) {
        return res.status(200).json({
          message: 'Duplicate track detected via SHA-256 hash',
          duplicate: true,
          track: existing.rows[0],
        });
      }

      const cleanedFilename = path
        .parse(audioFile.originalname)
        .name.replace(/[_-]+/g, ' ')
        .trim();

      let title = req.body.title?.trim() || cleanedFilename || 'Untitled Track';
      let artist = req.body.artist?.trim() || 'Unknown Artist';
      let artworkBuffer = coverUpload?.buffer || null;
      let artworkMime = coverUpload?.mimetype || null;
      let durationSeconds = null;

      try {
        const { parseBuffer, selectCover } = await import('music-metadata');
        const metadata = await parseBuffer(audioFile.buffer, {
          mimeType: audioFile.mimetype,
          skipCovers: Boolean(artworkBuffer),
        });

        const parsedTitle = metadata.common?.title?.trim();
        const parsedArtist = metadata.common?.artist?.trim();

        title = req.body.title?.trim() || parsedTitle || cleanedFilename || 'Untitled Track';
        artist = req.body.artist?.trim() || parsedArtist || 'Unknown Artist';

        const rawDuration = metadata.format?.duration;
        if (typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0) {
          durationSeconds = Number(rawDuration.toFixed(2));
        }

        if (!artworkBuffer) {
          const cover = selectCover(metadata.common?.picture);
          if (cover && cover.data) {
            artworkBuffer = Buffer.from(cover.data);
            artworkMime = cover.format || 'image/jpeg';
          }
        }
      } catch (metaErr) {
        console.warn('Metadata extraction skipped:', metaErr.message);
      }

      const extMap = {
        'image/jpeg': '.jpg',
        'image/jpg': '.jpg',
        'image/png': '.png',
        'image/webp': '.webp',
        'image/gif': '.gif',
      };

      const audioExt = path.extname(audioFile.originalname).toLowerCase() || '.mp3';
      const uniqueAudioName = `tracks/${Date.now()}-${crypto.randomBytes(6).toString('hex')}${audioExt}`;
      const audioPublicUrl = await uploadToBucket(
        uniqueAudioName,
        audioFile.buffer,
        audioFile.mimetype
      );
      uploadedObjects.push(uniqueAudioName);

      let artworkPublicUrl = null;
      if (artworkBuffer) {
        const normalizedMime = (artworkMime || 'image/jpeg').toLowerCase();
        const artExt =
          extMap[normalizedMime] ||
          path.extname(coverUpload?.originalname || '').toLowerCase() ||
          '.jpg';
        const coverObjectPath = `artwork/${fileHash}${artExt}`;
        artworkPublicUrl = await uploadToBucket(
          coverObjectPath,
          artworkBuffer,
          normalizedMime
        );
        uploadedObjects.push(coverObjectPath);
      }

      const insertSql = `
        INSERT INTO tracks (title, artist, file_path, artwork_path, file_hash, size_bytes, duration)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING *
      `;
      const { rows } = await pool.query(insertSql, [
        title,
        artist,
        audioPublicUrl,
        artworkPublicUrl,
        fileHash,
        sizeBytes,
        durationSeconds,
      ]);

      return res.status(201).json({
        message: 'Track uploaded and indexed',
        duplicate: false,
        track: rows[0],
      });
    } catch (err) {
      if (uploadedObjects.length > 0) {
        await supabase.storage
          .from(STORAGE_BUCKET)
          .remove(uploadedObjects)
          .catch((cleanupErr) => {
            console.warn('Orphan cleanup warning:', cleanupErr.message);
          });
      }
      return res.status(500).json({
        error: 'Track upload failed',
        details: err.message,
      });
    }
  }
);

// Get all tracks
app.get('/api/tracks', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM tracks ORDER BY id DESC');
    return res.json({ tracks: rows });
  } catch (err) {
    return res.status(500).json({
      error: 'Failed to load tracks',
      details: err.message,
    });
  }
});

// Rename a track (update title and/or artist)
app.patch('/api/tracks/:id', async (req, res) => {
  const trackId = Number(req.params.id);
  if (!Number.isInteger(trackId) || trackId <= 0) {
    return res.status(400).json({ error: 'Invalid track ID' });
  }

  try {
    const existingRes = await pool.query('SELECT * FROM tracks WHERE id = $1', [trackId]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Track not found' });
    }

    const current = existingRes.rows[0];
    const title = req.body.title !== undefined ? String(req.body.title).trim() : current.title;
    const artist = req.body.artist !== undefined ? String(req.body.artist).trim() : current.artist;

    if (!title) {
      return res.status(400).json({ error: 'Title cannot be empty' });
    }

    const { rows } = await pool.query(
      'UPDATE tracks SET title = $1, artist = $2 WHERE id = $3 RETURNING *',
      [title, artist || 'Unknown Artist', trackId]
    );

    return res.json({ track: rows[0] });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to rename track', details: err.message });
  }
});

// Toggle favorite status on a track
app.patch('/api/tracks/:id/favorite', async (req, res) => {
  const trackId = Number(req.params.id);
  if (!Number.isInteger(trackId) || trackId <= 0) {
    return res.status(400).json({ error: 'Invalid track ID' });
  }

  try {
    const { rows } = await pool.query(
      'UPDATE tracks SET is_favorite = NOT COALESCE(is_favorite, FALSE) WHERE id = $1 RETURNING *',
      [trackId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Track not found' });
    }
    return res.json({ track: rows[0] });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to toggle favorite', details: err.message });
  }
});

// Delete a track from DB and remove unused files from Supabase Storage
app.delete('/api/tracks/:id', async (req, res) => {
  const trackId = Number(req.params.id);
  if (!Number.isInteger(trackId) || trackId <= 0) {
    return res.status(400).json({ error: 'Invalid track ID' });
  }

  try {
    const delRes = await pool.query(
      'DELETE FROM tracks WHERE id = $1 RETURNING *',
      [trackId]
    );
    if (delRes.rows.length === 0) {
      return res.status(404).json({ error: 'Track not found' });
    }

    const deleted = delRes.rows[0];
    const objectsToRemove = [];

    const audioObjectPath = extractBucketObjectPath(deleted.file_path);
    if (audioObjectPath) {
      const audioStillUsed = await pool.query(
        'SELECT 1 FROM tracks WHERE file_path = $1 LIMIT 1',
        [deleted.file_path]
      );
      if (audioStillUsed.rows.length === 0) {
        objectsToRemove.push(audioObjectPath);
      }
    }

    const artObjectPath = extractBucketObjectPath(deleted.artwork_path);
    if (artObjectPath && deleted.artwork_path) {
      const artStillUsed = await pool.query(
        'SELECT 1 FROM tracks WHERE artwork_path = $1 LIMIT 1',
        [deleted.artwork_path]
      );
      if (artStillUsed.rows.length === 0) {
        objectsToRemove.push(artObjectPath);
      }
    }

    if (objectsToRemove.length > 0) {
      const { error: removeErr } = await supabase.storage
        .from(STORAGE_BUCKET)
        .remove(objectsToRemove);
      if (removeErr) {
        console.warn('Supabase Storage cleanup warning:', removeErr.message);
      }
    }

    return res.json({ deleted: true, track: deleted });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to delete track', details: err.message });
  }
});

// Get all playlists with their ordered track IDs
app.get('/api/playlists', async (req, res) => {
  try {
    const plRes = await pool.query('SELECT * FROM playlists ORDER BY id ASC');
    const ptRes = await pool.query(
      'SELECT playlist_id, track_id, position FROM playlist_tracks ORDER BY position ASC, track_id ASC'
    );

    const map = new Map();
    for (const row of ptRes.rows) {
      if (!map.has(row.playlist_id)) map.set(row.playlist_id, []);
      map.get(row.playlist_id).push(row.track_id);
    }

    const playlists = plRes.rows.map((p) => ({
      ...p,
      track_ids: map.get(p.id) || [],
    }));

    return res.json({ playlists });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load playlists', details: err.message });
  }
});

// Create a playlist (and optionally add an initial trackId)
app.post('/api/playlists', async (req, res) => {
  const name = String(req.body.name || '').trim();
  const initialTrackId = req.body.trackId ? Number(req.body.trackId) : null;

  if (!name) {
    return res.status(400).json({ error: 'Playlist name is required' });
  }

  try {
    const plRes = await pool.query(
      `INSERT INTO playlists (name)
       VALUES ($1)
       ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
       RETURNING *`,
      [name]
    );
    const playlist = plRes.rows[0];

    if (Number.isInteger(initialTrackId) && initialTrackId > 0) {
      await pool.query(
        `INSERT INTO playlist_tracks (playlist_id, track_id, position)
         VALUES ($1, $2, COALESCE((SELECT MAX(position) + 1 FROM playlist_tracks WHERE playlist_id = $1), 0))
         ON CONFLICT (playlist_id, track_id) DO NOTHING`,
        [playlist.id, initialTrackId]
      );
    }

    return res.status(201).json({ playlist });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to create playlist', details: err.message });
  }
});

// Add a track to an existing playlist
app.post('/api/playlists/:id/tracks', async (req, res) => {
  const playlistId = Number(req.params.id);
  const trackId = Number(req.body.trackId);

  if (!Number.isInteger(playlistId) || playlistId <= 0 || !Number.isInteger(trackId) || trackId <= 0) {
    return res.status(400).json({ error: 'Valid playlist ID and track ID are required' });
  }

  try {
    await pool.query(
      `INSERT INTO playlist_tracks (playlist_id, track_id, position)
       VALUES ($1, $2, COALESCE((SELECT MAX(position) + 1 FROM playlist_tracks WHERE playlist_id = $1), 0))
       ON CONFLICT (playlist_id, track_id) DO NOTHING`,
      [playlistId, trackId]
    );
    return res.status(201).json({ added: true, playlistId, trackId });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to add track to playlist', details: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Harmony backend server running on port ${PORT}`);
});