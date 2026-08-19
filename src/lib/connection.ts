/**
 * Temporal connection — two profiles behind one pair of functions.
 *
 * TypeScript, unlike Python's single `Client.connect()`, has two connection
 * classes with genuinely different requirements:
 *
 *   Connection       -> clients   (pure TS/gRPC)
 *   NativeConnection -> workers   (Rust core)
 *
 * `NativeConnection` needs the namespace TWICE — once as a `temporal-namespace`
 * metadata header for routing, and again as `namespace` on `Worker.create()`.
 * Omitting the header produces a working client alongside a failing worker,
 * with a tonic transport error that names neither auth nor namespace.
 *
 * All three traps are encoded here so nobody rediscovers them:
 *   1. the two paths are not symmetric (above)
 *   2. `tls: true` is required and NOT implied by passing `apiKey`
 *   3. the namespace is `<name>.<accountId>`, not the bare name
 *
 * Traps 2 and 3 are Cloud-only. The `local` profile — a loopback
 * `TEMPORAL_ADDRESS`, i.e. `temporal server start-dev` — speaks plaintext with
 * no API key, and its namespaces are bare names (`sdlc`), so applying the Cloud
 * validation there would reject a correct config. The profile is derived from
 * the address rather than configured separately: one variable cannot disagree
 * with itself.
 */
import { Client, Connection } from '@temporalio/client';
import { NativeConnection } from '@temporalio/worker';

export type TemporalProfile = 'local' | 'cloud';

export interface TemporalConfig {
  address: string;
  namespace: string;
  /** Cloud only. The local dev server authenticates nobody. */
  apiKey?: string;
  taskQueue: string;
  profile: TemporalProfile;
}

/**
 * Loopback means the local dev server. Checked on the host part only, so an
 * explicit port (the usual `localhost:7233`) does not defeat the match.
 *
 * Splitting the port cannot be a plain trailing-`:\d+` strip: bare IPv6 is all
 * colons, and `::1` would lose its own tail. Bracketed form wins, then a lone
 * colon is a port separator, and anything else is a bare IPv6 host.
 */
export function isLoopbackAddress(address: string): boolean {
  const authority = address.replace(/^\w+:\/\//, '');
  const bracketed = /^\[(.+)\]/.exec(authority);
  const host = bracketed
    ? bracketed[1]
    : authority.split(':').length === 2
      ? authority.split(':')[0]
      : authority;

  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0';
}

/**
 * Read and validate config from the environment.
 *
 * Every check here exists because its absence produces an error message that
 * points somewhere else. A one-second startup failure with a readable message
 * beats a transport error on first poll.
 */
export function loadTemporalConfig(env: NodeJS.ProcessEnv = process.env): TemporalConfig {
  const address = req(env, 'TEMPORAL_ADDRESS');
  const namespace = req(env, 'TEMPORAL_NAMESPACE');
  const taskQueue = env.TEMPORAL_TASK_QUEUE?.trim() || 'sdlc-agents';

  // The local dev server has no TLS, no API key, and no namespace-shape rule.
  // Returning early keeps the Cloud checks below untouched rather than
  // threading a conditional through each of them.
  if (isLoopbackAddress(address)) {
    return { address, namespace, taskQueue, profile: 'local' };
  }

  const apiKey = req(env, 'TEMPORAL_API_KEY');

  // Trap 3. Cloud namespaces are `<name>.<accountId>`. Passing the bare name
  // authenticates fine and then silently resolves nothing.
  if (!namespace.includes('.')) {
    throw new Error(
      `TEMPORAL_NAMESPACE must be "<name>.<accountId>" (e.g. "my-ns.a1b2c"), got "${namespace}". ` +
        `The account ID is the suffix of your Cloud namespace and is also the "account_id" claim in your API key.`,
    );
  }

  // The address must be the namespace's own endpoint. Pointing at another
  // namespace's host fails as a permission error, which reads like a bad key.
  const expectedHost = `${namespace}.tmprl.cloud:7233`;
  if (address !== expectedHost) {
    throw new Error(
      `TEMPORAL_ADDRESS "${address}" does not match TEMPORAL_NAMESPACE "${namespace}". ` +
        `Expected "${expectedHost}". A mismatch surfaces as a permission error, not a routing error.`,
    );
  }

  // API keys are JWTs. A pasted-with-whitespace or truncated key otherwise
  // fails as an opaque UNAUTHENTICATED with no hint that the key is malformed.
  if (!apiKey.startsWith('eyJ')) {
    throw new Error(
      `TEMPORAL_API_KEY does not look like a JWT (expected it to start with "eyJ"). ` +
        `Check for a truncated paste or stray whitespace in .env.`,
    );
  }

  return { address, namespace, apiKey, taskQueue, profile: 'cloud' };
}

/** Client connection — for starting workflows, sending signals, running queries. */
export async function connectClient(config = loadTemporalConfig()): Promise<Client> {
  const connection = await Connection.connect(
    config.profile === 'local'
      ? { address: config.address } // Plaintext: no TLS terminator in front of the dev server.
      : {
          address: config.address,
          apiKey: config.apiKey,
          tls: true, // Trap 2: required, and not implied by apiKey.
        },
  );

  return new Client({
    connection,
    namespace: config.namespace, // On the Client, not the Connection.
  });
}

/**
 * Worker connection. Note the metadata header — this is the asymmetry that
 * costs people an afternoon, because the client above works without it.
 *
 * The header is Cloud routing metadata; the dev server routes on the namespace
 * passed to `Worker.create()` alone, so the local branch omits it.
 */
export async function connectWorker(config = loadTemporalConfig()): Promise<NativeConnection> {
  if (config.profile === 'local') {
    return NativeConnection.connect({ address: config.address });
  }

  return NativeConnection.connect({
    address: config.address,
    apiKey: config.apiKey,
    tls: true, // Trap 2.
    metadata: {
      'temporal-namespace': config.namespace, // Trap 1. Also required on Worker.create().
    },
  });
}

function req(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) {
    throw new Error(`Missing required env var ${key}. Copy .env.example to .env and fill it in.`);
  }
  return value;
}

/**
 * `npm run check:connection`.
 *
 * Proves both connection paths reach the server before any sandbox code runs,
 * so a later failure is unambiguously not a connection problem.
 */
if (process.argv[1]?.endsWith('connection.ts')) {
  const config = loadTemporalConfig();
  console.log(`profile   : ${config.profile}`);
  console.log(`namespace : ${config.namespace}`);
  console.log(`address   : ${config.address}`);

  try {
    const client = await connectClient(config);
    const described = await client.workflowService.describeNamespace({ namespace: config.namespace });
    const retentionDays = Number(described.config?.workflowExecutionRetentionTtl?.seconds ?? 0) / 86_400;
    console.log(`\n[ok] Client connected.`);
    console.log(`     state     : ${described.namespaceInfo?.state}`);
    console.log(`     retention : ${retentionDays} days`);

    // The approval gate can park for 7 days, and the audit argument needs history
    // to outlive the runs.
    if (retentionDays < 8) {
      console.warn(
        `\n[warn] Retention is ${retentionDays} days but the approval gate can park for 7. ` +
          (config.profile === 'local'
            ? `Recreate the namespace with --retention 720h, or shorten the gate.`
            : `Raise retention in the Cloud UI, or shorten the gate.`),
      );
    }
    await client.connection.close();

    const workerConnection = await connectWorker(config);
    console.log(
      `\n[ok] NativeConnection (worker path) connected` +
        (config.profile === 'local' ? `.` : ` — metadata header accepted.`),
    );
    await workerConnection.close();

    console.log(`\nBoth paths verified.`);
  } catch (error) {
    // Diagnosing connectivity IS this command's job, so a raw gRPC stack trace
    // is the least useful thing it could print. Name the target and the fix.
    console.error(
      `\n[fail] Could not reach ${config.address} as namespace "${config.namespace}".\n` +
        `       ${error instanceof Error ? error.message : String(error)}\n` +
        (config.profile === 'local'
          ? `       Start the dev server first: npm run temporal:dev, then npm run temporal:setup.`
          : `       Check TEMPORAL_ADDRESS, TEMPORAL_NAMESPACE and TEMPORAL_API_KEY.`),
    );
    process.exit(1);
  }
}
