-- Add continuous classroom blocks as a subject type. They never consume a lab room.
alter table semester_subjects drop constraint if exists semester_subjects_type_check;
alter table semester_subjects add constraint semester_subjects_type_check
  check(type in ('theory','lab','continuous','elective','honours'));

-- Keep timetable event metadata distinct from lab occupancy. Existing event rows
-- are not rewritten here; the assignment-sheet migration below targets only
-- explicit no-room, single-teacher skill-course records.
alter table timetable_schedule_events drop constraint if exists timetable_schedule_events_entry_type_check;
alter table timetable_schedule_events add constraint timetable_schedule_events_entry_type_check
  check(entry_type in ('class','lab','continuous','library','counselling','other'));

alter table timetable drop constraint if exists timetable_entry_type_check;
alter table timetable add constraint timetable_entry_type_check
  check(entry_type in ('class','lab','break','library','counselling','continuous','other'));

-- Migrate known no-lab-room Soft Skills syllabus rows. Assignment sheets remain
-- the source of teaching staff; the named subject has a single assigned teacher.
update semester_subjects ss
set type='continuous'
where lower(trim(ss.subject_name)) in ('skill course iv soft skills','soft skills')
  and ss.type='lab'
  and not exists (select 1 from subject_allowed_rooms ar where ar.subject_code=ss.subject_code);

-- Migrate the matching assignment-sheet entries only when no lab room is
-- configured and every populated section has exactly one assigned teacher.
do $$
declare sheet record; year_item jsonb; semester_item jsonb; subject_item jsonb;
        years_out jsonb; semesters_out jsonb; subjects_out jsonb;
        assignments jsonb; assignment_item record; eligible boolean;
begin
 for sheet in select id, data from coordinator_assignment_sheets loop
  years_out := '[]'::jsonb;
  for year_item in select value from jsonb_array_elements(coalesce(sheet.data->'years','[]'::jsonb)) loop
   semesters_out := '[]'::jsonb;
   for semester_item in select value from jsonb_array_elements(coalesce(year_item->'semesters','[]'::jsonb)) loop
    subjects_out := '[]'::jsonb;
    for subject_item in select value from jsonb_array_elements(coalesce(semester_item->'subjects','[]'::jsonb)) loop
     eligible := lower(trim(subject_item->>'name')) in ('skill course iv soft skills','soft skills')
       and lower(subject_item->>'type')='lab'
       and coalesce(jsonb_array_length(coalesce(subject_item->'allowedRoomIds','[]'::jsonb)),0)=0;
     assignments := coalesce(subject_item->'assignments','{}'::jsonb);
     if eligible then
      for assignment_item in select value from jsonb_each(assignments) loop
       if jsonb_typeof(assignment_item.value)='array' and jsonb_array_length(assignment_item.value)>0
         and jsonb_array_length(assignment_item.value)<>1 then eligible := false; end if;
      end loop;
     end if;
     if eligible then
      subject_item := jsonb_set(subject_item,'{type}','"continuous"'::jsonb) || jsonb_build_object('blockLength',3);
     end if;
     subjects_out := subjects_out || jsonb_build_array(subject_item);
    end loop;
    semester_item := jsonb_set(semester_item,'{subjects}',subjects_out);
    semesters_out := semesters_out || jsonb_build_array(semester_item);
   end loop;
   year_item := jsonb_set(year_item,'{semesters}',semesters_out);
   years_out := years_out || jsonb_build_array(year_item);
  end loop;
  update coordinator_assignment_sheets set data=jsonb_set(data,'{years}',years_out) where id=sheet.id;
 end loop;
end $$;

-- The legacy timetable slot table stores expanded occupancy separately. A
-- continuous block reserves the section's classroom, so it has a room entry,
-- but it follows the continuous kind/span rules rather than lab rules.
alter table timetable_slots drop constraint if exists timetable_slots_span_len_check;
alter table timetable_slots add constraint timetable_slots_span_len_check check(span_len between 1 and 6);
create or replace function timetable_generator_occupancy() returns trigger language plpgsql as $$
begin
 if tg_op <> 'INSERT' then
  delete from timetable_generator_resources where version_id=old.version_id and day=old.day and period=old.period
   and ((kind='teacher' and resource=any(old.teachers)) or (kind='room' and resource=any(old.room)));
 end if;
 if tg_op <> 'DELETE' then
  if cardinality(new.teachers)=0 or cardinality(new.room)=0 or new.kind not in ('theory','lab','continuous')
    or new.span_start not between 1 and 6 or new.period not between new.span_start and new.span_start+new.span_len-1
    or (new.kind='lab' and (new.span_len<>3 or new.span_start not in (1,4)))
    or (new.kind='theory' and (new.span_len<>1 or new.span_start<>new.period))
    or (new.kind='continuous' and (new.span_len<2 or new.span_start<>new.period
      or (new.span_start<=3 and new.span_start+new.span_len-1>3)
      or (new.span_start>3 and new.span_start+new.span_len-1>6))) then
   raise exception 'Invalid timetable slot, lab, or continuous block span' using errcode='23514';
  end if;
  insert into timetable_generator_resources(version_id,day,period,kind,resource)
   select new.version_id,new.day,new.period,'teacher',unnest(new.teachers);
  insert into timetable_generator_resources(version_id,day,period,kind,resource)
   select new.version_id,new.day,new.period,'room',unnest(new.room);
 end if;
 return null;
end;
$$;
