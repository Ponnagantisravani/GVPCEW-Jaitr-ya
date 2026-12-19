export const productionMigrations = [
 'schema.sql','syllabus.sql','production.sql','bluetooth-attendance.sql',
 'reminders.sql','academic-access.sql','hod-departments.sql','assignment-marks.sql',
 'mobile-attendance.sql','mobile-attendance-fcm.sql','mobile-attendance-ble.sql',
 'mobile-attendance-lifecycle.sql','mobile-attendance-blink.sql','subject-attendance.sql','hod-preferences.sql','hod-direct-assignments.sql',
 // Timetable, room, and reservation migrations have a dependency chain:
 // room data precedes version events, room restrictions follow events,
 // and reservation backfill follows both.
 'timetable-configuration.sql','timetable-manual-inputs.sql','coordinator-assignment-sheets.sql',
 'timetable-active-semesters.sql','room-allotments.sql','room-facilities.sql','room-pool-shared-years.sql','timetable-schedule-versions.sql',
 'room-restrictions.sql','timetable-reservations.sql','faculty-manual-teachers.sql','lab-setup.sql','lab-course-review.sql',
 'timetable-rule-registry.sql','timetable-generator.sql','continuous-subjects.sql','faculty-master-cleanup.sql',
 'timetable-rules-v2.sql','rooms-labs-step3.sql','lab-setup-hod-sync.sql','room-count-rule.sql','room-count-plan-modes.sql','timetable-node-api.sql','timetable-teacher-rules-ui.sql','timetable-teacher-rule-limits.sql','timetable-flow-complete.sql','rules-and-checks-defaults.sql','room-count-n-minus-1-and-away-blocks.sql','timetable-lab-start-period-fix.sql','timetable-lab-start-period-fix-v2.sql','timetable-run-metadata.sql','hod-syllabus-versions.sql','hod-syllabus-single-structure.sql','performance-lab-schema.sql','performance-indexes.sql',
 'timetable-coordinator-layer.sql'
];
