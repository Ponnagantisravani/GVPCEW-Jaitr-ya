import pg from "pg";
import { env } from "./env.js";
import {databasePoolOptions,retryConnectionOnce,guardClientErrors} from './databaseConnection.js';
import {instrumentClient} from '../services/performanceMetrics.js';

const { Pool } = pg;
instrumentClient(pg.Client);

if (!env.databaseUrl) {
  throw new Error("DATABASE_URL is missing. Create backend/.env from backend/.env.example before starting the server.");
}

export const pool = new Pool(databasePoolOptions(env.databaseUrl,env.databaseSslMode));
pool.on('connect',client=>guardClientErrors(client,error=>console.error('Database client connection failed:',error.code||error.message)));
const connect=pool.connect.bind(pool);
// Retry only acquisition, before any transaction/query has started. Support
// pg Pool.query's callback form as well as the application's await pool.connect().
pool.connect=function(callback){
 const pending=retryConnectionOnce(()=>connect());
 if(typeof callback==='function'){pending.then(client=>callback(null,client,client.release),error=>callback(error));return;}
 return pending;
};

pool.on('error', error => console.error('Idle database connection failed:', error.code || error.name));

export async function verifyDatabaseConnection() {
  await pool.query("select 1");
}
