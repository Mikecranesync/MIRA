import { afterAll, mock } from "bun:test";
import * as driver from "@neondatabase/serverless";

/** Limit a partial database fixture to its file. A neon-only module mock
 * otherwise removes Client from subsequent route imports in the same VM. */
export function mockNeon(factory: () => Record<string, unknown>) {
  const previous = { ...driver };
  const url = process.env.NEON_DATABASE_URL;
  mock.module("@neondatabase/serverless", () => ({ ...previous, ...factory() }));
  afterAll(() => {
    mock.module("@neondatabase/serverless", () => previous);
    if (url === undefined) delete process.env.NEON_DATABASE_URL;
    else process.env.NEON_DATABASE_URL = url;
  });
}
