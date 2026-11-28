/**
 * Minimal database port: every database operation of the app is one SQL function
 * that returns jsonb. Production uses Supabase (service role); tests use PGlite
 * running the very same migration.
 */
export interface Rpc {
  call(fn: string, args: Record<string, unknown>): Promise<unknown>;
}

export class DatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseError";
  }
}
