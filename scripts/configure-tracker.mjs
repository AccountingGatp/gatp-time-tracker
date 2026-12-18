import { publicConfig } from './config.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
const file = new URL('../tracker/src/config.json', import.meta.url);
const existing = JSON.parse(readFileSync(file, 'utf8'));
const hasEnvironment = !!(process.env.SUPABASE_URL || process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY);
const config = hasEnvironment ? publicConfig() : publicConfig({
  SUPABASE_URL: existing.supabaseUrl,
  SUPABASE_PUBLISHABLE_KEY: existing.supabaseAnonKey,
});
writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
console.log('Tracker public configuration generated.');
