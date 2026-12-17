import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DLQ_DEFAULT_TABLE,
  DLQ_HELP,
  PostgresDlqCliStore,
  listDLQ,
  dumpDLQ,
  parseDlqArgs,
  replayDLQ,
} from "../src/cli.js";
import { PostgresDeadLetterStore, type PgLike } from "../src/PostgresDeadLetterStore.js";

const event = {
  type: "payment.received",
  to: "GDEST",
  from: "GSRC",
  amount: "10",
  asset: "XLM",
  timestamp: "2026-04-26T12:00:00.000Z",
  raw: { id: "evt_1" },
} as const;

describe("parseDlqArgs", () => {
  it("accepts the short form and the older dlq-prefixed form the same way", () => {
    const args = [
      "list",
      "--url",
      "https://a.example.com",
      "--since",
      "2026-01-01T00:00:00Z",
      "--limit",
      "5",
    ];
    const expected = {
      kind: "run",
      command: "list",
      list: { url: "https://a.example.com", since: "2026-01-01T00:00:00Z", limit: 5 },
      table: DLQ_DEFAULT_TABLE,
    };
    expect(parseDlqArgs(args)).toEqual(expected);
    expect(parseDlqArgs(["dlq", ...args])).toEqual(expected);
    expect(parseDlqArgs(["dump"])).toMatchObject({ kind: "run", command: "dump" });
    expect(parseDlqArgs(["dlq", "dump"])).toMatchObject({ kind: "run", command: "dump" });
  });

  it("reads replay's id and secret, with flags winning over the environment", () => {
    expect(parseDlqArgs(["replay", "42"], { ORBITAL_WEBHOOK_SECRET: "from-env" })).toMatchObject({
      command: "replay",
      id: "42",
      secret: "from-env",
    });
    expect(
      parseDlqArgs(["dlq", "replay", "42", "--secret", "from-flag"], {
        ORBITAL_WEBHOOK_SECRET: "from-env",
      }),
    ).toMatchObject({ id: "42", secret: "from-flag" });
  });

  it("takes the database URL from --database-url, else DATABASE_URL, and the table from --table", () => {
    expect(parseDlqArgs(["dump"], { DATABASE_URL: "postgres://env" })).toMatchObject({
      databaseUrl: "postgres://env",
      table: DLQ_DEFAULT_TABLE,
    });
    expect(
      parseDlqArgs(["list", "--database-url", "postgres://flag", "--table", "ops.dlq"], {
        DATABASE_URL: "postgres://env",
      }),
    ).toMatchObject({ databaseUrl: "postgres://flag", table: "ops.dlq" });
    expect(parseDlqArgs(["dump"])).not.toHaveProperty("databaseUrl");
  });

  it("answers help, version, and the errors it can name", () => {
    expect(parseDlqArgs([])).toEqual({ kind: "help", exitCode: 1 });
    expect(parseDlqArgs(["dlq"])).toEqual({ kind: "help", exitCode: 1 });
    expect(parseDlqArgs(["list", "--help"])).toEqual({ kind: "help", exitCode: 0 });
    expect(parseDlqArgs(["-v"])).toEqual({ kind: "version" });
    expect(parseDlqArgs(["purge"])).toEqual({ kind: "error", message: "Unknown subcommand purge" });
    expect(parseDlqArgs(["replay"])).toEqual({ kind: "error", message: "Missing dlq id" });
    expect(parseDlqArgs(["list", "--limit"])).toEqual({
      kind: "error",
      message: "Missing value for --limit",
    });
    expect(parseDlqArgs(["list", "--limit", "0"])).toMatchObject({ kind: "error" });
    expect(parseDlqArgs(["dump", "--url", "x"])).toEqual({
      kind: "error",
      message: "Unknown option --url",
    });
  });
});

describe("--help", () => {
  it("shows the short form, the store options and an example per command, and no Redis store", () => {
    expect(DLQ_HELP).toContain("Usage: orbital-dlq <command> [options]");
    expect(DLQ_HELP).not.toMatch(/orbital-dlq dlq (list|dump|replay) /);
    expect(DLQ_HELP).toContain("--database-url <url>");
    expect(DLQ_HELP).toContain("--table <name>");
    for (const example of ["orbital-dlq list ", "orbital-dlq dump ", "orbital-dlq replay "]) {
      expect(DLQ_HELP).toContain(example);
    }
    expect(DLQ_HELP).not.toContain("RedisDeadLetterStore");
  });
});

/** A `PgLike` that answers the dead-letter store's SELECT and UPDATE from rows in memory. */
function fakePg(rows: Array<Record<string, unknown>>) {
  const queries: Array<{ sql: string; values: readonly unknown[] }> = [];
  const pg: PgLike = {
    async query(sql: string, values: readonly unknown[] = []) {
      queries.push({ sql, values });
      if (sql.includes("UPDATE")) {
        const row = rows.find((r) => String(r.id) === values[0]);
        if (row) row.replayed_at = values[1];
        return { rows: row ? [row] : [] } as never;
      }
      if (sql.includes("WHERE id = $1")) {
        return { rows: rows.filter((r) => String(r.id) === values[0]) } as never;
      }
      return { rows } as never;
    },
  };
  return { pg, queries };
}

function row(id: number, url: string) {
  return {
    id,
    url,
    error: "HTTP 500",
    attempts: 3,
    event,
    failed_at: "2026-12-01T00:00:00.000Z",
    replayed_at: null,
  };
}

describe("Postgres mode", () => {
  let log: ReturnType<typeof vi.spyOn>;
  let err: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    log = vi.spyOn(console, "log").mockImplementation(() => {});
    err = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("lists entries from the table, passing url, since and limit through to the query", async () => {
    const { pg, queries } = fakePg([row(1, "https://a.example.com")]);
    const store = new PostgresDlqCliStore(new PostgresDeadLetterStore(pg, "ops.dlq"));

    await listDLQ(store, {
      url: "https://a.example.com",
      since: "2026-11-01T00:00:00Z",
      limit: 10,
    });

    expect(queries[0]!.sql).toContain('FROM "ops"."dlq"');
    expect(queries[0]!.sql).toContain("url = $1");
    expect(queries[0]!.sql).toContain("failed_at >= $2");
    expect(queries[0]!.values).toEqual([
      "https://a.example.com",
      "2026-11-01T00:00:00.000Z",
      10,
      0,
    ]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({
      id: "1",
      url: "https://a.example.com",
    });
  });

  it("dumps every entry", async () => {
    const { pg } = fakePg([row(1, "https://a.example.com"), row(2, "https://b.example.com")]);

    await dumpDLQ(new PostgresDlqCliStore(new PostgresDeadLetterStore(pg)));

    expect(log).toHaveBeenCalledTimes(2);
  });

  it("replays an entry through the handler, then marks it replayed", async () => {
    const { pg, queries } = fakePg([row(7, "https://a.example.com")]);
    const store = new PostgresDlqCliStore(new PostgresDeadLetterStore(pg));
    const deliver = vi.fn(async () => {});
    store.setReplayHandler(deliver);

    await replayDLQ(store, "7");

    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({ id: "7", url: "https://a.example.com", event, attempts: 3 }),
    );
    expect(queries.some((q) => q.sql.includes("UPDATE") && q.values[0] === "7")).toBe(true);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ id: "7" });
    expect(JSON.parse(String(log.mock.calls[0]![0])).replayedAt).not.toBeNull();
    expect(process.exitCode).toBeUndefined();
  });

  it("does not mark an entry replayed when the delivery fails", async () => {
    const { pg, queries } = fakePg([row(7, "https://a.example.com")]);
    const store = new PostgresDlqCliStore(new PostgresDeadLetterStore(pg));
    store.setReplayHandler(async () => {
      throw new Error("Replay delivery failed: HTTP 503");
    });

    await replayDLQ(store, "7");

    expect(queries.some((q) => q.sql.includes("UPDATE"))).toBe(false);
    expect(err).toHaveBeenCalledWith("Replay failed: Replay delivery failed: HTTP 503");
    expect(process.exitCode).toBe(1);
  });

  it("reports an unknown id", async () => {
    const { pg } = fakePg([]);

    await replayDLQ(new PostgresDlqCliStore(new PostgresDeadLetterStore(pg)), "99");

    expect(err).toHaveBeenCalledWith("DLQ entry with id 99 not found");
    expect(process.exitCode).toBe(1);
  });
});
