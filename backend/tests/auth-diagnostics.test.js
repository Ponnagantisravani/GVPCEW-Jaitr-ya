import test from 'node:test';
import assert from 'node:assert/strict';
import {authDiagnostic} from '../src/utils/authDiagnostics.js';

test('auth diagnostics are opt-in and serialize only safe role-flow fields',()=>{
 const oldFlag=process.env.AUTH_DIAGNOSTICS,oldInfo=console.info,lines=[];
 const req={method:'GET',get:name=>name==='X-Auth-Diagnostic-Id'?'trace-123456':undefined};
 console.info=(...args)=>lines.push(args.join(' '));
 try{
  delete process.env.AUTH_DIAGNOSTICS;
  authDiagnostic(req,'authorization-decision',{decision:'deny',status:403,requestedRole:'hod',assignedRoles:['faculty'],reason:'requested-role-not-assigned',email:'private@example.com',token:'private-token'});
  assert.equal(lines.length,0);
  process.env.AUTH_DIAGNOSTICS='true';
  authDiagnostic(req,'authorization-decision',{decision:'deny',status:403,requestedRole:'hod',assignedRoles:['faculty'],reason:'requested-role-not-assigned',email:'private@example.com',token:'private-token'});
  assert.equal(lines.length,1);
  assert.match(lines[0],/"traceId":"trace-123456"/);
  assert.match(lines[0],/"assignedRoles":\["faculty"\]/);
  assert.doesNotMatch(lines[0],/private@example.com|private-token/);
 }finally{
  if(oldFlag===undefined)delete process.env.AUTH_DIAGNOSTICS;else process.env.AUTH_DIAGNOSTICS=oldFlag;
  console.info=oldInfo;
 }
});
