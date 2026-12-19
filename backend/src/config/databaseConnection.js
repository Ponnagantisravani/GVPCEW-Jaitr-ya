import {getSslConfig} from '../utils/dbAdmin.js';

export function databasePoolOptions(databaseUrl,sslMode=''){
 const url=new URL(databaseUrl),neon=url.hostname.endsWith('.neon.tech');
 if(neon&&(!url.hostname.includes('-pooler')||url.searchParams.get('sslmode')!=='require')){
  throw new Error('DATABASE_URL must be the Neon pooled connection string (-pooler host) with sslmode=require. Copy it from the intended Neon branch.');
 }
 const ssl=neon?{rejectUnauthorized:false}:getSslConfig(databaseUrl,sslMode);
 // pg-connection-string otherwise replaces the explicit SSL object. Keep the
 // original environment URI intact; only sanitize the copy passed to pg.
 if(ssl)for(const key of ['sslmode','sslcert','sslkey','sslrootcert'])url.searchParams.delete(key);
 return {connectionString:url.toString(),ssl,connectionTimeoutMillis:15000,query_timeout:30000,max:10,application_name:'gvpcew-campus-portal'};
}

export function isConnectionError(error){
 return ['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EHOSTUNREACH','EAI_AGAIN','ENETUNREACH','08000','08001','08003','08006','57P01','57P02','57P03'].includes(error?.code)
  ||/^(Connection terminated|Connection terminated unexpectedly|Connection terminated due to connection timeout|timeout exceeded when trying to connect|Client has encountered a connection error)/i.test(error?.message||'');
}
export async function retryConnectionOnce(connect,wait=()=>new Promise(resolve=>setTimeout(resolve,500))){
 try{return await connect();}catch(error){if(!isConnectionError(error))throw error;await wait();return connect();}
}
export function guardClientErrors(client,onError){
 // pg removes its idle error listener when a client is checked out. Keep an
 // application listener for disconnects between transaction queries. Query
 // promises still reject normally; this guard never releases or replays work.
 if(client.campusErrorGuard)return;
 client.campusErrorGuard=true;client.on('error',onError);
}
