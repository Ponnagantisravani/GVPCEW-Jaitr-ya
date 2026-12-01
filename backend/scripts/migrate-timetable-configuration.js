import {readFile} from 'node:fs/promises';
import {pool} from '../src/config/db.js';

try {
  await pool.query(await readFile(new URL('../../database/timetable-configuration.sql',import.meta.url),'utf8'));
  console.log('Semester timetable configuration tables are ready.');
} finally {
  await pool.end();
}
