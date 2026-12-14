// Published periods grant teaching access across both versioned generated
// timetables and legacy live rows. An explicit assignment remains available
// until that particular subject has published teaching periods.
export const teachingAssignments = `(
  select distinct on (st.faculty_id, es.academic_section_id, e.subject_id)
    e.id, st.faculty_id, es.academic_section_id, e.subject_id, 'active'::text status
  from timetable_schedule_events e
  join timetable_schedule_versions v on v.id=e.version_id and v.status='published'
  join timetable_schedule_event_sections es on es.event_id=e.id
  join timetable_schedule_event_staff st on st.event_id=e.id
  where e.subject_id is not null
  union
  select distinct on (t.faculty_id, t.academic_section_id, t.subject_id)
    t.id, t.faculty_id, t.academic_section_id, t.subject_id, 'active'::text status
  from timetable t
  where t.status='published'
)`;

export const effectiveFacultyAssignments = `(select * from ${teachingAssignments} published_assignments
  union all
  select fa.id,fa.faculty_id,fa.academic_section_id,fa.subject_id,fa.status
  from faculty_section_assignments fa where fa.status='active' and not exists(
    select 1 from ${teachingAssignments} live where live.academic_section_id=fa.academic_section_id
    and live.subject_id=fa.subject_id))`;
