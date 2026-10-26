import { build } from 'esbuild';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinModules } from 'node:module';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

// NOTE: 使用项目自有的 esbuild 预打包 Worker，替代 Wrangler 内置的 esbuild 步骤。
// 这样可以在代码层面控制 export conditions，确保 AWS SDK v3 选择 Node.js 版 XML 解析器
// 而非依赖 DOMParser 的浏览器版。配合 wrangler.jsonc 中的 no_bundle: true 使用。
// 参见 https://github.com/cloudflare/workers-sdk/issues/10755

// HACK: 使用 neutral 平台而非 node，因为 node 平台会让 esbuild 对 CJS 依赖生成
// __require shim（动态 require），而 Workers ESM 运行时不支持动态 require。
// neutral 平台将 CJS 模块静态转换为 ESM，同时不会隐式启用 browser 条件。
// NOTE: 不能包含 'node' 条件——@smithy/core 等包的 exports 中 node 条件直接映射到
// CJS 入口（dist-cjs/），而 CJS 内部的 require('node:stream') 在 ESM bundle 中
// 无法使用。用 'import' 条件代替，它映射到 ESM 入口（dist-es/）。
// 同样不能包含 'browser' 条件，否则 AWS SDK 会选择依赖 DOMParser 的 XML 解析器。
const conditions = ['workerd', 'worker', 'import'];

// node: 内置模块由 Workers 运行时通过 nodejs_compat 提供，不打包进 bundle
const external = builtinModules.flatMap((mod) => [mod, `node:${mod}`]);

await build({
  entryPoints: [resolve(root, 'worker/index.ts')],
  bundle: true,
  outfile: resolve(root, 'dist-worker/index.mjs'),
  format: 'esm',
  target: 'esnext',
  platform: 'neutral',
  conditions,
  external,
  mainFields: ['module', 'main'],
  minify: false,
  sourcemap: false,
  logLevel: 'info',
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  banner: {
    js: '// Auto-bundled by scripts/build-worker.mjs — do not edit',
  },
});

console.log(`[build-worker] conditions=${conditions.join(',')}; platform=neutral`);
