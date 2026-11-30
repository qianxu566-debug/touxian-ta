export interface QueryResult {
  meta: { changes: number };
}

export interface Statement {
  bind(...values: (string | number | null)[]): Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<QueryResult>;
}

export interface Database {
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<QueryResult[]>;
}

export interface Env {
  DB: Database;
  AUTH_SECRET: string;
  SITE_ORIGIN: string;
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
  FEEDBACK_TO?: string;
  MAIL_FETCH?: typeof fetch;
}
