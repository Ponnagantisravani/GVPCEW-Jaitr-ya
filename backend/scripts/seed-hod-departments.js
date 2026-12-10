import dotenv from 'dotenv';
import pg from 'pg';
import { readFile } from 'node:fs/promises';
import { getSslConfig } from '../src/utils/dbAdmin.js';

dotenv.config({ path: new URL('../.env', import.meta.url) });
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');

const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  ssl: getSslConfig(process.env.DATABASE_URL, process.env.DATABASE_SSL_MODE)
});
const departmentNames = [
  'Computer Science Engineering',
  'Computer Science Engineering (AI & ML)',
  'Electrical and Electronics Engineering',
  'Electronics and Communication Engineering',
  'Information Technology'
];

try {
  await client.connect();
  await client.query('begin');
  await client.query(await readFile(new URL('../../database/hod-departments.sql', import.meta.url), 'utf8'));

  const granted = await client.query(
    `insert into hod_departments(user_id,department_id,assigned_by)
     select scope.user_id, branch.id, scope.assigned_by
     from hod_departments scope
     join departments cse on cse.id=scope.department_id and cse.name='Computer Science Engineering'
     cross join departments branch
     where branch.name=any($1::text[]) and branch.name<>'Computer Science Engineering'
     on conflict(user_id,department_id) do nothing`,
    [departmentNames]
  );
  await client.query('commit');

  const result = await client.query(
    `select d.name,count(f.id)::int faculty_count
     from departments d left join faculty f on f.department_id=d.id and f.active
     where d.name=any($1::text[]) group by d.name order by d.name`,
    [departmentNames]
  );
  console.log(`Added HOD department access for ${granted.rowCount} department(s) to existing CSE HOD accounts.`);
  console.log(JSON.stringify(result.rows));
} catch (error) {
  await client.query('rollback').catch(() => {});
  throw error;
} finally {
  await client.end();
}
