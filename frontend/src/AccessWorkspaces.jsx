import React,{useEffect,useState} from 'react';
import {api} from './api.js';
import {sectionLabel} from './PublicationAudience.jsx';
import './access-workspaces.css';
const failure=e=>e.response?.data?.message||'Unable to load this information. Please retry.';
export function MyFaculty(){
 const [rows,setRows]=useState([]),[error,setError]=useState('');
 useEffect(()=>{api.get('/students/faculty').then(({data})=>setRows(data.faculty)).catch(e=>setError(failure(e)));},[]);
 return <section><h2>My Faculty</h2>{error&&<p role="alert">{error}</p>}<Rows columns={ [['full_name','Faculty'],['code','Course'],['subject','Subject']]} rows={rows}/></section>;
}
function Rows({columns,rows}){return rows.length?<div style={{overflowX:'auto'}}><table><thead><tr>{columns.map(([key,label])=><th key={key}>{label}</th>)}</tr></thead><tbody>{rows.map((row,i)=><tr key={row.id||i}>{columns.map(([key])=><td key={key}>{String(row[key]??'—')}</td>)}</tr>)}</tbody></table></div>:<p>No records in your assigned scope.</p>;}
export function ScopeSummary({role}){
 const [context,setContext]=useState(null),[error,setError]=useState('');
 useEffect(()=>{let alive=true;api.get('/auth/context').then(({data})=>{if(alive)setContext(data);}).catch(e=>{if(alive)setError(failure(e));});return()=>{alive=false;};},[role]);
 return <div className="panel" style={{marginBottom:16}}>{error?<p role="alert">{error}</p>:context?<><strong>{role.replaceAll('_',' ')} access</strong><p>{context.institutionWide?'Institution-wide responsibility':context.departments.map(d=>d.name).join(', ')||'No department responsibility assigned'}</p>{context.sections.length>0&&<details><summary>{context.sections.length} assigned classes</summary>{context.sections.map(s=><p key={s.id}>{sectionLabel(s)}</p>)}</details>}</>:<p>Loading your assigned scope…</p>}</div>;
}
export function AccessResponsibilities(){
 const [data,setData]=useState(null),[selected,setSelected]=useState(''),[form,setForm]=useState(null),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
 const [accountSearch,setAccountSearch]=useState(''),[sectionSearch,setSectionSearch]=useState(''),[accountOpen,setAccountOpen]=useState(false),[activeSuggestion,setActiveSuggestion]=useState(0);
 async function load(){try{const r=await api.get('/admin/access-responsibilities');setData(r.data);setError('');}catch(e){setError(failure(e));}}
 useEffect(()=>{load();},[]);
 function choose(id){const u=data.users.find(x=>x.id===id);setSelected(id);setForm(u?{departmentIds:u.department_ids,sectionIds:u.section_ids,institutionWide:u.institution_wide,active:u.active}:null);setAccountSearch(u?`${u.full_name} (${u.email})`:'');setSectionSearch('');setAccountOpen(false);setActiveSuggestion(0);setNotice('');}
 const user=data?.users.find(u=>u.id===selected);
 const term=accountSearch.trim().toLowerCase();
 const accounts=(data?.users||[]).map((u,index)=>{const fields=[u.full_name,u.email,...(u.roles||[])].map(value=>String(value||'').toLowerCase());const score=!term?0:fields.reduce((best,value)=>best===0&&value===term?4:best===0&&value.startsWith(term)?3:best===0&&value.includes(term)?2:best,0);return {user:u,index,score};}).filter(x=>!term||x.score>0).sort((a,b)=>b.score-a.score||a.user.full_name.localeCompare(b.user.full_name)).map(x=>x.user);
 const suggestions=accounts.slice(0,8);
 const classTerm=sectionSearch.trim().toLowerCase();
 const classes=(data?.sections||[]).map(s=>{const fields=[s.section_name,s.department,s.academic_year,`year ${s.year_number}`,`semester ${s.semester_number}`].map(value=>String(value||'').toLowerCase());const score=!classTerm?0:fields.reduce((best,value)=>best===0&&value===classTerm?4:best===0&&value.startsWith(classTerm)?3:best===0&&value.includes(classTerm)?2:best,0);return {section:s,score};}).filter(x=>!classTerm||x.score>0).sort((a,b)=>b.score-a.score||String(a.section.department).localeCompare(String(b.section.department))||Number(a.section.year_number)-Number(b.section.year_number)||String(a.section.section_name).localeCompare(String(b.section.section_name))).map(x=>x.section);
 function toggle(key,id,checked){setForm(f=>({...f,[key]:checked?[...f[key],id]:f[key].filter(x=>x!==id)}));}
 function onAccountKeyDown(event){if(event.key==='ArrowDown'&&suggestions.length){event.preventDefault();setAccountOpen(true);setActiveSuggestion(i=>Math.min(i+1,suggestions.length-1));}else if(event.key==='ArrowUp'&&suggestions.length){event.preventDefault();setAccountOpen(true);setActiveSuggestion(i=>Math.max(0,i-1));}else if(event.key==='Enter'&&accountOpen&&suggestions.length){event.preventDefault();choose(suggestions[activeSuggestion]?.id||suggestions[0].id);}else if(event.key==='Escape'){setAccountOpen(false);setActiveSuggestion(0);}}
 async function save(e){e.preventDefault();setBusy(true);setError('');try{await api.put('/admin/access-responsibilities/'+selected,form);setNotice('Responsibilities and account status saved.');await load();}catch(e){setError(failure(e));}finally{setBusy(false);}}
 return <section className="access-responsibilities">
  <div className="access-responsibilities__intro"><h2>Responsibilities &amp; account status</h2><p>Search for an account, then choose the departments or classes that person is responsible for.</p></div>
  {error&&<p role="alert" className="access-responsibilities__message access-responsibilities__message--error">{error} <button type="button" onClick={load}>Retry</button></p>}
  {notice&&<p role="status" className="access-responsibilities__message access-responsibilities__message--success">{notice}</p>}
  {data&&<>
   <div className="access-picker-grid">
    <div className="access-field">
     <label htmlFor="responsibility-account-search">Find account</label>
     <div className="access-autocomplete" onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget))setAccountOpen(false);}}>
      <input id="responsibility-account-search" type="search" role="combobox" autoComplete="off" aria-autocomplete="list" aria-expanded={accountOpen} aria-controls="responsibility-account-suggestions" aria-activedescendant={accountOpen&&suggestions[activeSuggestion]?`responsibility-account-${suggestions[activeSuggestion].id}`:undefined} value={accountSearch} onFocus={()=>{setAccountOpen(true);setActiveSuggestion(0);}} onChange={event=>{setAccountSearch(event.target.value);if(selected){setSelected('');setForm(null);}setAccountOpen(true);setActiveSuggestion(0);}} onKeyDown={onAccountKeyDown} placeholder="Name, email, role, or part of an email" aria-label="Search accounts by name, email, or role" disabled={busy}/>
      {accountOpen&&<div className="access-suggestions" id="responsibility-account-suggestions" role="listbox" aria-label="Matching accounts">
       {suggestions.length?suggestions.map((u,index)=><button type="button" role="option" tabIndex={-1} aria-selected={index===activeSuggestion} id={`responsibility-account-${u.id}`} className="access-suggestion" key={u.id} onMouseEnter={()=>setActiveSuggestion(index)} onMouseDown={event=>event.preventDefault()} onClick={()=>choose(u.id)}>
        <span className="access-suggestion__identity"><strong>{u.full_name}</strong><span>{u.email}</span></span><span className="access-suggestion__meta">{(u.roles||[]).map(role=>role.replaceAll('_',' ')).join(' · ')||'No portal role'}{u.active===false?' · Inactive':''}</span>
       </button>):<p className="access-suggestions__empty">No matching accounts. Try a shorter name or email fragment.</p>}
       {accounts.length>suggestions.length&&<p className="access-suggestions__hint">Showing {suggestions.length} of {accounts.length}. Type to narrow the matches.</p>}
      </div>}
     </div>
     <small>{selected?`Selected: ${user?.full_name||'account'}`:'Type at least a few letters; use ↑ and ↓ to browse, Enter to choose, or click a match.'}</small>
    </div>
    {selected&&<div className="access-selected-account"><span>Editing account</span><strong>{user?.full_name}</strong><span>{user?.email}</span><button type="button" onClick={()=>{setSelected('');setForm(null);setAccountSearch('');setAccountOpen(true);document.getElementById('responsibility-account-search')?.focus();}} disabled={busy}>Choose another</button></div>}
   </div>
   {!selected&&accounts.length===0&&<p role="status" className="access-responsibilities__empty">No accounts match that search. Clear the search or try an email fragment.</p>}
   {form&&user&&<form className="access-responsibilities__form" onSubmit={save}>
    <p className="access-role-summary"><strong>Portal roles</strong><span>{user.roles.map(role=>role.replaceAll('_',' ')).join(' · ')||'None assigned'}</span></p>
    <label className="access-toggle"><input type="checkbox" checked={form.active} onChange={e=>setForm({...form,active:e.target.checked})}/> Account active</label>
    {(user.roles.includes('academic_coordinator')||user.roles.includes('hod'))&&<fieldset className="access-choice-group"><legend>{user.roles.includes('hod')?'HOD department responsibility':'Academic responsibility'}</legend>
     {user.roles.includes('academic_coordinator')&&<label className="access-check-row"><input type="checkbox" checked={form.institutionWide} onChange={e=>setForm({...form,institutionWide:e.target.checked})}/> Explicit institution-wide access</label>}
     {data.departments.map(d=><label className="access-check-row" key={d.id}><input type="checkbox" checked={form.departmentIds.includes(d.id)} onChange={e=>toggle('departmentIds',d.id,e.target.checked)}/>{d.name}</label>)}
    </fieldset>}
    {user.roles.includes('student_coordinator')&&<fieldset className="access-choice-group"><legend>Assigned classes</legend>
     {data.sections.length>0?<>
      <label className="access-field access-class-search" htmlFor="responsibility-class-search">Search classes<input id="responsibility-class-search" type="search" value={sectionSearch} onChange={e=>setSectionSearch(e.target.value)} placeholder="Try a section, department, year, or academic year" aria-label="Search classes by section, department, year, or academic year"/></label>
      <div className="access-class-results"><div className="access-class-results__summary" role="status">{classes.length} match{classes.length===1?'':'es'} · {form.sectionIds.length} selected</div>
       {classes.map(s=><label className="access-check-row access-class-option" key={s.id}><input type="checkbox" checked={form.sectionIds.includes(s.id)} onChange={e=>toggle('sectionIds',s.id,e.target.checked)}/><span><strong>{sectionLabel(s)}</strong><small>Year {s.year_number} · Semester {s.semester_number} · {s.academic_year}</small></span></label>)}
       {classes.length===0&&<p role="status" className="access-responsibilities__empty">No classes match. Try a shorter query such as “3”, “CSE”, or the academic year.</p>}
      </div>
     </>:<p role="status" className="access-responsibilities__empty">No academic classes are configured in the class catalog yet. Add or import the class in Academic Management, then return here to assign it. The section shown in User Management is the student profile section and does not create a coordinator class assignment.</p>}
    </fieldset>}
    <div className="access-responsibilities__actions"><button type="submit" disabled={busy}>{busy?'Saving…':'Save responsibilities'}</button></div>
   </form>}
  </>}
 </section>;
}
export function CoordinatorWorkspace({title}){
 const [data,setData]=useState(null),[error,setError]=useState(''),[section,setSection]=useState(''),[profile,setProfile]=useState(null);
 async function load(){try{setData((await api.get('/coordinator/workspace')).data);setError('');}catch(e){setError(failure(e));}}
 useEffect(()=>{load();},[]);
 const rows=key=>(data?.[key]||[]).filter(r=>!section||r.academic_section_id===section);
 const labels=[['roll_number','Roll number'],['full_name','Student']];
 return <section><h2>{title}</h2>{error&&<p role="alert">{error}</p>}<button onClick={load}>Refresh</button>{data&&<><label>Class<select value={section} onChange={e=>{setSection(e.target.value);setProfile(null);}}><option value="">All assigned classes</option>{data.sections.map(s=><option key={s.id} value={s.id}>{sectionLabel(s)}</option>)}</select></label>{title==='Class Students'?<><Rows columns={labels} rows={rows('students')}/><label>Student profile<select defaultValue="" onChange={async e=>{setProfile(null);if(e.target.value)try{setProfile((await api.get('/coordinator/students/'+e.target.value)).data.student);}catch(err){setError(failure(err));}}}><option value="">Choose a student</option>{rows('students').map(s=><option key={s.id} value={s.id}>{s.roll_number} · {s.full_name}</option>)}</select></label>{profile&&<p>{profile.full_name} · {profile.roll_number} · {sectionLabel(profile)}</p>}</>:title==='Class Attendance'?<Rows columns={[...labels,['subject','Subject'],['classes','Classes'],['present','Present'],['percentage','Attendance %']]} rows={rows('attendance')}/>:title==='Class Performance'?<Rows columns={[...labels,['subject','Subject'],['examination_type','Assessment'],['score','Score'],['maximum_score','Maximum']]} rows={rows('marks')}/>:title==='Class Assignments'?<Rows columns={ [['title','Assignment'],['subject','Subject'],['description','Instructions'],['deadline','Deadline']]} rows={data.assignments.filter(a=>!section||a.academic_section_ids.includes(section))}/>:<Rows columns={ [['department','Department'],['year_number','Year'],['semester_number','Semester'],['section_name','Section'],['academic_year','Academic year']]} rows={data.sections.filter(s=>!section||s.id===section)}/>}</>}</section>;
}
