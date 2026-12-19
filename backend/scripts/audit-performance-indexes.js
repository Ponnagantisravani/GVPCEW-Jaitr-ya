import {readFile,writeFile} from 'node:fs/promises';
import {pool} from '../src/config/db.js';
try{
 const tables=(await pool.query(`select relname table_name,n_live_tup estimated_rows,pg_total_relation_size(relid)::text bytes from pg_stat_user_tables where schemaname=current_schema() order by pg_total_relation_size(relid) desc`)).rows;
 const columns=(await pool.query('select table_name,column_name from information_schema.columns where table_schema=current_schema()')).rows;
 const indexes=(await pool.query(`select t.relname table_name,i.relname index_name,pg_get_expr(x.indpred,x.indrelid) predicate,
  array(select a.attname::text from unnest(x.indkey) with ordinality k(num,position) join pg_attribute a on a.attrelid=t.oid and a.attnum=k.num where k.position<=x.indnkeyatts order by k.position) columns
  from pg_index x join pg_class t on t.oid=x.indrelid join pg_class i on i.oid=x.indexrelid join pg_namespace n on n.oid=t.relnamespace where n.nspname=current_schema() and x.indisvalid`)).rows;
 const sql=await readFile(new URL('../../database/performance-indexes.sql',import.meta.url),'utf8'),candidates=[];
 for(const match of sql.matchAll(/CREATE INDEX IF NOT EXISTS (\w+) ON (\w+)\(([^)]+)\)(?: WHERE ([^;]+))?;/g)){
  const [,name,table,list,predicate]=match,keys=list.split(',').map(value=>value.trim().split(/\s+/)[0]);
  const missing=keys.filter(key=>!columns.some(col=>col.table_name===table&&col.column_name===key));
  const norm=value=>String(value||'').replace(/[()\s]/g,'').toLowerCase();
  const covering=indexes.find(index=>index.table_name===table&&keys.every((key,i)=>key===index.columns[i])&&(!index.predicate||norm(index.predicate)===norm(predicate)));
  candidates.push({name,table,keys,missing,coveredBy:covering?.index_name||null});
 }
 const report={tables,candidates};
 await writeFile(new URL('../../docs/performance-index-audit.json',import.meta.url),JSON.stringify(report,null,2));
 console.log(JSON.stringify(candidates,null,2));
 if(candidates.some(candidate=>candidate.missing.length))process.exitCode=1;
}finally{await pool.end();}
