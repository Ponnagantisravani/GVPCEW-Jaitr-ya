import React,{useEffect,useState} from 'react';
import {api} from './api.js';

const DAYS=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
export function ConflictDetection(){
 const [conflicts,setConflicts]=useState([]),[busy,setBusy]=useState(true),[error,setError]=useState('');
 async function load(){setBusy(true);setError('');try{const {data}=await api.get('/timetables/conflicts');setConflicts(data.conflicts||[]);}catch{setError('Conflict checks could not be loaded. Please retry.');}finally{setBusy(false);}}
 useEffect(()=>{load();},[]);
 return <section className="panel timetable-conflicts-container"><header className="conflicts-header"><div><h2>Timetable conflict checks</h2><p>Published schedules are scanned for overlapping classes, teachers, and rooms in your authorized departments.</p></div><button type="button" onClick={load} disabled={busy}>Retry scan</button></header>{error?<p role="alert" className="timetable-alert">{error}</p>:busy?<p>Checking published timetables…</p>:conflicts.length===0?<div className="no-conflicts-card"><h3>No published timetable conflicts found</h3><p>The current published timetable records have no detected class, teacher, or room overlaps.</p></div>:<div className="tw-table"><table><thead><tr><th>Resource</th><th>Name</th><th>Day</th><th>Time</th><th>Details</th></tr></thead><tbody>{conflicts.map((item,i)=><tr key={`${item.kind}-${item.day_of_week}-${item.start_time}-${i}`}><th>{item.kind}</th><td>{item.resource}</td><td>{DAYS[item.day_of_week]||item.day_of_week}</td><td>{String(item.start_time).slice(0,5)}–{String(item.end_time).slice(0,5)}</td><td>{item.message}</td></tr>)}</tbody></table></div>}</section>;
}
