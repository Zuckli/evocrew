import { Database } from './index.js';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
export function testDatabase(): Database {
  const url=process.env.TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55491/harness_test';
  if(new URL(url).pathname!=='/harness_test') throw new Error('integration tests only allowed on harness_test');
  return new Database(url,`test_${randomUUID().replaceAll('-','')}`,10,resolve(process.cwd(),'packages/db/migrations'));
}
export async function destroyTestDatabase(db: Database): Promise<void> {
  if(!db.schema.startsWith('test_')) throw new Error('test schema guard');
  const url=db.pool.options.connectionString;
  if(!url||new URL(url).pathname!=='/harness_test')throw new Error('cleanup database guard');
  // Drain every request before DDL; DROP interleaved with snapshot joins can deadlock.
  await db.close();
  const cleanup=new Database(url,'public',1);
  try{await cleanup.query(`DROP SCHEMA "${db.schema}" CASCADE`);}finally{await cleanup.close();}
}
