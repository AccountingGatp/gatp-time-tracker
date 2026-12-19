// PKCE login callback helpers. The browser returns only a short-lived code;
// the verifier stays in Supabase Auth's private desktop session storage.
export const AUTH_PROTOCOL = 'gatptime';
export const AUTH_CALLBACK = AUTH_PROTOCOL + '://auth/callback';
export const GOOGLE_QUERY = Object.freeze({hd:'gatpsolutions.com'});
export const isWorkEmail = value => typeof value === 'string' && /^[^@\s]+@gatpsolutions\.com$/i.test(value.trim());

export function parseGoogleCallback(raw) {
  try {
    if (typeof raw !== 'string' || raw.length > 8192) return null;
    const url = new URL(raw);
    if (url.protocol !== AUTH_PROTOCOL+':' || url.hostname !== 'auth' || url.port ||
        url.pathname !== '/callback' || url.username || url.password) return null;
    const fragment = new URLSearchParams(url.hash.slice(1));
    if (url.searchParams.has('error') || fragment.has('error') || url.searchParams.has('error_code') || fragment.has('error_code')) return {error:'Google sign-in was not completed. Choose your GATP work account and try again.'};
    if (url.hash || url.searchParams.has('access_token') || url.searchParams.has('refresh_token')) return null;
    const codes=url.searchParams.getAll('code');
    if(codes.length !== 1 || !/^[A-Za-z0-9_-]{8,2048}$/.test(codes[0])) return null;
    return {code:codes[0]};
  } catch { return null; }
}

export function isSupabaseAuthorizeUrl(raw, projectUrl) {
  try {
    const url=new URL(raw), base=new URL(projectUrl);
    return url.protocol === 'https:' && url.origin===base.origin && !url.username && !url.password &&
      url.pathname==='/auth/v1/authorize' && url.searchParams.get('provider')==='google';
  } catch {return false;}
}

// A web dashboard can launch the installed application with an email hint.
// This is NOT an authentication credential. The OAuth callback still has to
// complete PKCE and match the hinted, verified company email.
export function parseLaunchLink(raw) {
  try {
    if(typeof raw!=='string'||raw.length>1024)return null;
    const u=new URL(raw);
    if(u.protocol!==AUTH_PROTOCOL+':'||u.hostname!=='auth'||u.port||u.pathname!=='/start'||u.username||u.password||u.hash)return null;
    if([...u.searchParams.keys()].some(k=>k!=='email')||u.searchParams.getAll('email').length!==1)return null;
    const email=u.searchParams.get('email').trim().toLowerCase();
    return isWorkEmail(email)?{email}:null;
  }catch{return null;}
}
export function googleQuery(email,chooseAccount=false) {
  return {...GOOGLE_QUERY,...(isWorkEmail(email)?{login_hint:email.trim().toLowerCase()}:chooseAccount?{prompt:'select_account'}:{})};
}
