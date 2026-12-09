const enabled=()=>{
  try{return globalThis.sessionStorage?.getItem('gvpcew_auth_diagnostics')==='true';}
  catch{return false;}
};

export function authDiagnosticId(){
  if(!enabled())return null;
  try{
    let id=sessionStorage.getItem('gvpcew_auth_diagnostic_id');
    if(!id){id=globalThis.crypto?.randomUUID?.()||`${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;sessionStorage.setItem('gvpcew_auth_diagnostic_id',id);}
    return /^[a-zA-Z0-9-]{8,80}$/.test(id)?id:null;
  }catch{return null;}
}

export function authDiagnostic(event,details={}){
  const traceId=authDiagnosticId();
  if(!traceId)return;
  const safe={traceId,event};
  const rolePattern=/^(admin|faculty|academic[_ -]?coordinator|hod|head of department|student|student[_ -]?coordinator)$/i;
  for(const key of ['recognizedRoles','reportedRoles'])if(Array.isArray(details[key]))safe[key]=details[key].filter(role=>typeof role==='string'&&rolePattern.test(role)).slice(0,10);
  for(const key of ['expectedRole','activeRole','selectedRole'])if(typeof details[key]==='string'&&rolePattern.test(details[key]))safe[key]=details[key];
  if(typeof details.destination==='string'&&Object.values({admin:'/admin.html',faculty:'/faculty.html',academic:'/academic-coordinator.html',hod:'/hod.html',student:'/student.html',studentCoordinator:'/student-coordinator.html','login':'/index.html'}).includes(details.destination))safe.destination=details.destination;
  if(typeof details.route==='string')safe.route=diagnosticRoute(details.route);
  if(typeof details.method==='string'&&/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i.test(details.method))safe.method=details.method.toUpperCase();
  if(Number.isInteger(details.status)&&details.status>=0&&details.status<=599)safe.status=details.status;
  if(Number.isInteger(details.reportedRoleCount)&&details.reportedRoleCount>=0&&details.reportedRoleCount<=100)safe.reportedRoleCount=details.reportedRoleCount;
  if(typeof details.networkError==='boolean')safe.networkError=details.networkError;
  console.info('[gvpcew-auth-diagnostic]',safe);
}

export function diagnosticRoute(value=''){
  const path=String(value).split('?')[0];
  return path.split('/').map(part=>/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(part)||/^\d+$/.test(part)?':id':part).join('/');
}
