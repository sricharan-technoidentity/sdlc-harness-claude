/**
 * Invariant 2, mechanically: does the workflow bundle contain workflow code ONLY?
 *
 * Two separate questions, and the second is the one that matters.
 *
 *  1. Does a workflow importing `#lib/*` bundle cleanly through Temporal's
 *     webpack? Three resolvers have to agree on `#lib/*`: tsc (typecheck), tsx
 *     (runtime), and webpack (this). Webpack is the one that surprises people,
 *     because `workflowsPath` compiles the workflow entry point and everything
 *     it imports inside the SDK — so an unresolvable alias shows up as a
 *     bundling error that looks nothing like an import problem.
 *
 *  2. Does the resulting module graph contain anything it must not? This is the
 *     enforcement half. Bundling SUCCEEDS when `activities.ts` leaks into the
 *     workflow graph — webpack is happy to bundle it, and the failure surfaces
 *     much later as a non-determinism error inside the V8 isolate, or not at
 *     all until a replay diverges. Checking only that bundling succeeded is
 *     therefore a gate that cannot fail for the reason it exists.
 *
 * The allow-list is deliberately a list of FILES, not a pattern. A new
 * workflow-side module is a decision worth making explicitly: adding it here is
 * one line, and the line is the record that someone considered whether the file
 * is really free of Node built-ins and non-determinism.
 *
 * Runs offline. No Cloud credentials, no Podman.
 */
import { bundleWorkflowCode } from '@temporalio/worker';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const workflowsPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../src/example/workflows.ts',
);

/**
 * The only `src/lib/` modules permitted in the workflow bundle.
 *
 * `workflow.ts` and `fanout.ts` are workflow-side by design. `types.ts` is
 * types-only, so it normally erases at compile time and never appears — it is
 * listed because it also carries the shared size constants, and a workflow that
 * reads one is still workflow-safe.
 */
const ALLOWED_LIB_MODULES = new Set(['workflow.ts', 'fanout.ts', 'types.ts']);

/**
 * Packages that must never reach the isolate. `zod` is the canary: schemas are
 * registered by NAME precisely so a live schema object never crosses the
 * boundary, and zod appearing here means something re-imported the registry.
 */
const FORBIDDEN_PACKAGES = ['zod'];

interface ModuleRecord {
  name?: string;
  identifier?: string;
}

const seen: string[] = [];

/**
 * Webpack's own module list, captured from the compilation rather than inferred
 * from the emitted code. `nestedModules` matters: a concatenated module would
 * otherwise hide its members behind a single synthetic name.
 */
const capturePlugin = {
  apply(compiler: {
    hooks: { done: { tap: (name: string, fn: (stats: unknown) => void) => void } };
  }) {
    compiler.hooks.done.tap('sdlc-invariant-2', (stats) => {
      const toJson = (stats as { toJson?: (opts: unknown) => { modules?: ModuleRecord[] } }).toJson;
      if (typeof toJson !== 'function') return;
      const json = toJson.call(stats, { all: false, modules: true, nestedModules: true });
      for (const mod of json.modules ?? []) collect(mod);
    });
  },
};

function collect(mod: ModuleRecord & { modules?: ModuleRecord[] }): void {
  if (mod.name) seen.push(mod.name.replace(/\\/g, '/'));
  for (const nested of mod.modules ?? []) collect(nested);
}

try {
  const { code } = await bundleWorkflowCode({
    workflowsPath,
    webpackConfigHook: (config) => {
      config.plugins = [...(config.plugins ?? []), capturePlugin];
      return config;
    },
  });

  if (process.env.DUMP_MODULES) {
    console.log(seen.map((m) => `  ${m}`).join('\n'));
  }

  // A module list we never captured is not a pass. Silence here would mean the
  // gate reports [ok] having checked nothing — the failure mode this rewrite
  // exists to remove.
  if (seen.length === 0) {
    console.error(
      `\n[fail] Bundled, but captured no module list.\n` +
        `       The webpack stats hook did not fire, so invariant 2 was NOT checked.`,
    );
    process.exit(1);
  }

  const libModules = seen.filter((m) => /(^|\/)src\/lib\//.test(m));
  const violations: string[] = [];

  for (const mod of libModules) {
    const rest = mod.slice(mod.indexOf('src/lib/') + 'src/lib/'.length);
    if (!ALLOWED_LIB_MODULES.has(rest)) {
      violations.push(`activity-side module in the workflow bundle: ${mod}`);
    }
  }

  for (const pkg of FORBIDDEN_PACKAGES) {
    const hit = seen.find((m) => new RegExp(`node_modules/${pkg}(/|$)`).test(m));
    if (hit) violations.push(`forbidden package in the workflow bundle: ${hit}`);
  }

  // Node built-ins cannot run in the isolate. Webpack usually fails to resolve
  // them, but a polyfill or a `node:`-prefixed external would slip through as a
  // module that only breaks at run time.
  const builtins = seen.filter((m) => /^(external )?"?node:/.test(m));
  for (const mod of builtins) violations.push(`Node built-in in the workflow bundle: ${mod}`);

  if (violations.length > 0) {
    console.error(`\n[fail] Invariant 2 violated — the workflow bundle is not workflow-only.\n`);
    for (const v of violations) console.error(`  - ${v}`);
    console.error(
      `\nWorkflow code runs in a deterministic V8 isolate. It may import types from\n` +
        `activity-side modules (\`import type\` erases at compile time) but never values.\n` +
        `If the import is genuinely workflow-safe, add the file to ALLOWED_LIB_MODULES\n` +
        `in this script — deliberately, not reflexively.\n`,
    );
    process.exit(1);
  }

  console.log(`\n[ok] Bundled ${(code.length / 1024).toFixed(0)} KB.`);
  console.log(`     "#lib/*" resolved through webpack — the three resolvers agree.`);
  console.log(
    `     Invariant 2 holds: ${seen.length} modules, ${libModules.length} from src/lib/ ` +
      `(${libModules.map((m) => m.slice(m.indexOf('src/lib/') + 8)).join(', ')}).`,
  );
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
