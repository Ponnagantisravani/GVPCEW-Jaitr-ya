import {randomUUID} from 'node:crypto';
import {pool} from '../config/db.js';
import {env} from '../config/env.js';

let active=false;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

export async function runOneTimetableJob(db=pool){
 const worker=randomUUID();
 const claim=await db.query(`update timetable_runs set status='solving',phase='pre_check',started_at=coalesce(started_at,now()),lease_owner=$1,lease_until=now()+interval '20 seconds',updated_at=now()
  where id=(select id from timetable_runs where (status='queued' or (status in ('solving','improving') and lease_until<now())) and not cancel_requested order by created_at for update skip locked limit 1) returning *`,[worker]);
 const run=claim.rows[0];if(!run)return false;
 try{
  if(!env.timetableSolverUrl)throw Object.assign(new Error('TIMETABLE_SOLVER_URL is not configured.'),{status:503});
  const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),(run.budget_seconds+15)*1000);
  const heartbeat=setInterval(async()=>{
   try{
    const row=(await db.query('select cancel_requested from timetable_runs where id=$1 and lease_owner=$2',[run.id,worker])).rows[0];
    if(!row){controller.abort();return;}
    await db.query(`update timetable_runs set lease_until=now()+interval '20 seconds',phase='solving',elapsed_ms=greatest(0,extract(epoch from (now()-started_at))*1000)::int,updated_at=now() where id=$1 and lease_owner=$2`,[run.id,worker]);
    if(row.cancel_requested)controller.abort();
   }catch{controller.abort();}
  },3000);

  await db.query(`update timetable_runs set phase='solving',updated_at=now() where id=$1`,[run.id]);
  const response=await fetch(`${env.timetableSolverUrl}/solve`,{
   method:'POST',
   headers:{'content-type':'application/json',...(env.timetableSolverSecret?{'x-solver-secret':env.timetableSolverSecret}:{})},
   body:JSON.stringify({...run.input_snapshot,timeLimitSeconds:run.budget_seconds,bestEffort:Boolean(run.input_snapshot.bestEffort)}),
   signal:controller.signal
  }).finally(()=>{clearTimeout(timeout);clearInterval(heartbeat);});

  if(!response.ok)throw new Error(`Solver returned HTTP ${response.status}.`);
  const result=await response.json();
  const cancelled=(await db.query('select cancel_requested from timetable_runs where id=$1',[run.id])).rows[0]?.cancel_requested;
  const complete=result.status==='feasible'&&!(result.notPlaced||[]).length;
  const status=cancelled?(complete?'cancelled':'cancelled'):complete?'done':result.status==='infeasible'?'infeasible':'failed';
  const strictMet=result.strictMet||result.ruleReport?.strictMet||result.precheck?.checks||[];
  const preferredBroken=result.preferredBroken||result.ruleReport?.preferredBroken||[];
  const stages=result.solverStages||[];
  const roomCount=result.roomCount||result.precheck?.roomCount||null;
  const violations=result.status==='infeasible'?(result.conflictingRules||[{message:result.explanation}]):((result.brokenRules&&result.brokenRules.length)?result.brokenRules:(result.notPlaced||[]));

  await db.query(`update timetable_runs set status=$2,phase=$2,finished_at=now(),lease_owner=null,lease_until=null,best_score=$3,
   violations=$4::jsonb,suggestions=$5::jsonb,best_draft=$6::jsonb,strict_met=$7::jsonb,preferred_broken=$8::jsonb,
   solver_stages=$9::jsonb,room_count_summary=$10::jsonb,
   elapsed_ms=greatest(0,extract(epoch from (now()-started_at))*1000)::int,updated_at=now()
   where id=$1`,[
    run.id,status,Number.isFinite(result.objective)?result.objective:null,
    JSON.stringify(violations),JSON.stringify(result.suggestions||[]),
    JSON.stringify(complete?result:null),JSON.stringify(strictMet),
    JSON.stringify(preferredBroken),JSON.stringify(stages),JSON.stringify(roomCount)
   ]);
  if(complete){
   await db.query(`insert into timetable_run_drafts(run_id,payload,checker_report,updated_by) values($1,$2::jsonb,$3::jsonb,$4)`,
    [run.id,JSON.stringify(result),JSON.stringify(result.ruleReport||null),run.created_by]);
  }
 }catch(error){
  const current=(await db.query('select cancel_requested,best_draft,input_snapshot,created_by from timetable_runs where id=$1',[run.id])).rows[0];
  const cancelled=Boolean(current?.cancel_requested);
  if(cancelled&&current?.input_snapshot){
   // Keep-best fallback solve quickly with 2s budget on cancel if no best_draft yet
   try{
    if(!current.best_draft&&env.timetableSolverUrl){
     const bestRes=await fetch(`${env.timetableSolverUrl}/solve`,{
      method:'POST',
      headers:{'content-type':'application/json',...(env.timetableSolverSecret?{'x-solver-secret':env.timetableSolverSecret}:{})},
      body:JSON.stringify({...current.input_snapshot,timeLimitSeconds:2,bestEffort:true})
     });
     if(bestRes.ok){
      const bestJson=await bestRes.json();
      if(bestJson.status==='feasible'&&!(bestJson.notPlaced||[]).length){
       await db.query(`update timetable_runs set status='cancelled',phase='cancelled',finished_at=now(),lease_owner=null,lease_until=null,best_draft=$2::jsonb,strict_met=$3::jsonb,preferred_broken=$4::jsonb,updated_at=now() where id=$1`,
        [run.id,JSON.stringify(bestJson),JSON.stringify(bestJson.strictMet||[]),JSON.stringify(bestJson.preferredBroken||[])]);
       await db.query(`insert into timetable_run_drafts(run_id,payload,checker_report,updated_by) values($1,$2::jsonb,$3::jsonb,$4)`,
        [run.id,JSON.stringify(bestJson),JSON.stringify(bestJson.ruleReport||null),current.created_by]);
       return true;
      }
     }
    }
   }catch{}
  }
  await db.query(`update timetable_runs set status=$2,phase=$2,finished_at=now(),lease_owner=null,lease_until=null,violations=$3::jsonb,updated_at=now() where id=$1`,
   [run.id,cancelled?'cancelled':'failed',JSON.stringify([{message:error.name==='AbortError'?(cancelled?'Cancelled by coordinator.':'Solver exceeded the selected time budget.'):error.message}])]);
 }
 return true;
}

export function startTimetableRunWorker(){
 if(active)return;active=true;
 void (async()=>{while(active){try{const found=await runOneTimetableJob();if(!found)await sleep(1200);}catch(error){console.error('Timetable run worker failed:',error.code||error.name,error.message);await sleep(3000);}}})();
}
