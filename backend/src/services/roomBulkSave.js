export async function insertClosedSlots(db,rows){
 if(!rows.length)return;
 await db.query(`insert into room_closed_slots(room_id,day_of_week,period_start,period_end,note)
  select r.room_id,r.day,r.start_period,r.end_period,r.note from jsonb_to_recordset($1::jsonb)
  r(room_id uuid,day int,start_period int,end_period int,note text)`,[JSON.stringify(rows.map(row=>({...row,start_period:row.start,end_period:row.end})))]);
}
export async function importRooms(db,rows){
 const saved=await db.query(`insert into classrooms(room_code,building_name,room_name,room_type,active,is_test,capacity,department_id)
  select r.code,'Academic Block',r.name,r.type,true,false,r.capacity,r.department_id
  from jsonb_to_recordset($1::jsonb) r(code text,name text,type text,capacity int,department_id uuid)
  on conflict(room_code) do update set room_name=excluded.room_name,room_type=excluded.room_type,capacity=excluded.capacity,department_id=excluded.department_id
  returning id,room_code`,[JSON.stringify(rows)]);
 const ids=new Map(saved.rows.map(row=>[row.room_code,row.id]));
 await db.query('delete from room_closed_slots where room_id=any($1::uuid[])',[[...ids.values()]]);
 await insertClosedSlots(db,rows.flatMap(row=>row.slots.map(slot=>({...slot,room_id:ids.get(row.code)}))));
}
