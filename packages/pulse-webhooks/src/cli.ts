import type { NormalizedEvent } from "@orbital-stellar/pulse-core";
import type { DeadLetterFilter } from "./DeadLetterStore.js";
import type { DeadLetterRecord, PostgresDeadLetterStoreApi } from "./PostgresDeadLetterStore.js";

/**
 * What the `orbital-dlq` commands need from a dead-letter store. `MemoryDeadLetterStore`
 * satisfies it as is; {@link PostgresDlqCliStore} adapts a `PostgresDeadLetterStore` to it.
 */
export interface CliDeadLetterStore {
  /** Entries matching the filter, as JSON-serialisable objects. */
  list(filter?: DeadLetterFilter): Promise<unknown[]>;
  /** One entry by id, or undefined when there is none. */
  get(id: string): unknown;
  /** Re-deliver an entry and mark it replayed. */
  replay(id: string): Promise<void>;
}

/**
 * List DLQ entries with optional filters and output each as a line‑delimited JSON string.
 */
export async function listDLQ(
  store: CliDeadLetterStore,
  options: { url?: string; since?: string; limit?: number },
): Promise<void> {
  const filter: DeadLetterFilter = {};
  if (options.url) filter.url = options.url;
  if (options.since) {
    const ms = Date.parse(options.since);
    if (!Number.isNaN(ms)) filter.since = ms;
  }
  if (options.limit !== undefined) filter.limit = options.limit;

  const entries = await store.list(filter);
  for (const e of entries) {
    console.log(JSON.stringify(e));
  }
}

/** Dump all DLQ entries as line‑delimited JSON. */
export async function dumpDLQ(store: CliDeadLetterStore): Promise<void> {
  const entries = await store.list();
  for (const e of entries) {
    console.log(JSON.stringify(e));
  }
}

/**
 * Replay a DLQ entry by id: re-delivers it through the store's replay path (for
 * `MemoryDeadLetterStore`, the handler set with `setReplayHandler`), which actually
 * re-sends the webhook, and marks the entry replayed on success.
 */
export async function replayDLQ(store: CliDeadLetterStore, id: string): Promise<void> {
  const entry = await store.get(id);
  if (!entry) {
    console.error(`DLQ entry with id ${id} not found`);
    process.exitCode = 1;
    return;
  }

  try {
    await store.replay(id);
    console.log(JSON.stringify(await store.get(id)));
  } catch (err) {
    console.error(`Replay failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

/** Re-sends one dead-lettered delivery. Throws when the delivery fails. */
export type DlqReplayDelivery = (entry: {
  id: string;
  url: string;
  event: NormalizedEvent;
  attempts: number;
}) => Promise<void>;

/**
 * Adapts a `PostgresDeadLetterStore` to the commands' {@link CliDeadLetterStore}: `since`
 * becomes `failedAtFrom`, `get` answers undefined instead of null, and `replay` re-delivers
 * through the handler set with {@link PostgresDlqCliStore.setReplayHandler}, then calls
 * `markReplayed(id)`. The Postgres store's own API is unchanged.
 */
export class PostgresDlqCliStore implements CliDeadLetterStore {
  private deliver: DlqReplayDelivery | undefined;

  constructor(private readonly store: PostgresDeadLetterStoreApi) {}

  /** Sets how `replay` re-sends an entry. */
  setReplayHandler(deliver: DlqReplayDelivery): void {
    this.deliver = deliver;
  }

  async list(filter: DeadLetterFilter = {}): Promise<DeadLetterRecord[]> {
    return this.store.list({
      ...(filter.url !== undefined ? { url: filter.url } : {}),
      ...(filter.since !== undefined ? { failedAtFrom: new Date(filter.since) } : {}),
      ...(filter.until !== undefined ? { failedAtTo: new Date(filter.until) } : {}),
      ...(filter.limit !== undefined ? { limit: filter.limit } : {}),
    });
  }

  async get(id: string): Promise<DeadLetterRecord | undefined> {
    return (await this.store.get(id)) ?? undefined;
  }

  async replay(id: string): Promise<void> {
    if (!this.deliver) throw new Error("No replay handler configured");
    const entry = await this.store.get(id);
    if (!entry) throw new Error(`DLQ entry with id ${id} not found`);
    await this.deliver(entry);
    await this.store.markReplayed(id);
  }
}

/** Default table for `--table`, as created by `migrations/002_dead_letter.sql`. */
export const DLQ_DEFAULT_TABLE = "pulse_webhook_dead_letters";

/** The `orbital-dlq --help` text. */
export const DLQ_HELP = `Usage: orbital-dlq <command> [options]

Commands:
  list [--url <url>] [--since <ISO8601>] [--limit <n>]  List dead-letter entries
  dump                                                  Print every dead-letter entry
  replay <id> [--secret <value>]                        Re-sign and re-deliver one entry,
                                                        then mark it replayed

Store options (any command):
  --database-url <url>  Read the Postgres dead-letter table (falls back to DATABASE_URL).
                        Needs the "pg" package installed next to this one.
  --table <name>        Dead-letter table name (default ${DLQ_DEFAULT_TABLE})

Other options:
  --help, -h      Show this help message
  --version, -v   Show version number

Env:
  DATABASE_URL            Postgres connection string, when --database-url is not given
  ORBITAL_WEBHOOK_SECRET  Signing secret used to re-sign replayed deliveries
                          (overridden by --secret)

Examples:
  orbital-dlq list --database-url "$DATABASE_URL" --url https://your-app.com/hooks --limit 50
  orbital-dlq dump --database-url "$DATABASE_URL"
  orbital-dlq replay 42 --database-url "$DATABASE_URL" --secret "$WEBHOOK_SECRET"

Without a database URL the CLI reads an empty in-memory store, so there is nothing to
show. The older "orbital-dlq dlq <command>" form still works.
`;

/** The stderr line printed when no database URL is configured. */
export const DLQ_IN_MEMORY_NOTICE =
  "orbital-dlq: no database URL, so reading an empty in-memory store. " +
  "Pass --database-url <url> or set DATABASE_URL to read the Postgres dead-letter table.";

/** What `orbital-dlq` was asked to do. */
export type DlqCliArgs =
  | { kind: "help"; exitCode: number }
  | { kind: "version" }
  | { kind: "error"; message: string }
  | {
      kind: "run";
      command: "list" | "dump" | "replay";
      /** The entry id, for `replay`. */
      id?: string;
      list: { url?: string; since?: string; limit?: number };
      secret?: string;
      databaseUrl?: string;
      table: string;
    };

/**
 * Parses `orbital-dlq` arguments (without the node and script paths). Both
 * `orbital-dlq list ...` and the older `orbital-dlq dlq list ...` are accepted.
 * `env` supplies `DATABASE_URL` and `ORBITAL_WEBHOOK_SECRET`; flags win over it.
 */
export function parseDlqArgs(
  argv: readonly string[],
  env: { DATABASE_URL?: string; ORBITAL_WEBHOOK_SECRET?: string } = {},
): DlqCliArgs {
  if (argv.some((a) => a === "--version" || a === "-v")) return { kind: "version" };
  if (argv.some((a) => a === "--help" || a === "-h")) return { kind: "help", exitCode: 0 };

  const args = argv[0] === "dlq" ? argv.slice(1) : [...argv];
  const command = args[0];
  if (command === undefined) return { kind: "help", exitCode: 1 };
  if (command !== "list" && command !== "dump" && command !== "replay") {
    return { kind: "error", message: `Unknown subcommand ${command}` };
  }

  const parsed: Extract<DlqCliArgs, { kind: "run" }> = {
    kind: "run",
    command,
    list: {},
    table: DLQ_DEFAULT_TABLE,
    ...(env.DATABASE_URL ? { databaseUrl: env.DATABASE_URL } : {}),
    ...(env.ORBITAL_WEBHOOK_SECRET ? { secret: env.ORBITAL_WEBHOOK_SECRET } : {}),
  };

  let i = 1;
  if (command === "replay") {
    const id = args[1];
    if (!id || id.startsWith("--")) return { kind: "error", message: "Missing dlq id" };
    parsed.id = id;
    i = 2;
  }

  for (; i < args.length; i++) {
    const arg = args[i]!;
    const value = args[i + 1];
    const takesValue = ["--url", "--since", "--limit", "--secret", "--database-url", "--table"];
    if (takesValue.includes(arg) && value === undefined) {
      return { kind: "error", message: `Missing value for ${arg}` };
    }
    if (arg === "--database-url") parsed.databaseUrl = args[++i]!;
    else if (arg === "--table") parsed.table = args[++i]!;
    else if (arg === "--url" && command === "list") parsed.list.url = args[++i]!;
    else if (arg === "--since" && command === "list") parsed.list.since = args[++i]!;
    else if (arg === "--limit" && command === "list") {
      const limit = Number.parseInt(args[++i]!, 10);
      if (!Number.isInteger(limit) || limit < 1) {
        return { kind: "error", message: "--limit must be a positive whole number" };
      }
      parsed.list.limit = limit;
    } else if (arg === "--secret" && command === "replay") parsed.secret = args[++i]!;
    else return { kind: "error", message: `Unknown option ${arg}` };
  }
  return parsed;
}
