import axios from 'axios';
import {readSession, rememberAttendanceLink, roleForPath} from './session.js';
import {configuredApiUrl,normalizeServerUrl,isNativeApp} from './server-config.js';
import {authDiagnostic,authDiagnosticId,diagnosticRoute} from './authDiagnostics.js';
import {createServerReadiness,isServerConnectionError} from './server-readiness.js';
import {createRequestCache} from './request-cache.js';
export {readSession} from './session.js';
export const API_URL = configuredApiUrl();
export const api = axios.create({ baseURL: API_URL, timeout: 30000 });
const requestCache=createRequestCache();
const uncachedGet=api.get.bind(api);
api.get=(url,config={})=>{
 const role=roleForPath(globalThis.window?.location?.pathname||'');
 const params=config.params instanceof URLSearchParams?config.params.toString():Object.entries(config.params||{}).sort(([a],[b])=>a.localeCompare(b));
 const key=JSON.stringify([config.baseURL||api.defaults.baseURL,readSession()?.token,role,config.headers||{},url,params]);
 return requestCache.get(key,url.split('?')[0],()=>uncachedGet(url,config),config);
};
export const clearApiCache=()=>requestCache.clear();
const wakeListeners=new Set();let serverWaiting=false;
function showServerWaiting(value){serverWaiting=value;for(const listener of wakeListeners)listener(value);}
export function subscribeServerWake(listener){wakeListeners.add(listener);listener(serverWaiting);return()=>wakeListeners.delete(listener);}
const ensureServerReady=createServerReadiness({
 onWaiting:showServerWaiting,
 probe:async base=>{
  const response=await axios.get(base.replace(/\/$/,'')+'/health',{timeout:90000});
  if(response.data?.service!=='gvpcew-attendance-backend'||response.data?.database!=='ok')throw new Error('The server address did not return a healthy campus API. Check the API server address.');
 }
});
export function setCampusServer(value) {
 requestCache.clear();
 const url=normalizeServerUrl(value);
 if (url !== api.defaults.baseURL) localStorage.removeItem('gvpcew_session');
 localStorage.setItem('gvpcew_api_url',url);
 api.defaults.baseURL=url;
}
api.interceptors.request.use(async config => {
  if (isNativeApp() && !api.defaults.baseURL) throw Error('Enter the campus server address before signing in.');
  try{await ensureServerReady(config.baseURL||api.defaults.baseURL);}catch(error){error.isReadinessError=true;throw error;}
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
  if(!['get','head'].includes(response.config?.method||'get'))requestCache.clear();
  authDiagnostic('api-response',{method:(response.config?.method||'get').toUpperCase(),route:diagnosticRoute(response.config?.url),status:response.status});
  if (!response.data || typeof response.data !== 'object' || Array.isArray(response.data)) throw Error('The server address did not return a campus API response. Check the campus server address.');
  return response;
}, async error => {
  if(!['get','head'].includes(error.config?.method||'get'))requestCache.clear();
  authDiagnostic('api-response',{method:(error.config?.method||'get').toUpperCase(),route:diagnosticRoute(error.config?.url),status:error.response?.status||0,networkError:!error.response});
  if (error.response?.status === 401 && !error.config?.url?.startsWith('/auth/')) {
    rememberAttendanceLink();
    localStorage.removeItem('gvpcew_session');
    window.location.replace('/index.html');
  }
  const config=error.config;
  // Reads can be replayed once. Writes are never replayed after dispatch: the
  // server may already have committed an upload when its response was lost.
  if(config&&!error.isReadinessError&&!config._connectionRetry&&['get','head'].includes(config.method||'get')&&isServerConnectionError(error)){
    config._connectionRetry=true;config.timeout=Math.max(config.timeout||30000,90000);
    showServerWaiting(true);
    try{return await api.request(config);}finally{showServerWaiting(false);}
  }
  return Promise.reject(error);
});
