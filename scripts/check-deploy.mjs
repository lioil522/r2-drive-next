import { readFile, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve } from 'node:path';

const root = process.cwd();
const required = [
  'wrangler.jsonc', 'worker/index.ts', 'worker/durable-objects/drive-catalog.ts',
  'worker/durable-objects/job-coordinator.ts', 'frontend/index.html', 'frontend/src/App.tsx',
  'packages/contracts/api.ts', '.dev.vars.example', 'README.md',
  'scripts/run-wrangler.mjs', 'scripts/build-worker.mjs',
];
const errors = [];
for (const name of required) {
  try { await access(resolve(root, name), constants.R_OK); }
  catch { errors.push(`Missing required deployment file: ${name}`); }
}
const config = await readFile(resolve(root, 'wrangler.jsonc'), 'utf8').catch(() => '');
// NOTE: Cloudflare Git 集成直接执行 `wrangler deploy`，不会经过 run-wrangler.mjs，
// 因此必须通过 build.command + no_bundle 让项目自己的 esbuild 打包 Worker。
for (const needle of ['"main": "dist-worker/index.mjs"', '"no_bundle": true', '"command": "node scripts/build-worker.mjs"', '"class_name": "DriveCatalog"', '"class_name": "JobCoordinator"', '"new_sqlite_classes"', '"assets"']) {
  if (!config.includes(needle)) errors.push(`wrangler.jsonc is missing expected configuration: ${needle}`);
}
const workerBuilder = await readFile(resolve(root, 'scripts/build-worker.mjs'), 'utf8').catch(() => '');
if (!workerBuilder.includes("const conditions = ['workerd', 'worker', 'import'];") || !workerBuilder.includes("platform: 'neutral'")) {
  errors.push("scripts/build-worker.mjs must use conditions ['workerd', 'worker', 'import'] with platform 'neutral' (no browser/node conditions).");
}
const wranglerRunner = await readFile(resolve(root, 'scripts/run-wrangler.mjs'), 'utf8').catch(() => '');
if (!wranglerRunner.includes("WRANGLER_BUILD_CONDITIONS: wranglerBuildConditions") || !wranglerRunner.includes("WRANGLER_BUILD_PLATFORM: wranglerBuildPlatform") || !wranglerRunner.includes("condition !== 'browser'") || !wranglerRunner.includes("'workerd,worker'") || !wranglerRunner.includes("const wranglerBuildPlatform = 'node'")) {
  errors.push('scripts/run-wrangler.mjs must set workerd,worker conditions, filter out browser, and force WRANGLER_BUILD_PLATFORM=node.');
}
const vars = await readFile(resolve(root, '.dev.vars.example'), 'utf8').catch(() => '');
for (const key of ['ENCRYPTION_KEY', 'SESSION_SECRET', 'SETUP_TOKEN']) if (!vars.includes(`${key}=`)) errors.push(`.dev.vars.example is missing ${key}`);
// A local .dev.vars file is expected during development. Check only that it is ignored by Git.
const gitignore = await readFile(resolve(root, '.gitignore'), 'utf8').catch(() => '');
if (!gitignore.split(/\r?\n/).some((line) => line.trim() === '.dev.vars')) {
  errors.push('.gitignore must contain an explicit .dev.vars entry so local secrets are ignored.');
}

if (errors.length) {
  console.error('Deployment preflight: FAIL');
  for (const error of errors) console.error(`- ${error}`);
  process.exitCode = 1;
} else {
  console.log('Deployment preflight: PASS');
  console.log('Config presence and required bindings/secrets template were checked. This is not a live Cloudflare deployment test.');
}
