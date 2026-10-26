#!/usr/bin/env node
// Remove generated local test artifacts without touching source files or secrets.
// Usage:
//   node scripts/clean-local.mjs [--dry-run] [--force] [--keep-build]
//
// Defaults to removing:
//   .wrangler/state   local Durable Objects, R2 objects, cache and trace data
//   .wrangler/tmp     Wrangler temporary bundles
//   node_modules/.vite  Vite dependency cache
//   coverage          test coverage output
//   dist, dist-worker build output (skip with --keep-build)
//
// The script refuses to run while a local dev server is listening, because
// deleting .wrangler/state underneath a running Worker can corrupt its SQLite
// files or be immediately recreated by the process.

import { lstat, readdir, rm } from 'node:fs/promises';
import net from 'node:net';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const force = args.has('--force');
const keepBuild = args.has('--keep-build');
const help = args.has('--help') || args.has('-h');
const knownFlags = new Set(['--dry-run', '--force', '--keep-build', '--help', '-h']);
const unknown = [...args].filter((arg) => !knownFlags.has(arg));
const devPorts = [5173, 5174, 8787];

const targets = [
  { path: '.wrangler/state', label: 'local dev data (accounts, buckets, files, local R2 objects, traces)' },
  { path: '.wrangler/tmp', label: 'Wrangler temporary bundles' },
  { path: 'node_modules/.vite', label: 'Vite dependency cache' },
  { path: 'coverage', label: 'test coverage output' },
  ...(keepBuild ? [] : [
    { path: 'dist', label: 'frontend build output' },
    { path: 'dist-worker', label: 'Worker build output' },
  ]),
];

if (help) {
  console.log(`Clean local test artifacts in ${root}

Usage: node scripts/clean-local.mjs [options]

Options:
  --dry-run      Show what would be removed without deleting anything
  --force        Delete even if a local dev server is running
  --keep-build   Keep dist/ and dist-worker/
  -h, --help     Show this help

Removed by default: ${targets.map((target) => target.path).join(', ')}
Never removed: source files, .dev.vars, .env files, node_modules.`);
  process.exit(0);
}

if (unknown.length) {
  console.error(`Unknown option(s): ${unknown.join(', ')}`);
  console.error('Run with --help for usage.');
  process.exit(2);
}

function assertInsideRepository(relativePath) {
  const absolutePath = resolve(root, relativePath);
  const relativeToRoot = relative(root, absolutePath);
  if (!relativeToRoot || relativeToRoot.startsWith('..') || isAbsolute(relativeToRoot)) {
    throw new Error(`Refusing to clean a path outside the repository: ${absolutePath}`);
  }
  return absolutePath;
}

async function pathSize(target) {
  const info = await lstat(target).catch(() => null);
  if (!info) return 0;
  if (!info.isDirectory() || info.isSymbolicLink()) return info.size;
  let total = 0;
  for (const entry of await readdir(target, { withFileTypes: true })) {
    total += await pathSize(join(target, entry.name));
  }
  return total;
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function portInUse(port) {
  return new Promise((resolvePort) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (inUse) => { socket.destroy(); resolvePort(inUse); };
    socket.setTimeout(500);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function main() {
  console.log(`Local test cleanup${dryRun ? ' (dry run)' : ''}`);
  console.log(`Repository: ${root}`);

  const listening = (await Promise.all(devPorts.map(async (port) => (await portInUse(port)) ? port : null))).filter(Boolean);
  if (listening.length && !force) {
    console.error(`\nRefusing to clean while a local dev server is listening on port ${listening.join(', ')}.`);
    console.error('Stop `npm run dev` first, or pass --force if you are sure the process is unrelated.');
    process.exitCode = 1;
    return;
  }
  if (listening.length && force) {
    console.warn(`\nWarning: port ${listening.join(', ')} is still listening; deleting local state anyway (--force).`);
  }

  let removed = 0;
  let bytes = 0;
  for (const target of targets) {
    const absolutePath = assertInsideRepository(target.path);
    const info = await lstat(absolutePath).catch(() => null);
    if (!info) {
      console.log(`- skip   ${target.path} (not found)`);
      continue;
    }
    const size = await pathSize(absolutePath);
    if (dryRun) {
      console.log(`- would remove ${target.path} (${formatBytes(size)}) - ${target.label}`);
      continue;
    }
    await rm(absolutePath, { recursive: true, force: true });
    removed += 1;
    bytes += size;
    console.log(`- removed ${target.path} (${formatBytes(size)}) - ${target.label}`);
  }

  // Keep the working tree tidy when .wrangler only held generated state.
  const wranglerDirectory = assertInsideRepository('.wrangler');
  if (!dryRun) {
    const remaining = await readdir(wranglerDirectory).catch(() => null);
    if (remaining && remaining.length === 0) await rm(wranglerDirectory, { recursive: true, force: true });
  }

  if (dryRun) {
    console.log('\nDry run complete: nothing was deleted.');
  } else {
    console.log(`\nDone: removed ${removed} path(s), freed ${formatBytes(bytes)}.`);
    console.log('Local dev data and build outputs will be recreated on the next `npm run dev` or `npm run build`.');
  }
}

await main();
