/**
 * Example worker. Runs two Temporal Workers in one process — see #lib/worker.
 */
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { connectWorker, loadTemporalConfig } from '#lib/connection';
import { createAgentWorkers } from '#lib/worker';

const here = path.dirname(fileURLToPath(import.meta.url));
const config = loadTemporalConfig();
const connection = await connectWorker(config).catch((error: unknown) => {
  console.error(
    `\n[fail] Could not connect to ${config.address} as namespace "${config.namespace}".\n` +
      `       ${error instanceof Error ? error.message : String(error)}\n` +
      `       Is the server up? npm run temporal:dev`,
  );
  process.exit(1);
});

const workers = await createAgentWorkers({
  connection,
  namespace: config.namespace,
  sharedTaskQueue: config.taskQueue,
  workflowsPath: path.resolve(here, 'workflows.ts'),
});

console.log(`namespace    : ${config.namespace}`);
console.log(`shared queue : ${config.taskQueue}`);
console.log(`pinned queue : ${workers.uniqueTaskQueue}`);
console.log(`image        : ${process.env.AGENT_IMAGE ?? 'sdlc-agent:latest'}`);
console.log(`pid          : ${process.pid}`);
console.log(`\nCtrl-C to stop (open workspaces are closed on the way out).\n`);

try {
  await workers.run();
} catch (error) {
  // Past the drain's force deadline the SDK throws rather than resolving. That
  // is a real stop, not a crash to hide, but it should read as one line.
  console.error(
    `\n[fail] Worker stopped with an error.\n` +
      `       ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
