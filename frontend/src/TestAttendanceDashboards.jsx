import React,{useCallback,useEffect,useState} from 'react';
import {api} from './api.js';
import './test-attendance.css';

const dateLabel=value=>value&&Number.isFinite(new Date(value).getTime())?new Date(value).toLocaleString():'—';
function usePoll(path,interval){
 const [data,setData]=useState(null),[error,setError]=useState(''),[reload,setReload]=useState(0);
 const refresh=useCallback(()=>setReload(value=>value+1),[]);
 useEffect(()=>{let live=true,controller;if(!path){setData(null);setError('');return()=>{live=false;};}const load=async()=>{controller=new AbortController();try{const response=await api.get(path,{signal:controller.signal});if(live){setData(response.data);setError('');}}catch(issue){if(live&&issue.name!=='CanceledError'&&issue.code!=='ERR_CANCELED')setError(issue.response?.data?.message||'Attendance could not be loaded.');}};void load();if(!interval)return()=>{live=false;controller?.abort();};const timer=window.setInterval(load,interval);return()=>{live=false;clearInterval(timer);controller?.abort();};},[path,interval,reload]);
 return {data,error,refresh};
}
const ErrorText=({children})=>children?<p className="test-attendance__error" role="alert">{children}</p>:null;

export function ManualCoordinatorAttendance(){
 const sectionsState=usePoll('/attendance/test-sessions/sections',0),sessionsState=usePoll('/attendance/test-sessions/coordinator/sessions',4000);
 const sections=sectionsState.data?.sections||[],sessions=sessionsState.data?.sessions||[];
 const [sectionId,setSectionId]=useState(''),[sectionLabel,setSectionLabel]=useState(''),[classYear,setClassYear]=useState(''),[subjectName,setSubjectName]=useState(''),[sessionType,setSessionType]=useState('theory'),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const section=sections.find(item=>item.section_id===sectionId)||sections[0];
 useEffect(()=>{if(!sectionId&&section){setSectionId(section.section_id);setSectionLabel(section.section_name);setClassYear(String(section.year_number));}},[section,sectionId]);
 async function start(event){event.preventDefault();setError('');setNotice('');if(!section||!subjectName.trim()||!sectionLabel.trim()||!classYear.trim()){setError('Enter the subject and assigned class details.');return;}setBusy(true);try{await api.post('/attendance/test-sessions/start',{section_id:section.section_id,subject_name:subjectName.trim(),section:sectionLabel.trim(),class_year:classYear.trim(),session_type:sessionType});setSubjectName('');setNotice('Attendance session started.');sessionsState.refresh();}catch(issue){setError(issue.response?.data?.message||'Could not start the attendance session.');}finally{setBusy(false);}}
 async function end(id){setError('');setNotice('');setBusy(true);try{await api.post(`/attendance/test-sessions/${id}/end`);setNotice('Attendance session ended.');sessionsState.refresh();}catch(issue){setError(issue.response?.data?.message||'Could not end the attendance session.');}finally{setBusy(false);}}
 return <section className="test-attendance"><h3>Start attendance session</h3><p className="muted">Date and start time are recorded automatically. Theory lasts one hour; lab lasts three hours.</p><ErrorText>{sectionsState.error}</ErrorText>
  {!sections.length&&!sectionsState.error&&<p>No assigned class is available for this coordinator account.</p>}
  <form className="test-attendance__form" onSubmit={start}>
   <label>Subject name<input value={subjectName} maxLength={120} onChange={event=>setSubjectName(event.target.value)} placeholder="For example, Data Structures" disabled={busy}/></label>
   <label>Class<select value={section?.section_id||''} onChange={event=>{const item=sections.find(row=>row.section_id===event.target.value);setSectionId(item?.section_id||'');setSectionLabel(item?.section_name||'');setClassYear(item?String(item.year_number):'');}} disabled={busy||!sections.length}>{sections.map(item=><option value={item.section_id} key={item.section_id}>{item.department} · Year {item.year_number} · Section {item.section_name}</option>)}</select></label>
   <label>Section<input value={sectionLabel} maxLength={30} onChange={event=>setSectionLabel(event.target.value)} disabled={busy}/></label>
   <label>Class or year<input value={classYear} maxLength={40} onChange={event=>setClassYear(event.target.value)} disabled={busy}/></label>
   <label>Session type<select value={sessionType} onChange={event=>setSessionType(event.target.value)} disabled={busy}><option value="theory">Theory · 1 hour</option><option value="lab">Lab · 3 hours</option></select></label>
   <button type="submit" disabled={busy||!sections.length}>{busy?'Starting...':'Start session'}</button>
  </form><ErrorText>{error}</ErrorText>{notice&&<p className="test-attendance__notice" role="status">{notice}</p>}
  <div className="test-attendance__section"><h3>Your sessions</h3>{sessionsState.error&&<ErrorText>{sessionsState.error}</ErrorText>}{sessions.length?sessions.map(row=><article className="test-attendance__session" key={row.id}><div><strong>{row.subject_name}</strong><p>{row.class_year} · Section {row.section_label} · {row.session_type}</p><p>{dateLabel(row.starts_at)} · {row.present_count} present · {row.status}</p></div>{row.status==='active'&&<button type="button" onClick={()=>end(row.id)} disabled={busy}>End session</button>}</article>):<p>No test attendance sessions yet.</p>}</div>
 </section>;
}

export function TestAttendanceFacultyDashboard(){
 const state=usePoll('/attendance/test-sessions/faculty/sessions',3000),sessions=state.data?.sessions||[],active=sessions.filter(row=>row.status==='active'),history=sessions.filter(row=>row.status!=='active');
 const [selected,setSelected]=useState('');const selectedId=sessions.some(row=>row.id===selected)?selected:active[0]?.id||'';
 const detailState=usePoll(selectedId?`/attendance/test-sessions/faculty/sessions/${selectedId}`:null,selectedId?3000:0);
 return <section className="test-attendance"><div className="test-attendance__heading"><div><h3>Live coordinator sessions</h3><p className="muted">All sections · refreshes every few seconds</p></div><button type="button" onClick={state.refresh}>Refresh</button></div><ErrorText>{state.error}</ErrorText>
  {active.length?<div className="test-attendance__grid">{active.map(row=><button className={`test-attendance__card${row.id===selectedId?' is-selected':''}`} type="button" key={row.id} onClick={()=>setSelected(row.id)}><strong>{row.subject_name}</strong><span>{row.class_year} · Section {row.section_label}</span><span>Coordinator: {row.coordinator_name}</span><span>Started {dateLabel(row.starts_at)}</span><b>{row.present_count} present / {row.roster_count} enrolled</b></button>)}</div>:<p>No active test sessions.</p>}
  {selectedId&&<div className="test-attendance__section"><h3>Students marked present</h3><ErrorText>{detailState.error}</ErrorText>{detailState.data&&<div className="test-attendance__table"><table><thead><tr><th>Name</th><th>Roll number</th><th>Marked at</th></tr></thead><tbody>{detailState.data.students?.length?detailState.data.students.map(row=><tr key={row.student_id}><td>{row.full_name}</td><td>{row.roll_number}</td><td>{dateLabel(row.marked_at)}</td></tr>):<tr><td colSpan="3">No students have been marked present yet.</td></tr>}</tbody></table></div>}</div>}
  <div className="test-attendance__section"><h3>Session history</h3>{history.length?<div className="test-attendance__history">{history.map(row=><button type="button" className={`test-attendance__history-row${row.id===selectedId?' is-selected':''}`} key={row.id} onClick={()=>setSelected(row.id)}><strong>{row.subject_name}</strong><span>{dateLabel(row.starts_at)}</span><span>{row.class_year} · Section {row.section_label}</span><span>{row.present_count} present / {row.roster_count} enrolled</span></button>)}</div>:<p>No completed test sessions yet.</p>}</div>
 </section>;
}
