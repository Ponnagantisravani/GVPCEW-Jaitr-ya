# Cross-year timetable reservation test plan

Run these against a disposable PostgreSQL database after applying
`database/timetable-reservations.sql`. Use II, III and IV CSE sections that
share the same teacher and room pool.

The migration maps versioned schedules and canonical manual timetable rows.
If the retired text-only `timetable_versions` table contains published
versions, it aborts with their IDs and names instead of guessing section,
teacher, and room IDs. Those records need an explicit mapping before retrying.

1. **Teacher shared by II and III CSE**
   Publish a timetable for III CSE with Indu on Monday period 2. Generate II
   CSE and confirm Monday period 2 is unavailable to Indu; the availability
   panel lists the III CSE class and reduces her free weekly slots. Try
   publishing a stale II draft that uses that slot and confirm it returns a
   conflict without changing either published timetable.
2. **Split lab uses two labs at once**
   Generate a three-period lab block with two assigned teachers and two
   different lab rooms. Confirm group A and B each have one teacher and one
   room, and reservations exist for both groups in all three consecutive
   periods.
3. **Third group rejected**
   Add a reservation with `lab_group='C'`; the CHECK constraint must reject
   it. Also attempt a third simultaneous CSE lab group in a room already
   reserved; the room unique index must reject it.
4. **Normal class collides with a lab group**
   Reserve Year III section 1 as lab group A on Tuesday period 3, then insert
   a normal class in the same batch/year/section/day/period. The section
   cross-group trigger must reject it. Reverse the insertion order too.
5. **8:30 limit across years**
   Publish one 8:30 class for a teacher in Year III. Generate Year II with the
   same teacher and verify all first-period placements are excluded for the
   week. Publishing a stale draft must fail revalidation.
6. **Publish race**
   Create two drafts for different years that claim the same teacher or room
   and same day/period. Publish them concurrently. Exactly one transaction
   should commit; the other should return a conflict and leave no partial
   reservation or compatibility rows.
7. **Backfill conflict report**
   Seed two currently published classes using the same teacher (and then the
   same room) in the same day/period. Apply the migration and verify it
   aborts with each conflicting resource and both batch/year/section/source
   records in the error. Confirm the transaction leaves no partial migration.
8. **Draft isolation and modes**
   Generate drafts repeatedly and confirm no reservation rows are written.
   Generate one year and confirm published other-year claims are blocked.
   Generate all years together and confirm all selected years are in the one
   solve and resource collisions are prevented within that solve.
9. **Legacy paths**
   Publish a manual timetable row through `/api/timetables/publish` and
   `/api/timetables/publish-grid`; verify each writes the mirrored reservation
   in the same transaction. Verify the legacy text-only `timetable_slots`
   publish route returns a clear 409 and direct status updates are rejected.
