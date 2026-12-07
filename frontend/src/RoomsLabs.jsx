import React,{useEffect,useState} from 'react';
import {api} from './api.js';
import {RoomAllotment} from './RoomAllotment.jsx';
import './room-allotment.css';

const YEARS=[1,2,3,4],ROMAN=['','I','II','III','IV'];

export function RoomsLabs({onNavigate}){
 const [data,setData]=useState(null),[home,setHome]=useState({1:[],2:[],3:[],4:[]}),[borrow,setBorrow]=useState(true),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[allotmentRefresh,setAllotmentRefresh]=useState(0);
 async function load(){setError('');try{const {data:d}=await api.get('/room-allotments/setup');setData(d);setHome(Object.fromEntries(YEARS.map(y=>[y,(d.home[y]||[]).map(r=>r.id)])));setBorrow(d.allowBorrow);}catch(e){setError(e.response?.data?.message||'Room setup could not be loaded. Please retry.');}}
 useEffect(()=>{load();},[]);
 const available=(data?.rooms||[]).filter(room=>room.room_type==='classroom');
 async function save(){setBusy(true);setError('');setNotice('');try{const {data:d}=await api.put('/room-allotments/setup',{homeByYear:home,allowBorrow:borrow});setData(d);setAllotmentRefresh(value=>value+1);setNotice('Home classrooms saved. Room allotment is ready below.');}catch(e){setError(e.response?.data?.message||'Room setup could not be saved.');}finally{setBusy(false);}}
 if(!data)return <section className="panel room-allotment"><h2>Rooms and Labs</h2>{error?<div className="room-allotment-alert">{error}<button onClick={load}>Retry</button></div>:'Loading room setup…'}</section>;
 return <div className="room-setup"><header className="room-setup-title"><h2>Rooms and labs</h2><p>Manage classrooms, lab rooms, and the classrooms available to each year. Use Lab setup to assign courses to labs.</p></header>
  {error&&<div className="room-allotment-alert" role="alert">{error}<button onClick={load}>Retry</button></div>}{notice&&<p className="room-allotment-success" role="status">{notice}</p>}
  <section className="panel"><h3>Home classrooms by year</h3><p>Choose the default classrooms for each year. The same classroom can be assigned to multiple years.</p><div className="room-table-wrap"><table><thead><tr><th>Year</th><th>Classes</th><th>Home classrooms</th><th>Rooms</th></tr></thead><tbody>{YEARS.map(year=>{const classes=year===1?['CSE1','CSE2','CSE3','CSE4']:data.classes.filter(item=>item.year_number===year).map(item=>item.code),options=available;return <tr key={year}><th>Year {ROMAN[year]}</th><td>{classes.length?classes.join(', '):year===1?'CSE 1 to 4':'No classes found'}</td><td><div className="room-home-list">{home[year].map(id=>{const room=available.find(item=>item.id===id);return room&&<button type="button" key={id} className="room-chip" onClick={()=>setHome(value=>({...value,[year]:value[year].filter(item=>item!==id)}))}>{room.room_code} <b aria-hidden="true">×</b></button>;})}<select aria-label={`Add Year ${ROMAN[year]} home classroom`} value="" onChange={event=>event.target.value&&setHome(value=>({...value,[year]:[...value[year],event.target.value]}))}><option value="">+ Add room</option>{options.filter(room=>!home[year].includes(room.id)).map(room=><option key={room.id} value={room.id}>{room.room_code}</option>)}</select></div></td><td>{home[year].length}</td></tr>;})}</tbody></table></div><label className="room-borrow"><input type="checkbox" checked={borrow} onChange={event=>setBorrow(event.target.checked)}/> Allow a class to borrow a free room from another year</label></section>
  <footer className="panel room-allotment-footer"><span>{YEARS.filter(year=>!home[year].length).length?`Year ${YEARS.filter(year=>!home[year].length).map(year=>ROMAN[year]).join(', ')} room pools are missing home classrooms.`:'Home classroom pools are configured.'}</span><button disabled={busy} onClick={save}>{busy?'Saving…':'Save home classrooms'}</button></footer>
  <header className="room-setup-title"><h2>Generate room allotment</h2><p>Save the year’s home classrooms above, then generate and publish the weekly room map here.</p></header>
  <RoomAllotment key={allotmentRefresh} onNavigate={onNavigate}/>
 </div>;
}
