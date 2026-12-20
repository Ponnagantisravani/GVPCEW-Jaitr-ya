import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {api} from './api.js';
import {LabSetup} from './LabSetup.jsx';
import {RoomAllotment} from './RoomAllotment.jsx';
import {HomeClassroomsByYear} from './HomeClassroomsByYear.jsx';
import {RoomsCompactTab} from './RoomsCompactTab.jsx';
export {RoomsCompactTab};
import './room-allotment.css';
import './rooms-labs-workspace.css';

const YEARS=[1,2,3,4],ROMAN=['','I','II','III','IV'];
const className=row=>row.code||row.section_name||row.class_code||'Unnamed class';
const sectionKey=row=>String(row.section_name||row.code||'').trim();

export function SectionRoomGrid({classes,rooms,sectionRooms,onChange}){
 const rows=classes,columns=[...new Set(rows.map(sectionKey).filter(Boolean))].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true,sensitivity:'base'}));
 return <section className="rl-section rl-home-rooms">
  <header><div><h2>Sections and their usual room <span className="rl-home-tag">Home room</span></h2><p>This is each section's usual classroom. It is a preference; another free room can be used when needed.</p></div></header>
  <div className="rl-table-wrap rl-grid-wrap"><table className="rl-section-grid"><colgroup><col className="rl-section-year-col"/>{columns.map(column=><col key={column}/>)}</colgroup><thead><tr><th>Year</th>{columns.map(label=><th key={label}>{label}</th>)}</tr></thead><tbody>{YEARS.map(year=>{const yearRows=rows.filter(row=>Number(row.year_number)===year);return <tr key={year}><th>Year {ROMAN[year]}</th>{columns.map(label=>{const row=yearRows.find(item=>sectionKey(item)===label);return <td key={label}>{row?<select aria-label={`Year ${ROMAN[year]} ${className(row)} usual room`} value={sectionRooms[row.section_id]||''} onChange={event=>onChange(row.section_id,event.target.value)}><option value="">Any Year {ROMAN[year]} room</option>{rooms.map(room=><option key={room.id} value={room.id}>{room.room_name||room.room_code}</option>)}</select>:<span className="rl-not-in-year">{yearRows.length?'Not in this year':''}</span>}</td>;})}</tr>;})}</tbody></table></div>
 </section>;
}

export function RoomsLabs({onNavigate,initialTab='Classrooms'}){
 const [tab,setTab]=useState(initialTab==='rooms'?'Classrooms':initialTab==='labs'?'Labs':initialTab),[data,setData]=useState(null),[home,setHome]=useState({1:[],2:[],3:[],4:[]}),[borrow,setBorrow]=useState(true),[roomCountRule,setRoomCountRule]=useState('all_assigned_rooms'),[sectionRooms,setSectionRooms]=useState({}),[roomCapacities,setRoomCapacities]=useState({}),[roomFacilities,setRoomFacilities]=useState({}),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[refresh,setRefresh]=useState(0),[saveState,setSaveState]=useState('saved'),[saveError,setSaveError]=useState('');
 const lastPayloadRef=useRef(null);
 async function load(view=tab==='Classrooms'?'rooms':'full'){setError('');try{const {data:d}=await api.get('/room-allotments/setup',{params:view==='rooms'?{view:'rooms'}:{}});setData(d);const yrKeys=[...new Set([...YEARS,...Object.keys(d.home||{}).map(Number).filter(Boolean)])];setHome(Object.fromEntries(yrKeys.map(y=>[y,(d.home?.[y]||[]).map(room=>room.id)])));setBorrow(Boolean(d.allowBorrow));setRoomCountRule(['all_assigned_rooms','n_minus_1','n_minus_2','n_minus_3'].includes(d.roomCountRule)?d.roomCountRule:'all_assigned_rooms');setSectionRooms(Object.fromEntries((d.sectionClassrooms||[]).map(row=>[row.section_id,row.room_id||''])));setRoomCapacities(Object.fromEntries((d.rooms||[]).map(room=>[room.id,room.capacity??''])));setRoomFacilities(Object.fromEntries((d.rooms||[]).map(room=>[room.id,room.facilities||{}])));setSaveState('saved');setSaveError('');}catch(e){setError(e.response?.data?.message||'Room settings could not be loaded. Try again.');}}
 useEffect(()=>{load(tab==='Classrooms'?'rooms':'full');},[refresh,tab]);
 const rooms=useMemo(()=>data?.rooms||[],[data]);
 const classes=useMemo(()=>data?.sectionClassrooms||[],[data]);
 const persistRooms=useCallback(async(nextState)=>{
  if(!data)return;
  const nextHome=nextState.home??home,nextBorrow=nextState.borrow??borrow,nextRule=nextState.roomCountRule??roomCountRule,nextCaps=nextState.roomCapacities??roomCapacities,nextFacs=nextState.roomFacilities??roomFacilities;
  const payload={
   homeByYear:Object.fromEntries([1,2,3,4].map(y=>[y,nextHome[y]||[]])),
   allowBorrow:nextBorrow,
   roomCountRule:nextRule,
   roomCapacityChanges:rooms.filter(room=>String(nextCaps[room.id]??'')!==String(room.capacity??'')).map(room=>({roomId:room.id,capacity:nextCaps[room.id]===''?null:Number(nextCaps[room.id])})),
   roomFacilityChanges:rooms.filter(room=>JSON.stringify(nextFacs[room.id]||{})!==JSON.stringify(room.facilities||{})).map(room=>({roomId:room.id,facilities:nextFacs[room.id]||{}})),
   departmentId:data.departmentId,
   program:data.program,
   academicYear:data.academicYear,
   sectionRooms:[]
  };
  lastPayloadRef.current={payload,nextCaps,nextFacs};
  setSaveState('saving');setSaveError('');
  try{
   await api.put('/room-allotments/setup',payload);
   setData(old=>old?{...old,rooms:old.rooms.map(room=>({...room,capacity:nextCaps[room.id]===''?null:Number(nextCaps[room.id]??room.capacity),facilities:nextFacs[room.id]||{}}))}:old);
   setSaveState('saved');
  }catch(e){
   setSaveState('error');
   setSaveError(e.response?.data?.message||'Could not save changes.');
  }
 },[data,home,borrow,roomCountRule,roomCapacities,roomFacilities,rooms]);
 async function retrySave(){if(!lastPayloadRef.current)return;setSaveState('saving');setSaveError('');try{await api.put('/room-allotments/setup',lastPayloadRef.current.payload);setSaveState('saved');}catch(e){setSaveState('error');setSaveError(e.response?.data?.message||'Could not save changes.');}}
 async function createAndAddRoom({name,seats,year}){
  setBusy(true);setError('');setSaveState('saving');
  try{
   const {data:result}=await api.post('/room-allotments/rooms',{roomCode:name,name,type:'classroom',capacity:seats,departmentId:data?.departmentId,active:true});
   const nextHome={...home,[year]:[...new Set([...(home[year]||[]),result.room.id])]};
   setHome(nextHome);
   await api.put('/room-allotments/setup',{homeByYear:Object.fromEntries([1,2,3,4].map(y=>[y,nextHome[y]||[]])),allowBorrow:borrow,roomCountRule,departmentId:data?.departmentId,program:data?.program,academicYear:data?.academicYear});
   await load('rooms');
   setSaveState('saved');
  }catch(e){setSaveState('error');setSaveError(e.response?.data?.message||'Room could not be added.');setError(e.response?.data?.message||'Room could not be added. Try again.');}finally{setBusy(false);}
 }

 return <div className="rooms-labs-workspace">
  <header className="rl-heading"><div><p className="rl-eyebrow">Academic Coordinator Portal</p><h1>Rooms and Labs</h1><p>Set this up once. Timetable generation and room allotment both use it.</p></div><button className="rl-secondary" type="button" onClick={()=>setRefresh(n=>n+1)}>Refresh</button></header>
  <section className="rl-card">
   <nav className="rl-tabs" aria-label="Rooms and Labs tabs">{['Classrooms','Labs'].map(name=><button type="button" key={name} className={tab===name?'active':''} aria-pressed={tab===name} onClick={()=>setTab(name)}>{name==='Classrooms'?'Rooms':name}</button>)}</nav>
   {error&&<div className="rl-error" role="alert"><span>{error}</span><button type="button" onClick={()=>setRefresh(n=>n+1)}>Retry</button></div>}{notice&&<p className="rl-notice" role="status">{notice}</p>}
   {!data?<p className="rl-loading" role="status">Loading room setup...</p>:tab==='Labs'?<>
    <section className="rl-section rl-lab-venues"><header><div><h2>Lab venues</h2><p>Course assignments use the named lab venue as their primary location.</p></div></header><div className="rl-table-wrap"><table><thead><tr><th>Venue</th><th>Rooms in venue</th><th>Used by years</th><th>Configured lab blocks per week</th><th>Status</th></tr></thead><tbody>{(data.venues||[]).filter(venue=>venue.active).map(venue=>{const mapped=(data.labCourseMappings||[]).filter(row=>row.venue_id===venue.id),used=mapped.reduce((sum,row)=>sum+(row.sections||[]).length*(Number(row.blocks_per_section_per_week)||1),0);return <tr key={venue.id}><td><strong>{venue.venue_name}</strong></td><td>{(venue.rooms||venue.room_numbers||[]).join(' + ')||'Rooms not linked'}</td><td>{(venue.year_numbers||[]).map(year=>`Year ${ROMAN[Number(year)]}`).join(', ')||'—'}</td><td>{used}</td><td><span className="rl-status">Configured</span></td></tr>;})}{!(data.venues||[]).some(venue=>venue.active)&&<tr><td colSpan="5">No active lab venues are set up.</td></tr>}</tbody></table></div></section>
    <LabSetup scope={data} onNavigate={onNavigate}/>
   </>:<RoomsCompactTab
    classes={classes}
    rooms={rooms}
    home={home}
    borrow={borrow}
    roomCountRule={roomCountRule}
    roomCapacities={roomCapacities}
    roomFacilities={roomFacilities}
    saveState={saveState}
    saveError={saveError}
    busy={busy}
    onToggleBorrow={val=>{setBorrow(val);persistRooms({borrow:val});}}
    onChangeRoomCountRule={val=>{setRoomCountRule(val);persistRooms({roomCountRule:val});}}
    onAddExistingRoom={(year,roomId)=>{const nextHome={...home,[year]:[...new Set([...(home[year]||[]),roomId])]};setHome(nextHome);persistRooms({home:nextHome});}}
    onCreateAndAddRoom={createAndAddRoom}
    onRemoveRoom={(year,roomId)=>{const nextHome={...home,[year]:(home[year]||[]).filter(id=>id!==roomId)};setHome(nextHome);persistRooms({home:nextHome});}}
    onUpdateCapacity={(roomId,val)=>{const nextCaps={...roomCapacities,[roomId]:val};setRoomCapacities(nextCaps);persistRooms({roomCapacities:nextCaps});}}
    onUpdateFacilities={(roomId,fac)=>{const nextFacs={...roomFacilities,[roomId]:fac};setRoomFacilities(nextFacs);persistRooms({roomFacilities:nextFacs});}}
    onRetrySave={retrySave}
    onNavigate={onNavigate}
   />}
  </section>
 </div>;
}
