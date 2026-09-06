/**
 * The human half of the approval gate.
 *
 *   npm run approve -- --workflow-id <id> --status     read live progress
 *   npm run approve -- --workflow-id <id>              approve
 *   npm run approve -- --workflow-id <id> --reject     reject
 *
 * `--status` uses a Query, which reads workflow state without appending to
 * history. Approve/reject use a Signal, which does append — so the decision and
 * who made it become part of the permanent audit record.
 */
import { connectClient, loadTemporalConfig } from '#lib/connection';
import { userInfo } from 'node:os';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const workflowId = flag('workflow-id');
if (!workflowId) {
  console.error('Usage: npm run approve -- --workflow-id <id> [--status | --reject] [--reviewer <name>]');
  process.exit(1);
}

const config = loadTemporalConfig();
const client = await connectClient(config);
const handle = client.workflow.getHandle(workflowId);

try {
  if (args.includes('--status')) {
    const status = await handle.query('status');
    console.log(JSON.stringify(status, null, 2));
  } else {
    const approved = !args.includes('--reject');
    const reviewer = flag('reviewer') ?? userInfo().username;

    await handle.signal('approve', { approved, reviewer });
    console.log(`${approved ? 'Approved' : 'Rejected'} ${workflowId} as "${reviewer}".`);
    console.log(`This decision is now in the workflow's event history.`);
  }
} catch (error) {
  // A reviewer running this has a workflow id and an intent, not a stack trace
  // budget. Name what failed; the id is the thing they can act on.
  console.error(
    `\n[fail] Could not reach workflow "${workflowId}".\n` +
      `       ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
} finally {
  await client.connection.close();
}
