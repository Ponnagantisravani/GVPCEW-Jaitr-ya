const empty=()=>({l:'',t:'',p:'',credits:'',ltpc:''});
function load(l,t,p,credits){
 const values=[l,t,p,credits].map(Number);
 if(values.some(value=>!Number.isFinite(value)||value<0||value>99))return empty();
 return {l:String(l),t:String(t),p:String(p),credits:String(credits),ltpc:`${l}-${t}-${p}-${credits}`};
}

export function parseStructureLoad(row){
 // Read only the numeric cells at the end of this course's row. Some PDFs
 // put each cell on its own line and include internal/external/total marks.
 const tail=/((?:\d+(?:\.\d+)?|-)(?:\s+(?:\d+(?:\.\d+)?|-)){3,6})\s*$/.exec(row);
 if(!tail)return empty();
 const values=tail[1].split(/\s+/).map(value=>value==='-'?'0':value);
 if(values.length===6)return load(values[0],'0',values[1],values[5]); // L P + three mark columns + C
 if(values.length===7)return load(values[0],values[1],values[2],values[6]);
 if(values.length===4||values.length===5)return load(values[0],values[1],values[2],values.at(-1));
 return empty();
}

export function parseCourseLoad(lines){
 const text=lines.join(' '),header=/\bL\s*[-/]?\s*(T\s*[-/]?\s*)?P\s*[-/]?\s*(D\s*[-/]?\s*)?C(?:redits?)?\b/i.exec(text);
 if(header){
  const count=2+Number(Boolean(header[1]))+Number(Boolean(header[2]))+1;
  const number='(\\d+(?:\\.\\d+)?)',separator='(?:\\s*[-\u2013\u2014/]\\s*|\\s+)';
  const cells=new RegExp('^\\s*[:=]?\\s*'+Array(count).fill(number).join(separator)).exec(text.slice(header.index+header[0].length));
  if(cells){const values=cells.slice(1);return load(values[0],header[1]?values[1]:'0',values[header[1]?2:1],values.at(-1));}
 }
 // Never treat dates, textbook ISBNs or page references as credits/periods.
 return empty();
}
