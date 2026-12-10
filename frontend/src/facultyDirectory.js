import {api} from './api.js';
const cache=new Map();
export async function getFaculty(options={}){const params={...options},key=JSON.stringify(params),entry=cache.get(key);if(entry&&Date.now()-entry.at<30000)return entry.value;const request=api.get('/faculty',{params}).then(response=>response.data);cache.set(key,{at:Date.now(),value:request});try{return await request;}catch(error){cache.delete(key);throw error;}}
export function invalidateFacultyCache(){cache.clear();}
export function normalizeFacultySearch(value){return String(value||'').normalize('NFKD').replace(/\p{M}/gu,'').replace(/\b(?:dr|doctor|mr|mrs|ms|miss|prof|professor)\.?\s*/giu,'').toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu,'');}
export function facultyInitials(name){const words=String(name||'').replace(/^\s*(?:dr|doctor|mr|mrs|ms|miss|prof|professor)\.?\s*/i,'').match(/[\p{L}\p{N}]+/gu)||[];return words.map(word=>Array.from(word)[0]).join('').toUpperCase()||'?';}
