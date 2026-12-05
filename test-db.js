const { Pool } = require('pg');

const pool = new Pool({
    user: 'music_admin',
    host: 'localhost',
    database: 'music_player_db',
    password: 'secure_password_123',
    port: 5432,
});

async function testConnection() {
    try {
        const res = await pool.query('SELECT NOW()');
        console.log('Database connected successfully at:', res.rows[0].now);
    } catch (err) {
        console.error('Database connection error:', err.stack);
    } finally {
        await pool.end();
    }
}

testConnection(); 