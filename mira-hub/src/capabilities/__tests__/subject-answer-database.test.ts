// #6146 R2 F6: the database suite reaches only the database the shared disposable check accepts,
// and the address it checked is the one both connections get.
//
// Run: cd mira-hub && npx vitest run src/capabilities/__tests__/subject-answer-database
import { describe, it, expect, vi } from "vitest";
import { openSubjectAnswerDatabase } from "./subject-answer-database";

const stubs = () => {
  const Pool = vi.fn(function (this: object, config: object) { Object.assign(this, { config }); });
  const Client = vi.fn(function (this: object, config: object) { Object.assign(this, { config }); });
  return { Pool, Client } as unknown as { Pool: typeof Pool & (new (c: object) => object); Client: typeof Client & (new (c: object) => object) };
};

describe("openSubjectAnswerDatabase (#6146 R2 F6)", () => {
  it.each([
    ["a host override in the options", "postgres://postgres:pw@127.0.0.1:55685/mira_test?host=db.example.invalid", "DISPOSABLE"],
    ["any other option", "postgres://postgres:pw@127.0.0.1:55685/mira_test?sslmode=disable", "DISPOSABLE"],
    ["a remote host", "postgres://postgres:pw@db.example.invalid:5432/mira_test", "DISPOSABLE"],
    ["a staging-named database", "postgres://postgres:pw@127.0.0.1:55685/staging_mira", "DISPOSABLE"],
    ["no DISPOSABLE confirmation", "postgres://postgres:pw@127.0.0.1:55685/mira_test", undefined],
  ])("%s is refused before any connection is made", (_label, url, confirm) => {
    const pg = stubs();
    expect(() => openSubjectAnswerDatabase({ TEST_DATABASE_URL: url, MIRA_TEST_DB_CONFIRM: confirm }, pg)).toThrow();
    expect(pg.Pool).not.toHaveBeenCalled();
    expect(pg.Client).not.toHaveBeenCalled();
  });

  it("control: an option-free loopback database reaches both the pool and the client, as checked", () => {
    const pg = stubs();
    const db = openSubjectAnswerDatabase(
      { TEST_DATABASE_URL: "postgres://postgres:pw@localhost:55685/mira_test", MIRA_TEST_DB_CONFIRM: "DISPOSABLE" },
      pg,
    );
    const checked = "postgres://postgres:pw@127.0.0.1:55685/mira_test";
    expect(db.url).toBe(checked);
    expect(pg.Pool).toHaveBeenCalledWith({ connectionString: checked, max: 6 });
    expect(pg.Client).toHaveBeenCalledWith({ connectionString: checked });
  });

  it("no test database set: nothing is opened, so the suite skips", () => {
    const pg = stubs();
    expect(openSubjectAnswerDatabase({}, pg)).toEqual({});
    expect(pg.Pool).not.toHaveBeenCalled();
    expect(pg.Client).not.toHaveBeenCalled();
  });
});
