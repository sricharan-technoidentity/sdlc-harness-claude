/**
 * Phase 1 gate (b): does a workflow importing `#lib/*` bundle cleanly through
 * Temporal's webpack?
 *
 * Three separate resolvers have to agree on `#lib/*`: tsc (typecheck), tsx
 * (runtime), and webpack (this). Webpack is the one that surprises people,
 * because `workflowsPath` compiles the workflow entry point and everything it
 * imports inside the SDK — so an unresolvable alias shows up as a bundling
 * error that looks nothing like an import problem.
 *
 * Runs offline. No Cloud credentials, no Docker.
 */
import { bundleWorkflowCode } from '@temporalio/worker';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const workflowsPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../src/example/workflows.ts',
);

console.log(`bundling: ${workflowsPath}`);

try {
  const { code } = await bundleWorkflowCode({ workflowsPath });
  console.log(`\n[ok] Bundled ${(code.length / 1024).toFixed(0)} KB.`);
  console.log(`     "#lib/*" resolved through webpack — the three resolvers agree.`);
} catch (error) {
  console.error(`\n[fail] Workflow bundling failed.\n`);
  console.error(error instanceof Error ? error.message : error);
  console.error(
    `\nIf this is an unresolved "#lib/..." import, add the documented fallback to\n` +
      `the Worker's bundlerOptions:\n\n` +
      `  bundlerOptions: {\n` +
      `    webpackConfigHook: (cfg) => {\n` +
      `      cfg.resolve.alias = { ...cfg.resolve?.alias, '#lib': path.resolve('src/lib') };\n` +
      `      return cfg;\n` +
      `    },\n` +
      `  }\n`,
  );
  process.exit(1);
}
