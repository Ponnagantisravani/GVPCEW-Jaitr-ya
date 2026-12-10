export function electiveAlignmentKey(blockKey, year, semester, occurrence) {
  return `elective:${String(blockKey || 'default')}:${Number(year)}:${Number(semester)}:${Number(occurrence)}`;
}
