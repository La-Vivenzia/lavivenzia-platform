import "../../src/lib/load-env";
import { Client } from "pg";

export interface PruneDoorHostFailuresOptions {
  readonly connectionString?: string;
  readonly batchSize?: number;
  readonly retentionHours?: number;
  readonly sleepMs?: number;
  readonly client?: Client;
}

export interface PruneResult {
  readonly totalDeleted: number;
  readonly batches: number;
  readonly cutoff: Date;
}

/**
 * Operational Maintenance Runner: Prune Stale Door Host Authentication Failures
 *
 * Deletes scanner door PIN authentication failure events older than 48 hours
 * from `public.door_host_auth_failures` in bounded, independently committed batches.
 *
 * Guarantees:
 * 1. Each batch is an independent auto-committed transaction, ensuring row locks
 *    and WAL buffers are released immediately between batches.
 * 2. Asynchronous pause (`sleepMs`) between batches yields connection and CPU
 *    resources to concurrent authentication traffic.
 * 3. Safe, idempotent, and non-blocking for online execution.
 */
export async function pruneDoorHostAuthFailures(
  options: PruneDoorHostFailuresOptions = {},
): Promise<PruneResult> {
  const batchSize = options.batchSize ?? 5000;
  const retentionHours = options.retentionHours ?? 48;
  const sleepMs = options.sleepMs ?? 50;
  const cutoff = new Date(Date.now() - retentionHours * 3600 * 1000);

  const shouldCloseClient = !options.client;
  const client =
    options.client ??
    new Client({
      connectionString:
        options.connectionString ??
        process.env.TEST_DATABASE_URL ??
        process.env.DIRECT_DATABASE_URL ??
        process.env.DATABASE_URL,
    });

  if (shouldCloseClient) {
    await client.connect();
  }

  let totalDeleted = 0;
  let batches = 0;

  try {
    while (true) {
      // Execute each batch as an independent statement (auto-commit mode)
      const res = await client.query(
        `DELETE FROM public.door_host_auth_failures
         WHERE id IN (
           SELECT id
           FROM public.door_host_auth_failures
           WHERE attempted_at < $1
           ORDER BY attempted_at ASC
           LIMIT $2
         );`,
        [cutoff, batchSize],
      );

      const deletedCount = res.rowCount ?? 0;
      totalDeleted += deletedCount;
      batches += 1;

      // When fewer rows than batchSize are affected, table has been fully pruned
      if (deletedCount < batchSize) {
        break;
      }

      // Yield event loop and database connections to active authentication traffic
      if (sleepMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, sleepMs));
      }
    }
  } finally {
    if (shouldCloseClient) {
      await client.end();
    }
  }

  return { totalDeleted, batches, cutoff };
}

// CLI Execution entrypoint
if (process.argv[1]?.endsWith("prune-door-host-failures.ts")) {
  pruneDoorHostAuthFailures()
    .then((result) => {
      console.log(
        `[MAINTENANCE] Successfully pruned ${result.totalDeleted} stale door host failures across ${result.batches} batch(es) (cutoff: ${result.cutoff.toISOString()}).`,
      );
      process.exit(0);
    })
    .catch((err) => {
      console.error("[MAINTENANCE] Error pruning door host auth failures:", err);
      process.exit(1);
    });
}
