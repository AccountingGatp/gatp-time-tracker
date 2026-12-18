import { publicConfig } from './config.mjs';
import { writeFileSync } from 'node:fs';
writeFileSync(new URL('../tracker/src/config.json', import.meta.url), JSON.stringify(publicConfig(), null, 2) + '\n');
console.log('Tracker public configuration generated.');
