import {readFile} from 'node:fs/promises';
import {pool} from '../src/config/db.js';

try {
 await pool.query(await readFile(new URL('../../database/timetable-schedule-versions.sql',import.meta.url),'utf8'));
 console.log('Versioned timetable schedule storage is ready.');
} finally { await pool.end(); }
