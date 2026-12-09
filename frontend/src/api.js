import axios from 'axios';
import {readSession, rememberAttendanceLink, roleForPath} from './session.js';
import {configuredApiUrl,normalizeServerUrl,isNativeApp} from './server-config.js';
import {authDiagnostic,authDiagnosticId,diagnosticRoute} from './authDiagnostics.js';
export {readSession} from './session.js';
export const API_URL = configuredApiUrl();
export const api = axios.create({ baseURL: API_URL, timeout: 30000 });
export function setCampusServer(value) {
 const url=normalizeServerUrl(value);
 if (url !== api.defaults.baseURL) localStorage.removeItem('gvpcew_session');
 localStorage.setItem('gvpcew_api_url',url);
 api.defaults.baseURL=url;
}
api.interceptors.request.use(config => {
  if (isNativeApp() && !api.defaults.baseURL) throw Error('Enter the campus server address before signing in.');
  const token = readSession()?.token;
  if (token && !config.headers.Authorization) config.headers.Authorization = 'Bearer ' + token;
  const role=roleForPath(window.location.pathname);
  if(role && (!config.url?.startsWith('/auth/') || config.url==='/auth/context')) config.headers['X-Portal-Role']=role;
  const traceId=authDiagnosticId();
  if(traceId)config.headers['X-Auth-Diagnostic-Id']=traceId;
  authDiagnostic('api-request',{method:(config.method||'get').toUpperCase(),route:diagnosticRoute(config.url),activeRole:role||null});
  return config;
});
api.interceptors.response.use(response => {
  authDiagnostic('api-response',{method:(response.config?.method||'get').toUpperCase(),route:diagnosticRoute(response.config?.url),status:response.status});
  if (!response.data || typeof response.data !== 'object' || Array.isArray(response.data)) throw Error('The server address did not return a campus API response. Check the campus server address.');
  return response;
}, error => {
  authDiagnostic('api-response',{method:(error.config?.method||'get').toUpperCase(),route:diagnosticRoute(error.config?.url),status:error.response?.status||0,networkError:!error.response});
  if (error.response?.status === 401 && !error.config?.url?.startsWith('/auth/')) {
    rememberAttendanceLink();
    localStorage.removeItem('gvpcew_session');
    window.location.replace('/index.html');
  }
  return Promise.reject(error);
});
