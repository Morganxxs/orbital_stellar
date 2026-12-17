# Durable Webhook Delivery Guide

This guide explains how to make webhook delivery survive restarts with the **retry queue** and **dead-letter store** abstractions in `@orbital-stellar/pulse-webhooks`. It covers the implementations the package ships, how to inspect and replay failed deliveries, and what happens when a process restarts.

---

## Overview

- **`RetryQueue`** – Interface for delivery attempts that should be retried later. Pass one as `retryQueue` in the `WebhookDelivery` config and pending retries are stored there instead of in process timers.
- **`DeadLetterStore`** – Interface for deliveries that failed for good (the dead-letter queue, DLQ). `WebhookDelivery` records a terminal failure in it before emitting `webhook.failed`.

---

## Implementations

These are every retry queue and dead-letter store the package exports (`packages/pulse-webhooks/src/index.ts`):

| Kind | Class | Storage | Typical use |
|------|-------|---------|-------------|
| Retry queue | `MemoryRetryQueue` | In-process `Map` | Tests; not persistent, so a restart loses it like having no queue |
| Retry queue | `RedisRetryQueue` | Redis (two sorted sets, each with an ID→member hash) | Self-hosted, low-latency retries |
| Retry queue | `PostgresRetryQueue` | Postgres table `pulse_webhook_retry_queue` | Retries next to the rest of your data; safe with several consumers |
| Retry queue | `SqsRetryQueue` | Amazon SQS (standard or FIFO) | Managed, highly available retries |
| Dead-letter store | `MemoryDeadLetterStore` | In-process `Map` | The default when `WebhookDelivery` gets no store; lost on restart |
| Dead-letter store | `PostgresDeadLetterStore` | Postgres table `pulse_webhook_dead_letters` | Persistent DLQ you can query and replay from |

The Postgres adapters do not create their tables. The DDL ships in the package under `migrations/`: `001_retry_queue.sql` for `PostgresRetryQueue` and `002_dead_letter.sql` for `PostgresDeadLetterStore` (`packages/pulse-webhooks/migrations/`). Apply them once before first use.

`MemoryDeadLetterStore` implements the `DeadLetterStore` interface that `WebhookDelivery` takes. `PostgresDeadLetterStore` has its own API (`save`, `list`, `get`, `markReplayed`, `delete`), so you record failures into it yourself, as below.

---

## Workflow

1. **Send** – `WebhookDelivery` POSTs each watcher event to the configured URL.
2. **Success** – A `2xx` response completes the delivery.
3. **Transient failure** – A network error or a retryable status schedules a retry with backoff. With a `retryQueue` it is stored in the queue; without one, it waits on an in-process timer.
4. **Retry processing** – With a `retryQueue`, `WebhookDelivery` polls it (`retryQueuePollIntervalMs`, default 1000 ms) and redelivers due records. `drainDueRetries()` does the same on demand, for example at startup.
5. **Retries exhausted** – After `retries` attempts (default 3), the failure is recorded in the dead-letter store and the watcher emits `webhook.failed`, whose `raw` is a `WebhookFailureRaw` (`url`, `error`, `attempts`, `originalEvent`, `dlqId`).
6. **Inspection and replay** – List the stored failures, fix the cause, and replay them.

---

## Keeping failures in Postgres

Record each terminal failure into `PostgresDeadLetterStore` from the `webhook.failed` event:

```ts
import { Pool } from "pg";
import { PostgresDeadLetterStore, type WebhookFailureRaw } from "@orbital-stellar/pulse-webhooks";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const dlq = new PostgresDeadLetterStore(pool); // table pulse_webhook_dead_letters

watcher.on("webhook.failed", async (event) => {
  const failure = event.raw as WebhookFailureRaw;
  await dlq.save({
    url: failure.url,
    error: failure.error,
    attempts: failure.attempts,
    event: failure.originalEvent,
  });
});
```

## Inspecting and replaying failures

From code, read the stored failures with `list` and `get`, and mark one replayed after you have re-delivered it:

```ts
// Failures for one endpoint that have not been replayed yet, oldest first
const failures = await dlq.list({ url: "https://your-app.com/hooks/stellar", replayed: false });

for (const entry of failures) {
  // re-deliver entry.event to entry.url with your own signed POST, then:
  await dlq.markReplayed(entry.id);
}
```

`list` also takes `failedAtFrom`, `failedAtTo`, `limit` (default 100, at most 1000) and `offset`.

The package also ships the `orbital-dlq` CLI, with `list`, `dump` and `replay` commands (see `docs/COOKBOOK.md`, section 17):

```bash
orbital-dlq dlq list --url https://your-app.com/hooks/stellar --limit 50
orbital-dlq dlq dump
orbital-dlq dlq replay <entry-id> --secret "$WEBHOOK_SECRET"
```

Today it reads a `MemoryDeadLetterStore` created inside its own process, so it starts empty and cannot see the failures your service recorded. To inspect a real DLQ, use `PostgresDeadLetterStore` from code as shown above.

With `MemoryDeadLetterStore`, `replay(id)` re-delivers an entry through the handler set with `setReplayHandler` and marks it replayed.

---

## What Happens on Process Restart?

| Scenario | In-process retry (no `retryQueue`, or `MemoryRetryQueue`) | **Durable retry (`RedisRetryQueue`, `PostgresRetryQueue`, `SqsRetryQueue`)** |
|----------|--------------------------------------|-----------------------------------|
| Process stops before a retry is attempted | Pending retries are lost, so the webhook may never be delivered. | Pending retries stay in Redis, Postgres or SQS. On restart, polling (or `drainDueRetries()`) picks them up. |
| Process stops while a retry is in flight | The attempt is lost. | A claimed record becomes visible again after its visibility timeout and is redelivered, so a receiver can see the same event twice: deduplicate on the event id. |
| Retries run out | The failure goes to the dead-letter store. With the default `MemoryDeadLetterStore` it is lost on restart. | The same. Record failures into `PostgresDeadLetterStore` to keep them. |

---

## TL;DR

- Pass a durable `retryQueue` (`RedisRetryQueue`, `PostgresRetryQueue` or `SqsRetryQueue`) so pending retries survive restarts.
- Record `webhook.failed` events into `PostgresDeadLetterStore` so terminal failures survive restarts and can be replayed.
- Apply `migrations/001_retry_queue.sql` and `migrations/002_dead_letter.sql` before using the Postgres adapters.

---

## Further Reading

- [pulse-webhooks API reference](/docs/api/pulse-webhooks) - `RetryQueue` and `DeadLetterStore` interfaces, adapter constructors
- [Cursor Persistence](/docs/guides/cursor-persistence) - the equivalent durability story on the subscription side
