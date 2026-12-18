// Both Vercel and GitHub Actions generate only public client configuration.
export function publicConfig(env = process.env) {
  const url = (env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = (env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY || '').trim();
  if (!url || !key) throw new Error('Set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY (or SUPABASE_ANON_KEY).');
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash)
    throw new Error('SUPABASE_URL must be an HTTPS project origin.');
  let isPublic = /^sb_publishable_[A-Za-z0-9_-]+$/.test(key);
  if (!isPublic) {
    try {
      const payload = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8'));
      isPublic = key.split('.').length === 3 && payload.role === 'anon';
    } catch {}
  }
  if (!isPublic) throw new Error('Use only the Supabase publishable or legacy anon key, never a secret/service-role key.');
  return { supabaseUrl: url, supabaseAnonKey: key };
}
