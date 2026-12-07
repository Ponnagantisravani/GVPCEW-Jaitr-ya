export function facultyLabel(faculty) {
  const name = String(faculty?.full_name || '').trim();
  const shortForm = String(faculty?.short_form || '').trim();
  return shortForm ? `${name} (${shortForm})` : name;
}
