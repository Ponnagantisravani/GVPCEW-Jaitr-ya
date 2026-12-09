import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { RoleDashboard } from '../src/RoleDashboards.jsx';
import '../css/admin.css';
import {readSession, rememberAttendanceLink, destinationForRole, preferredRole, rolePaths} from '../src/session.js';
import {api} from '../src/api.js';
import {authDiagnostic} from '../src/authDiagnostics.js';

export const paths=rolePaths;
class DashboardRenderBoundary extends React.Component {
  state={error:null};
  static getDerivedStateFromError(error){return {error};}
  componentDidCatch(error){console.error('Dashboard render failed:',error);}
  render(){return this.state.error?React.createElement('main',{role:'alert',style:{padding:'24px',fontFamily:'system-ui'}},React.createElement('h1',null,'Dashboard could not load'),React.createElement('p',null,String(this.state.error?.message||this.state.error)),React.createElement('button',{onClick:()=>window.location.reload()},'Reload dashboard')):this.props.children;}
}
export function mountDashboard(expectedRole){
  function Page(){
    const [session,setSession]=useState(null),[error,setError]=useState(''),[attempt,setAttempt]=useState(0);
    const roles=session?.user?.roles||session?.roles||[session?.user?.role||session?.role].filter(Boolean);
    const [active,setActive]=useState(expectedRole==='student' && new URLSearchParams(window.location.search).has('attendanceCode') ? 'Mark Attendance' : 'Dashboard');
    useEffect(()=>{
      let alive=true,controller;
      const verify=async()=>{
        controller?.abort();controller=new AbortController();setError('');
        const saved=readSession();
        setSession(previous=>previous?.token===saved?.token?previous:null);
        if(!saved){rememberAttendanceLink();window.location.replace('/index.html');return;}
        authDiagnostic('dashboard-route-entry',{expectedRole,recognizedRoles:saved.user.roles,activeRole:saved.activeRole||null,route:window.location.pathname});
        try{
          const {data}=await api.get('/auth/me',{signal:controller.signal,headers:{Authorization:'Bearer '+saved.token}});
          if(!alive||readSession()?.token!==saved.token)return;
          const target=preferredRole(data.user,expectedRole);
          authDiagnostic('dashboard-role-check',{expectedRole,reportedRoles:Array.isArray(data.user?.roles)?data.user.roles.filter(role=>typeof role==='string'&&/^(admin|faculty|academic[_ -]?coordinator|hod|head of department|student|student[_ -]?coordinator)$/i.test(role)).slice(0,10):null,recognizedRoles:data.user?.roles,selectedRole:target||null});
          if(!target){localStorage.removeItem('gvpcew_session');window.location.replace('/index.html');return;}
          const verified={token:saved.token,user:data.user,activeRole:preferredRole(data.user,saved.activeRole)};
          const encoded=JSON.stringify(verified);
          if(localStorage.getItem('gvpcew_session')!==encoded)localStorage.setItem('gvpcew_session',encoded);
          if(target!==expectedRole){const destination=destinationForRole(target);authDiagnostic('dashboard-role-redirect',{expectedRole,selectedRole:target,destination});window.location.replace(destination);return;}
          setSession(verified);
        }catch(e){
          if(!alive||e.code==='ERR_CANCELED')return;
          authDiagnostic('dashboard-verification-failure',{expectedRole,status:e.response?.status||0,networkError:!e.response});
          setSession(null);
          if(e.response?.status===401){localStorage.removeItem('gvpcew_session');window.location.replace('/index.html');}
          else {
            const status=e.response?.status;
            const detail=e.response?.data?.message;
            setError(status
              ? `Dashboard access check failed (${status})${detail?`: ${detail}`:'. Please retry.'}`
              : e.code==='ECONNABORTED'
                ? 'The campus server took too long to respond. Check the connection and retry.'
                : 'Could not reach the campus API. Check the server connection and retry.');
          }
        }
      };
      const changed=e=>{if(e.key==='gvpcew_session')verify();};
      verify();window.addEventListener('storage',changed);window.addEventListener('focus',verify);window.addEventListener('pageshow',verify);
      return()=>{alive=false;controller?.abort();window.removeEventListener('storage',changed);window.removeEventListener('focus',verify);window.removeEventListener('pageshow',verify);};
    },[attempt]);
    if(!session)return React.createElement('main',null,React.createElement('p',{role:error?'alert':'status'},error||'Verifying your dashboard access...'),error&&React.createElement('button',{onClick:()=>setAttempt(v=>v+1)},'Retry'));
    if(!roles.includes(expectedRole)){window.location.replace(paths[roles[0]]||'/index.html');return null;}
    const logout=async()=>{try{await api.post('/auth/logout');localStorage.removeItem('gvpcew_session');window.location.replace('/index.html');}catch(e){if(e.response?.status===401){localStorage.removeItem('gvpcew_session');window.location.replace('/index.html');}else window.alert('Could not revoke your session. Check your connection and try signing out again.');}};
    const changeRole=role=>{if(roles.includes(role)){localStorage.setItem('gvpcew_session',JSON.stringify({...session,activeRole:role}));window.location.assign(destinationForRole(role));}};
    return React.createElement(DashboardRenderBoundary,null,React.createElement(RoleDashboard,{key:session.user.id,role:expectedRole,name:session.user?.fullName||'GVPCEW User',active,onNavigate:setActive,onLogout:logout,onRoleChange:changeRole,roles}));
  }
  createRoot(document.getElementById('root')).render(React.createElement(Page));
}
