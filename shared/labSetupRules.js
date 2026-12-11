export function labBlocksPerSection(subject = {}) {
  const configured = Number(subject.labBlocksPerWeek);
  if (Number.isFinite(configured) && configured > 0) return Math.ceil(configured);
  const contactPeriods = Math.max(0, Number(subject.periodsPerWeek) || 0);
  return Math.ceil(contactPeriods / 3);
}

export function labDemandBlocks(subject = {}) {
  const sections = Array.isArray(subject.sections) ? subject.sections : [];
  const batches = sections.reduce((total, section) => {
    const size = Math.max(1, Number(section.studentCount) || 60);
    const batchSize = Math.max(1, Number(section.batchSize) || 60);
    return total + Math.max(1, Math.ceil(size / batchSize));
  }, 0);
  return labBlocksPerSection(subject) * batches;
}
