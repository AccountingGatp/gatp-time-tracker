// PKCE login callback helpers. The browser returns only a short-lived code;
// the verifier stays in Supabase Auth's private desktop session storage.
export const AUTH_PROTOCOL = 'gatptime';
export const AUTH_CALLBACK = AUTH_PROTOCOL + '://auth/callback';
export const GOOGLE_QUERY = Object.freeze({hd:'gatpsolutions.com',prompt:'select_account'});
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
