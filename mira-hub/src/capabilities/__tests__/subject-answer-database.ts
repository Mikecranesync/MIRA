// #6146 R2 F6: the subject-answer database suite deletes and writes rows, so it opens only the
// database the shared disposable-database check accepts (`scripts/equipment-test-database.mjs`):
// loopback, confirmed DISPOSABLE, no URL options such as a host override. The checked URL is the
// one both the pool and the client get, so neither can reach another address. Test-only helper.
import { equipmentTestDatabaseUrl } from "../../../scripts/equipment-test-database.mjs";

type Ctor<T> = new (config: { connectionString: string; max?: number }) => T;

/** The pool and client for the suite, or neither when no test database is set (the suite skips).
 *  Throws before constructing anything when a set URL is not an accepted disposable database. */
export function openSubjectAnswerDatabase<P, C>(
  env: { TEST_DATABASE_URL?: string; MIRA_TEST_DB_CONFIRM?: string },
  pg: { Pool: Ctor<P>; Client: Ctor<C> },
): { url?: string; pool?: P; client?: C } {
  if (!env.TEST_DATABASE_URL) return {};
  const url: string = equipmentTestDatabaseUrl(env.TEST_DATABASE_URL, env.MIRA_TEST_DB_CONFIRM ?? "");
  return { url, pool: new pg.Pool({ connectionString: url, max: 6 }), client: new pg.Client({ connectionString: url }) };
}
