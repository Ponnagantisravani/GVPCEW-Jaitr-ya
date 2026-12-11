export function normalizeLabSection(value){
 const clean=String(value??'').trim().replace(/^section\s*/i,'').replace(/\s+/g,' ');
 const suffix=clean.match(/(?:^|[\s_-])([a-z]{1,2}|[a-z]?\d{1,2}[a-z]?)$/i);
 return (suffix?.[1]||clean).toUpperCase();
}

export function labSectionOptions(sections){
 const labels=(Array.isArray(sections)?sections:[]).map(section=>normalizeLabSection(typeof section==='string'?section:section?.name??section?.sectionName));
 return [...new Set(labels.filter(label=>/^(?:[A-Z]{1,2}|[A-Z]?\d{1,2}[A-Z]?)$/.test(label)))];
}
