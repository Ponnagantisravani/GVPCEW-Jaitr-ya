import {AsyncLocalStorage} from 'node:async_hooks';
import {performance} from 'node:perf_hooks';
import {randomUUID} from 'node:crypto';

export const requestMetrics=new AsyncLocalStorage();
export function requestTiming(req,res,next){
 const started=performance.now(),metrics={id:randomUUID(),queries:0,dbMs:0};
 res.setHeader('X-Request-Id',metrics.id);
 // Headers are written before finish; record counts for profilers without
 // exposing SQL or user data. Database duration is cumulative, not wall time.
 const writeHead=res.writeHead;
 res.writeHead=function(...args){
  res.setHeader('X-DB-Query-Count',String(metrics.queries));
  res.setHeader('Server-Timing',`db;dur=${metrics.dbMs.toFixed(1)}, app;dur=${(performance.now()-started).toFixed(1)}`);
  return writeHead.apply(this,args);
 };
 res.once('finish',()=>console.info(JSON.stringify({event:'http_timing',requestId:metrics.id,method:req.method,path:req.originalUrl.split('?')[0],route:(req.baseUrl||'')+(req.route?.path||req.path),status:res.statusCode,durationMs:+(performance.now()-started).toFixed(1),queryCount:metrics.queries,dbMs:+metrics.dbMs.toFixed(1)})));
 requestMetrics.run(metrics,next);
}

export function instrumentClient(Client){
 const original=Client.prototype.query;
 if(original.performanceInstrumented)return;
 function query(...args){
  const context=requestMetrics.getStore(),started=performance.now();
  if(context)context.queries++;
  const sql=typeof args[0]==='string'?args[0]:args[0]?.text||'';
  // Log a query shape, never literals, bind values, PDF bytes, or credentials.
  const shape=sql.replace(/'(?:''|[^'])*'/g,'?').replace(/\b\d+(?:\.\d+)?\b/g,'?').replace(/\s+/g,' ').trim().slice(0,240);
  let recorded=false;
  const record=error=>{
   if(recorded)return;recorded=true;
   const durationMs=performance.now()-started;if(context)context.dbMs+=durationMs;
   if(durationMs>200)console.warn(JSON.stringify({event:'slow_db_query',requestId:context?.id||null,durationMs:+durationMs.toFixed(1),code:error?.code,query:shape}));
  };
  const last=args.length-1;
  if(typeof args[last]==='function'){
   const callback=args[last];args[last]=function(error,...values){record(error);return callback.call(this,error,...values);};
   try{return original.apply(this,args);}catch(error){record(error);throw error;}
  }
  if(args[0]&&typeof args[0]==='object'&&typeof args[0].callback==='function'&&typeof args[0].submit!=='function'){
   const callback=args[0].callback;
   args[0]={...args[0],callback:function(error,...values){record(error);return callback.call(this,error,...values);}};
   try{return original.apply(this,args);}catch(error){record(error);throw error;}
  }
  try{
   const result=original.apply(this,args);
   if(result?.then)return result.then(value=>{record();return value;},error=>{record(error);throw error;});
   // Query objects support event delivery instead of promises.
   result?.once?.('end',()=>record());result?.once?.('error',record);return result;
  }catch(error){record(error);throw error;}
 }
 query.performanceInstrumented=true;Client.prototype.query=query;
}
