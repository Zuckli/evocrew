import { Database } from './index.js';
const url=process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL required');
const direction=process.argv[2] ?? 'up';
if (direction!=='up' && direction!=='down') throw new Error('usage: npm run db:migrate -- up|down');
const db=new Database(url,process.env.DB_SCHEMA ?? 'harness');
try { await db.migrate(direction); console.log(`migration ${direction} complete (${db.schema})`); } finally { await db.close(); }
