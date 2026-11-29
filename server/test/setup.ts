import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, StatementSync } from 'node:sqlite';
import type { Database, QueryResult, Statement, Env } from '../src/types.ts';
import worker from '../src/index.ts';

class SQLiteStatement implements Statement {
  readonly statement: StatementSync;
  values: SQLInputValue[] = [];

  constructor(statement: StatementSync) {
    this.statement = statement;
  }

  bind(...values: SQLInputValue[]): Statement {
    this.values = values;
    return this;
  }

  async first<T>(): Promise<T | null> {
    return (this.statement.get(...this.values) as T | undefined) ?? null;
  }

  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.statement.all(...this.values) as T[] };
  }

  execute(): QueryResult {
    return { meta: { changes: Number(this.statement.run(...this.values).changes) } };
  }

  async run(): Promise<QueryResult> {
    return this.execute();
  }
}

export function fixture(overrides: Partial<Env> = {}) {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  const DB: Database = {
    prepare: sql => new SQLiteStatement(sqlite.prepare(sql)),
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const result = statements.map(item => (item as SQLiteStatement).execute());
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const env: Env = { DB, SITE_ORIGIN: 'https://touxianta.top', AUTH_SECRET: 'local-test-only-secret-of-at-least-32-characters', ...overrides };
  function call(method: string, path: string, input?: object, cookie?: string, origin = env.SITE_ORIGIN) {
    const headers = new Headers({ Origin: origin });
    if (cookie) headers.set('Cookie', cookie);
    if (input) headers.set('Content-Type', 'application/json');
    return worker.fetch(new Request('https://api.touxianta.top/v1' + path, {
      method, headers, body: input ? JSON.stringify(input) : undefined,
    }), env);
  }
  return { call, sqlite };
}
