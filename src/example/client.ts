/**
 * Starts a workflow.
 *
 *   npm run start                                    ping (connectivity)
 *   npm run start -- --smoke <repo> [--pause 60]     sandbox path + recovery drill
 *   npm run start -- --issue 1 --repo <repo> \
 *                    --title "sum() subtracts"       the reference pipeline
 */
import { connectClient, loadTemporalConfig } from '#lib/connection';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name: string) => args.includes(`--${name}`);

const config = loadTemporalConfig();
const client = await connectClient(config);

const kind = has('fleet') ? 'fleet' : has('issue') ? 'issue' : has('smoke') ? 'smoke' : 'ping';
const workflowId = `${kind}-${Date.now()}`;

let handle;
if (kind === 'fleet') {
  // npm run start -- --fleet <repo,repo,…> --package lodash --fixed 4.17.21 [--advisory GHSA-…]
  const repos = (flag('fleet') ?? '').split(',').map((r) => r.trim()).filter(Boolean);
  if (repos.length === 0) {
    throw new Error('Usage: npm run start -- --fleet <repo1,repo2> --package <name> --fixed <version>');
  }

  handle = await client.workflow.start('remediateFleet', {
    args: [
      {
        repos,
        advisory: {
          id: flag('advisory') ?? 'GHSA-DEMO-0001',
          package: flag('package') ?? 'lodash',
          vulnerableRange: flag('vulnerable') ?? '< 4.17.21',
          fixedVersion: flag('fixed') ?? '4.17.21',
          summary: flag('advisory-summary') ?? 'Prototype pollution in a widely used utility library.',
        },
        maxConcurrent: Number(flag('concurrency') ?? 3),
        autoApproveManifestOnly: !has('require-approval'),
      },
    ],
    taskQueue: config.taskQueue,
    workflowId,
  });
} else if (kind === 'issue') {
  const repoUrl = flag('repo');
  const issueNumber = Number(flag('issue'));
  const issueTitle = flag('title') ?? `Issue ${issueNumber}`;
  if (!repoUrl) throw new Error('Usage: npm run start -- --issue <n> --repo <path> [--title "..."]');

  handle = await client.workflow.start('issueToPr', {
    args: [
      {
        repoUrl,
        issueNumber,
        issueTitle,
        issueBody: flag('body'),
        testCommand: flag('test-command'),
        approvalTimeout: flag('approval-timeout'),
      },
    ],
    taskQueue: config.taskQueue,
    workflowId,
  });
} else if (kind === 'smoke') {
  const repoUrl = flag('smoke');
  if (!repoUrl) throw new Error('Usage: npm run start -- --smoke <repo-url-or-path>');

  handle = await client.workflow.start('sandboxSmoke', {
    args: [
      {
        repoUrl,
        branch: `agent/${workflowId}`,
        pauseSeconds: has('pause') ? Number(flag('pause') ?? 60) : undefined,
      },
    ],
    taskQueue: config.taskQueue,
    workflowId,
  });
} else {
  handle = await client.workflow.start('ping', {
    args: ['hello'],
    taskQueue: config.taskQueue,
    workflowId,
  });
}

// The local dev server serves its own UI on 8233; printing a Cloud URL for a
// local run sends the reader somewhere the workflow does not exist.
const watchUrl =
  config.profile === 'local'
    ? `http://localhost:8233/namespaces/${config.namespace}/workflows/${workflowId}`
    : `https://cloud.temporal.io/namespaces/${config.namespace}/workflows/${workflowId}`;

console.log(`started : ${workflowId}`);
console.log(`watch   : ${watchUrl}`);
if (kind === 'issue') {
  console.log(`approve : npm run approve -- --workflow-id ${workflowId}`);
  console.log(`status  : npm run approve -- --workflow-id ${workflowId} --status`);
}
console.log('');

try {
  const result = await handle.result();
  console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
} catch (error) {
  console.error(`\nworkflow failed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await client.connection.close();
}
