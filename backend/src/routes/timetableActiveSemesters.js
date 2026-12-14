import { Router } from '../utils/router.js';
import { requireAuth, allowRoles } from '../middleware/auth.js';
import { pool } from '../config/db.js';
import { requireDepartment } from '../services/academicAccess.js';

export const timetableActiveSemestersRouter = Router();
timetableActiveSemestersRouter.use(requireAuth, allowRoles('academic_coordinator'));

timetableActiveSemestersRouter.get('/active-semesters', async (req, res) => {
  const { departmentId, program = 'B.Tech', academicYear } = req.query;
  await requireDepartment(req, departmentId);
  if (!academicYear) return res.status(400).json({ message: 'Choose an academic year.' });

  const result = await pool.query(`
    select y.year_number,a.semester_number,
      exists(
        select 1 from timetable_schedule_versions v
        where v.department_id=y.department_id and v.academic_year=$3
          and v.semester_number between (y.year_number-1)*2+1 and y.year_number*2
      ) has_versions
    from (
      select 1 year_number,$1::uuid department_id union all
      select 2,$1::uuid union all select 3,$1::uuid union all select 4,$1::uuid
    ) y
    left join timetable_active_semesters a on a.department_id=y.department_id
      and a.program=$2 and a.academic_year=$3 and a.year_number=y.year_number
    order by y.year_number`, [departmentId, program, academicYear]);
  res.json({
    activeSemesters: Object.fromEntries(result.rows.map(row => [row.year_number, row.semester_number])),
    years: result.rows
  });
});

timetableActiveSemestersRouter.put('/active-semesters', async (req, res) => {
  const { departmentId, program = 'B.Tech', academicYear, activeSemesters } = req.body || {};
  await requireDepartment(req, departmentId);
  if (!academicYear || !activeSemesters || typeof activeSemesters !== 'object' || Array.isArray(activeSemesters)) {
    return res.status(400).json({ message: 'Provide programme, academic year, and active semester for each year.' });
  }

  const yearsWithExistingTimetables = [];
  for (const [key, value] of Object.entries(activeSemesters)) {
    const year = Number(key), semester = Number(value);
    if (!Number.isInteger(year) || year < 1 || year > 4 || ![year * 2 - 1, year * 2].includes(semester)) {
      return res.status(400).json({ message: `Year ${year} must use semester ${year * 2 - 1} or ${year * 2}.` });
    }
    const existing = await pool.query(
      'select 1 from timetable_schedule_versions where department_id=$1 and academic_year=$2 and semester_number between $3 and $4 limit 1',
      [departmentId, academicYear, (year - 1) * 2 + 1, year * 2]
    );
    if (existing.rowCount) yearsWithExistingTimetables.push(year);
    await pool.query(`
      insert into timetable_active_semesters(department_id,program,academic_year,year_number,semester_number,updated_by)
      values($1,$2,$3,$4,$5,$6)
      on conflict(department_id,program,academic_year,year_number) do update
        set semester_number=excluded.semester_number,updated_by=excluded.updated_by,updated_at=now()`,
    [departmentId, program, academicYear, year, semester, req.user.sub]);
  }
  res.json({ saved: true, yearsWithExistingTimetables });
});
