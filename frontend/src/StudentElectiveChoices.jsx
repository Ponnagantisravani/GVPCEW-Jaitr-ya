import React,{useEffect,useState} from 'react';
import {api} from './api.js';

export function StudentElectiveChoices(){
 const [blocks,setBlocks]=useState([]),[selected,setSelected]=useState({}),[notice,setNotice]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 async function load(){setBusy(true);try{const rows=(await api.get('/students/elective-choices')).data.blocks||[];setBlocks(rows);setSelected(Object.fromEntries(rows.map(b=>[b.blockKey,b.selected||''])));setError('');}catch(e){setError(e.response?.data?.message||'Elective choices could not be loaded.');}finally{setBusy(false);}}
 useEffect(()=>{load();},[]);
 async function confirm(block){setBusy(true);setError('');setNotice('');try{await api.put(`/students/elective-choices/${encodeURIComponent(block.blockKey)}`,{semesterSubjectId:selected[block.blockKey]});setNotice(`Your choice for ${block.blockKey} is confirmed.`);await load();}catch(e){setError(e.response?.data?.message||'That elective choice could not be confirmed.');}finally{setBusy(false);}}
 if(!blocks.length&&!busy&&!error)return null;
 return <section className="panel student-elective-choices"><h2>Confirm elective choices</h2><p>Choose one option in each block. The timetable shows only your confirmed elective.</p>{error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status" className="success">{notice}</p>}{blocks.map(block=><div className="student-elective-block" key={block.blockKey}><label>{block.blockKey}<select disabled={busy} value={selected[block.blockKey]||''} onChange={e=>setSelected({...selected,[block.blockKey]:e.target.value})}><option value="">Choose an elective</option>{block.options.map(option=><option key={option.id} value={option.id}>{option.code} · {option.name}</option>)}</select></label><button disabled={busy||!selected[block.blockKey]} onClick={()=>confirm(block)}>{block.selected?'Update confirmed choice':'Confirm choice'}</button></div>)}</section>;
}
