import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const wranglerBin = resolve(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

// AWS SDK v3's XML deserializer has a browser implementation that requires DOMParser.
// Wrangler's default esbuild platform is `browser`, which implicitly enables the
// `browser` export condition even when WRANGLER_BUILD_CONDITIONS omits it.
// Set BOTH variables: explicit Workers conditions and the `node` platform.
// The project has `nodejs_compat` enabled in wrangler.jsonc for SDK dependencies.
// See https://github.com/cloudflare/workers-sdk/issues/10755
const configuredConditions = (process.env.WRANGLER_BUILD_CONDITIONS || 'workerd,worker')
  .split(',')
  .map((condition) => condition.trim())
  .filter((condition) => condition && condition !== 'browser');
const wranglerBuildConditions = configuredConditions.length > 0
  ? configuredConditions.join(',')
  : 'workerd,worker';
// Force node platform so esbuild does not implicitly re-add the `browser` condition.
// Do not rely on a shell-specific environment prefix: this script is used on Windows too.
const wranglerBuildPlatform = 'node';

try {
  await access(wranglerBin);
} catch {
  console.error('Wrangler is not installed. Run "npm install" in the project root first.');
  process.exit(1);
}

const child = spawn(process.execPath, [wranglerBin, ...process.argv.slice(2)], {
  cwd: root,
  env: {
    ...process.env,
    // Both settings are required: excluding 'browser' in conditions alone is insufficient
    // while esbuild's platform remains 'browser'.
    WRANGLER_BUILD_CONDITIONS: wranglerBuildConditions,
    WRANGLER_BUILD_PLATFORM: wranglerBuildPlatform,
  },
  stdio: 'inherit',
});

console.log(`[wrangler] build conditions=${wranglerBuildConditions}; platform=${wranglerBuildPlatform}`);

child.on('error', (error) => {
  console.error(`Failed to start Wrangler: ${error.message}`);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  if (signal) {
    console.error(`Wrangler exited after signal ${signal}.`);
    process.exitCode = 1;
  } else {
    process.exitCode = code ?? 1;
  }
});
