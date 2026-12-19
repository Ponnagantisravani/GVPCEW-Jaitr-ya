import {readFile,writeFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
import jwt from 'jsonwebtoken';
import {pool} from '../src/config/db.js';
import {env} from '../src/config/env.js';
import {createApp} from '../src/app.js';
const reportFile=new URL('../../docs/performance-after.json',import.meta.url);
let server;
try{
 const report=JSON.parse(await readFile(reportFile,'utf8'));
 const users=(await pool.query('select u.id,array_agg(r.role) roles from users u join user_roles r on r.user_id=u.id where u.active group by u.id order by u.id')).rows;
 server=createApp().listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 for(const role of ['admin','academic_coordinator']){
  const user=users.find(user=>user.roles.includes(role));if(!user)continue;
  const headers={Authorization:'Bearer '+jwt.sign({sub:user.id},env.jwtSecret,{expiresIn:'5m'}),'X-Portal-Role':role};
  for(const options of [false,true]){
   const path='/management/catalog'+(options?'?includeStudents=true&limit=100':''),started=performance.now();
   const response=await fetch(`http://127.0.0.1:${server.address().port}/api${path}`,{headers});const body=await response.arrayBuffer();
   const result={role,page:options?'Section assignment options':'Academic setup',path,status:response.status,queries:Number(response.headers.get('x-db-query-count')),ms:+(performance.now()-started).toFixed(1),bytes:body.byteLength};
   if(response.status!==200)throw Error(new TextDecoder().decode(body));
   report.results=report.results.filter(row=>!(row.role===role&&row.path===path));report.results.push(result);
  }
 }
 await writeFile(reportFile,JSON.stringify(report,null,2));console.log('Final catalog profile saved.');
}finally{if(server)await new Promise(resolve=>server.close(resolve));await pool.end();}
