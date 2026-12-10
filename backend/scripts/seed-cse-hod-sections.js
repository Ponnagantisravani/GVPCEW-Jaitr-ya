import dotenv from 'dotenv';
import pg from 'pg';
import { getSslConfig } from '../src/utils/dbAdmin.js';

dotenv.config({ path: new URL('../.env', import.meta.url) });

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');

const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  ssl: getSslConfig(process.env.DATABASE_URL, process.env.DATABASE_SSL_MODE)
});

try {
  await client.connect();
  await client.query('begin');
  const department = (await client.query(
    `select id from departments where lower(trim(name))='computer science engineering' limit 1`
  )).rows[0];
  if (!department) throw new Error('Computer Science Engineering department is missing.');

  const faculty = await client.query(
    `update faculty f set department_id=$1
     from users u
     where u.id=f.user_id and f.active and u.active and f.department_id is null
       and (u.role='faculty' or exists(
         select 1 from user_roles r where r.user_id=u.id and r.role='faculty'
       ))`,
    [department.id]
  );

  let sections = 0;
  for (let year = 1; year <= 4; year++) {
    for (let semester = (year - 1) * 2 + 1; semester <= year * 2; semester++) {
      for (const name of ['1', '2', '3', '4']) {
        const result = await client.query(
          `insert into academic_sections(department_id,year_number,semester_number,section_name,academic_year)
           values($1,$2,$3,$4,'2026-2027') on conflict do nothing returning id`,
          [department.id, year, semester, name]
        );
        sections += result.rowCount;
      }
    }
  }

  await client.query('commit');
  const totals = await client.query(
    `select
       (select count(*)::int from faculty f join users u on u.id=f.user_id
        where f.department_id=$1 and f.active and u.active
          and (u.role='faculty' or exists(select 1 from user_roles r where r.user_id=u.id and r.role='faculty'))) faculty_count,
       (select count(*)::int from academic_sections where department_id=$1 and academic_year='2026-2027') section_count`,
    [department.id]
  );
  console.log(`Assigned ${faculty.rowCount} unassigned active faculty profiles to CSE.`);
  console.log(`Added ${sections} CSE section records (1–4 for each semester, academic year 2026-2027).`);
  console.log(`CSE now has ${totals.rows[0].faculty_count} active faculty profiles and ${totals.rows[0].section_count} section records for 2026-2027.`);
} catch (error) {
  await client.query('rollback').catch(() => {});
  throw error;
} finally {
  await client.end();
}
