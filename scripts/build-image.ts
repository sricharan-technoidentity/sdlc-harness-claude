#!/usr/bin/env tsx
import { spawnSync } from 'node:child_process';
import { platform } from 'node:os';

// Cross-platform helper for `npm run image:build`.
// The original one-liner used `$(id -u)` which does not exist on Windows.
// On Windows we default to 1000:1000 because Linux containers on Docker Desktop
// do not map to Windows users; on POSIX hosts we use the real uid/gid so
// bind-mounted files are owned by the host user.
const uid = platform() === 'win32' ? 1000 : process.getuid?.() ?? 1000;
const gid = platform() === 'win32' ? 1000 : process.getgid?.() ?? 1000;

const args = [
  'build',
  '-t', 'sdlc-agent:latest',
  '--build-arg', `AGENT_UID=${uid}`,
  '--build-arg', `AGENT_GID=${gid}`,
  '-f', 'docker/Dockerfile.agent',
  'docker',
];

console.log(`docker ${args.join(' ')}`);
const result = spawnSync('docker', args, { stdio: 'inherit', shell: false });
process.exit(result.status ?? 1);
