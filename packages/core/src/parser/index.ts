import type { Dialect, Statement } from '../types.js';
import type { RawStatement } from './lexer.js';
import { parseMysql } from './mysql.js';
import { initPostgres, parsePostgres } from './postgres.js';

export interface DialectAdapter {
  parse(stmt: RawStatement, sql: string): Statement;
}

const adapters: Record<Dialect, DialectAdapter> = {
  mysql: { parse: parseMysql },
  postgres: { parse: parsePostgres },
};

export function getAdapter(dialect: Dialect): DialectAdapter {
  return adapters[dialect];
}

/** Loads the PostgreSQL parser (WASM). MySQL needs no loading. */
export async function initialize(): Promise<void> {
  await initPostgres();
}
