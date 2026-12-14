import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const base=(process.env.TIMETABLE_TEST_API||'http://localhost:4000/api').replace(/\/$/,'');
const fixturePath=process.env.TIMETABLE_TEST_FIXTURE;
if(!fixturePath)throw new Error('Set TIMETABLE_TEST_FIXTURE to a JSON fixture with departmentId, academicYear, years, semester, sections, and expected student/faculty accounts.');
const fixture=JSON.parse(await readFile(fixturePath,'utf8'));
const token=role=>{const value=process.env[`TIMETABLE_TEST_${role.toUpperCase()}_TOKEN`];if(!value)throw new Error(`Set TIMETABLE_TEST_${role.toUpperCase()}_TOKEN for the API fixture.`);return value;};
async function call(role,method,path,body,expected){const response=await fetch(base+path,{method,headers:{authorization:`Bearer ${token(role)}`,'x-portal-role':role,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});const data=await response.json().catch(()=>({}));if(expected&&!expected.includes(response.status))throw new Error(`${method} ${path}: expected ${expected.join('/')}, got ${response.status}: ${JSON.stringify(data)}`);return {response,data};}
const waitFor=async id=>{const deadline=Date.now()+330000;while(Date.now()<deadline){const {data}=await call('academic_coordinator','GET',`/timetable/runs/${id}`);if(['done','infeasible','failed','cancelled'].includes(data.run.status))return data.run;await new Promise(resolve=>setTimeout(resolve,1000));}throw new Error('Timed out waiting for the timetable run.');};

const body={departmentId:fixture.departmentId,program:fixture.program||'B.Tech',academicYear:fixture.academicYear,years:fixture.years,semester:fixture.semester,sections:fixture.sections,timeBudgetSeconds:fixture.timeBudgetSeconds||20,startFromPublished:Boolean(fixture.startFromPublished)};
const {data:started}=await call('academic_coordinator','POST','/timetable/runs',body,[202]);
const first=await waitFor(started.run.id);assert.equal(first.status,'done',`Initial run ended as ${first.status}.`);
const {data:hodRuns}=await call('hod','GET',`/timetable/runs?departmentId=${fixture.departmentId}`);assert.ok(Array.isArray(hodRuns.runs));
await call('hod','POST','/timetable/runs',body,[403]);
await call('faculty','POST','/timetable/runs',body,[403]);
await call('student','POST','/timetable/runs',body,[403]);

const {data:suggestionData}=await call('academic_coordinator','GET',`/timetable/runs/${first.id}/suggestions`);
const verified=(suggestionData.suggestions||[]).find(item=>item.verified);
let finalRun=first;
if(verified){const suggestionId=verified.id||verified.suggestionId||verified.ruleId;await call('academic_coordinator','POST',`/timetable/suggestions/${suggestionId}/accept`,{runId:first.id},[200]);const {data:rerun}=await call('academic_coordinator','POST',`/timetable/runs/${first.id}/rerun`,{},[202]);finalRun=await waitFor(rerun.run.id);assert.equal(finalRun.status,'done');}
const draftId=finalRun.bestDraftId||finalRun.id;
const {data:draftResponse}=await call('academic_coordinator','GET',`/timetable/drafts/${draftId}`);
const event=draftResponse.draft.events?.[0];assert.ok(event,'Expected a generated draft event.');
const {data:move}=await call('academic_coordinator','POST',`/timetable/drafts/${draftId}/check-move`,{taskKey:event.key,day:event.day,period:event.period},[200]);assert.equal(move.allowed,true);
await call('academic_coordinator','POST',`/timetable/drafts/${draftId}/rooms/auto-assign`,{},[200]);
const {data:published}=await call('academic_coordinator','POST',`/timetable/drafts/${draftId}/publish`,{},[200]);assert.ok(published.published);
const {data:studentView}=await call('student','GET','/timetables/student');assert.ok(Array.isArray(studentView.timetable)&&studentView.timetable.length>0,'Student timetable reader did not return the published fixture.');
const {data:facultyView}=await call('faculty','GET','/timetables/faculty');assert.ok(Array.isArray(facultyView.timetable)&&facultyView.timetable.length>0,'Faculty timetable reader did not return the published fixture.');
console.log(JSON.stringify({passed:true,runId:first.id,publishedRunId:finalRun.id,acceptedSuggestion:Boolean(verified),versionId:published.versionId,studentRows:studentView.timetable.length,facultyRows:facultyView.timetable.length},null,2));
