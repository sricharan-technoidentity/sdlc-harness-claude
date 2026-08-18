#!/usr/bin/env tsx
import { spawnSync } from 'node:child_process';
import { platform } from 'node:os';

// Cross-platform helper for `npm run image:build`.
// The original one-liner used `$(id -u)`, which does not exist on Windows.
//
// On POSIX hosts we pass the real uid/gid so bind-mounted files come out owned
// by the host user. On Windows we default to 1000:1000 — but note that a
// Windows-path worktree cannot be used for real work anyway (drvfs refuses the
// chmod git needs), so that default exists to let the image build succeed, not
// to make it usable. See docs/phase0-findings.md.
const uid = platform() === 'win32' ? 1000 : process.getuid?.() ?? 1000;
const gid = platform() === 'win32' ? 1000 : process.getgid?.() ?? 1000;

// Same knob the runtime uses, so a fleet cannot build with one engine and run
// with another.
const bin = process.env.CONTAINER_BIN?.trim() || 'podman';
const image = process.env.AGENT_IMAGE?.trim() || 'sdlc-agent:latest';

const args = [
  'build',
  '-t', image,
  '--build-arg', `AGENT_UID=${uid}`,
  '--build-arg', `AGENT_GID=${gid}`,
  '-f', 'docker/Containerfile.agent',
  'docker',
];

console.log(`${bin} ${args.join(' ')}`);
const result = spawnSync(bin, args, { stdio: 'inherit', shell: false });
process.exit(result.status ?? 1);
