import {facultyInitials} from './facultyDirectory.js';
export function facultyLabel(faculty) {
  const name = String(faculty?.full_name || '').trim();
  const shortForm = String(faculty?.short_form || '').trim()||facultyInitials(name);
  return `${name} (${shortForm})${faculty?.is_external&&faculty?.department?` · ${faculty.department}`:''}`;
}
