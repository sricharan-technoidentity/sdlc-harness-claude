/**
 * Example worker. Runs two Temporal Workers in one process — see #lib/worker.
 */
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { connectWorker, loadTemporalConfig } from '#lib/connection';
import { createSandcastleWorkers } from '#lib/worker';

const here = path.dirname(fileURLToPath(import.meta.url));
const config = loadTemporalConfig();
const connection = await connectWorker(config);

const workers = await createSandcastleWorkers({
  connection,
  namespace: config.namespace,
  sharedTaskQueue: config.taskQueue,
  workflowsPath: path.resolve(here, 'workflows.ts'),
});

console.log(`namespace    : ${config.namespace}`);
console.log(`shared queue : ${config.taskQueue}`);
console.log(`pinned queue : ${workers.uniqueTaskQueue}`);
console.log(`image        : ${process.env.SANDCASTLE_IMAGE ?? 'sdlc-agent:latest'}`);
console.log(`pid          : ${process.pid}`);
console.log(`\nCtrl-C to stop (open workspaces are closed on the way out).\n`);

await workers.run();
