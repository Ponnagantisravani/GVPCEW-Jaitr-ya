import {readFile} from 'node:fs/promises';
import {pool} from '../src/config/db.js';
const sql=await readFile(new URL('../../database/faculty-directory.sql',import.meta.url),'utf8');
try{await pool.query(sql);console.log('Faculty directory migration applied.');}catch(error){console.error('Faculty directory migration failed:',error.message);process.exitCode=1;}finally{await pool.end();}
