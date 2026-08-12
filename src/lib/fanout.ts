/**
 * Fan-out across many repositories.
 *
 * Workflow-side only — deterministic, no Node built-ins (invariant 2).
 *
 * ## Why child workflows rather than N activities
 *
 * The tempting shape is one workflow calling `runAgent` N times. It does not
 * survive scale, for two reasons:
 *
 *  1. **History size.** Every activity schedule, start, heartbeat and result is
 *     an event in the PARENT's history. Temporal caps history (~50k events,
 *     50 MB) and warns long before that. Two hundred agent runs in one workflow
 *     will hit it; each agent run alone can emit hundreds of events.
 *
 *  2. **Blast radius.** One poisoned repo that fails repeatedly drags the whole
 *     batch's history and retry budget with it.
 *
 * A child workflow gets its own history, its own retry policy, and its own
 * worker. The parent's history holds one start and one result per child, so a
 * 200-repo migration is ~400 parent events regardless of how hard each child
 * worked. Children are also independently queryable and cancellable, which is
 * what makes a fleet migration operable rather than a black box.
 */
import { ChildWorkflowFailure, executeChild, log } from '@temporalio/workflow';

export interface FanOutOptions<Item> {
  items: Item[];
  /** Registered child workflow name. */
  workflow: string;
  /** Arguments for one child. */
  args: (item: Item, index: number) => unknown[];
  /** Stable, unique per item — becomes the child's workflow id. */
  id: (item: Item, index: number) => string;
  /**
   * How many children run at once.
   *
   * This is a *fleet* control, not a host control: each child provisions its
   * own sandbox on whichever worker picks it up, so the real ceiling is the sum
   * of the workers' activity slots. Keep this below that, or children queue.
   */
  maxConcurrent?: number;
  taskQueue?: string;
  /** Per-child execution timeout. A stuck repo should not hold the batch. */
  executionTimeout?: string;
}

export interface FanOutOutcome<Item, Result> {
  item: Item;
  id: string;
  status: 'succeeded' | 'failed';
  result?: Result;
  /** Message only — never a stack or payload dump (invariant 3). */
  error?: string;
}

export interface FanOutSummary<Item, Result> {
  total: number;
  succeeded: number;
  failed: number;
  outcomes: FanOutOutcome<Item, Result>[];
}

/**
 * Run one child workflow per item, bounded, collecting partial failure.
 *
 * Deliberately never rejects. A fleet migration where repo 47 fails should
 * report 199 successes and one failure, not lose the batch — the whole point of
 * running this under Temporal is that you get to retry just the failures.
 */
export async function fanOut<Item, Result>(
  opts: FanOutOptions<Item>,
): Promise<FanOutSummary<Item, Result>> {
  const { items, maxConcurrent = 5 } = opts;

  const outcomes = await pool(items, maxConcurrent, async (item, index) => {
    const id = opts.id(item, index);
    try {
      const result = (await executeChild(opts.workflow, {
        workflowId: id,
        args: opts.args(item, index),
        taskQueue: opts.taskQueue,
        workflowExecutionTimeout: opts.executionTimeout,
      })) as Result;
      return { item, id, status: 'succeeded' as const, result };
    } catch (error) {
      // Children fail for ordinary reasons — tests that cannot be made to pass,
      // a repo that will not clone. That is data, not an exception.
      const message =
        error instanceof ChildWorkflowFailure
          ? (error.cause?.message ?? error.message)
          : error instanceof Error
            ? error.message
            : String(error);
      log.warn('Child workflow failed', { id, message });
      return { item, id, status: 'failed' as const, error: truncate(message, 500) };
    }
  });

  const succeeded = outcomes.filter((o) => o.status === 'succeeded').length;
  return { total: items.length, succeeded, failed: outcomes.length - succeeded, outcomes };
}

/**
 * Bounded-concurrency map.
 *
 * A plain `Promise.all` would start every child at once — 200 sandboxes, and a
 * thundering herd against the git host and the model API. Workers pull from a
 * shared index, so a slow item does not stall a lane.
 *
 * Deterministic under replay: the SDK replays completion order from history, so
 * the same lane picks up the same index every time.
 */
async function pool<Item, Out>(
  items: Item[],
  limit: number,
  run: (item: Item, index: number) => Promise<Out>,
): Promise<Out[]> {
  const results = new Array<Out>(items.length);
  let next = 0;

  const lanes = Array.from({ length: Math.min(Math.max(limit, 1), items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await run(items[index]!, index);
    }
  });

  await Promise.all(lanes);
  return results;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}
