-- Department options for the HOD syllabus, preferences, and assignments workflow.
insert into departments(name) values
 ('Computer Science Engineering (AI & ML)'),
 ('Electrical and Electronics Engineering'),
 ('Electronics and Communication Engineering'),
 ('Information Technology')
on conflict(name) do nothing;
