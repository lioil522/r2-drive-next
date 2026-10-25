import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { DriveCatalog } from '../../worker/durable-objects/drive-catalog';
import type { Env } from '../../worker/types';

// Use real SQLite statements and transactions rather than matching/mocking SQL strings.
export function createSqliteCatalog(db: DatabaseSync): DriveCatalog {
  return new DriveCatalog({ storage: {
    sql: { exec(query: string, ...bindings: SQLInputValue[]) {
      const rows = db.prepare(query).all(...bindings);
      return { toArray: () => rows };
    } },
    transactionSync<T>(callback: () => T): T {
      db.exec('BEGIN');
      try {
        const result = callback();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } } as unknown as DurableObjectState, {} as Env);
}
