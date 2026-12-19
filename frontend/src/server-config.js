export const isNativeApp = () => Boolean(globalThis.Capacitor?.isNativePlatform?.());
// Keep native installs connected to the hosted campus API on first launch.
// The editable connection setting remains available if the college moves hosts.
const NATIVE_API_DEFAULT = 'https://gvpcew-jaitr-ya.onrender.com/api';
export function normalizeServerUrl(value) {
 const url = new URL(value.trim());
 if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error('Enter the campus server address, for example https://portal.example.edu/api.');
 const path = url.pathname.replace(/\/+$/, '');
 url.pathname = path || '/api';
 return url.href.replace(/\/$/, '');
}
export function configuredApiUrl() {
 if (!isNativeApp()) return resolveWebApiUrl(import.meta.env?.VITE_API_URL);
 return localStorage.getItem('gvpcew_api_url') || import.meta.env.VITE_NATIVE_API_URL || NATIVE_API_DEFAULT;
}
export function resolveWebApiUrl(value){
 const setting=value?.trim();
 if(!setting)return '/api';
 if(setting.startsWith('/')&&!setting.startsWith('//'))return setting.replace(/\/+$/,'')||'/api';
 return normalizeServerUrl(setting);
}
