import {readdir,readFile,writeFile} from 'node:fs/promises';
const directory=new URL('../src/routes/',import.meta.url),routes=[];
for(const file of await readdir(directory)){
 if(!file.endsWith('.js'))continue;
 const source=await readFile(new URL(file,directory),'utf8');
 const matches=[...source.matchAll(/(\w+Router)\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g)];
 matches.forEach((match,index)=>{
  const body=source.slice(match.index,matches[index+1]?.index??source.length);
  routes.push({file,router:match[1],method:match[2].toUpperCase(),path:match[3],line:source.slice(0,match.index).split('\n').length,
   directQuerySites:[...body.matchAll(/\b(?:pool|db|client)\.query\(/g)].length,
   loopReviewCandidate:/for\s*\([^)]*\)[\s\S]{0,1000}?await\s+(?:pool|db|client)\.query/.test(body)});
 });
}
await writeFile(new URL('../../docs/performance-route-inventory.json',import.meta.url),JSON.stringify({note:'Static inventory, not executed query counts. Includes direct query sites and loop candidates; SQL in helpers/auth and conditional paths is measured by request timing logs.',routes},null,2));
console.log('Inventoried routes:',routes.length);
