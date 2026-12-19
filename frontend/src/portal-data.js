export async function settlePortalRequests(requests) {
 const results=await Promise.allSettled(requests);
 const failures=results.flatMap((result,index)=>result.status==='rejected'?[{index,error:result.reason}]:[]);
 return {failed:failures.length>0,failures,responses:results.map(r=>r.status==='fulfilled'?r.value:{data:{}})};
}
