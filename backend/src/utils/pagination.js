export function pagination(query={},defaultLimit=100){
 const limit=query.limit===undefined?defaultLimit:Number(query.limit),offset=query.offset===undefined?0:Number(query.offset);
 if(!Number.isInteger(limit)||limit<1||limit>500||!Number.isInteger(offset)||offset<0||offset>1000000)throw Object.assign(new Error('Use limit 1–500 and a nonnegative offset up to 1000000.'),{status:400});
 return {limit,offset};
}
export function pageResult(rows,page){return {rows:rows.slice(0,page.limit),pagination:{...page,hasMore:rows.length>page.limit,nextOffset:page.offset+page.limit}};}
