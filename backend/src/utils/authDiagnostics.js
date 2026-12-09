export function authDiagnostic(req,event,details={}){
 if(process.env.AUTH_DIAGNOSTICS!=='true')return;
 const raw=req.get?.('X-Auth-Diagnostic-Id')||'';
 const traceId=/^[a-zA-Z0-9-]{8,80}$/.test(raw)?raw:undefined;
 const safe={};
 for(const key of ['roles','assignedRoles'])if(Array.isArray(details[key]))safe[key]=details[key].filter(role=>typeof role==='string'&&/^(admin|faculty|academic_coordinator|hod|student|student_coordinator)$/i.test(role)).slice(0,10);
 if(typeof details.hodAssigned==='boolean')safe.hodAssigned=details.hodAssigned;
 if(['allow','deny'].includes(details.decision))safe.decision=details.decision;
 if([200,401,403].includes(details.status))safe.status=details.status;
 if(['admin','faculty','academic_coordinator','hod','student','student_coordinator'].includes(details.requestedRole))safe.requestedRole=details.requestedRole;
 if(['no-assigned-roles','account-not-found-or-inactive','requested-role-not-assigned'].includes(details.reason))safe.reason=details.reason;
 console.info(JSON.stringify({kind:'auth-diagnostic',traceId,event,method:req.method,...safe}));
}
