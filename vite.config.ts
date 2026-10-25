import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { normalizePath } from 'vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';

export default defineConfig({
  root: 'frontend',
  plugins: [react(), viteStaticCopy({ targets: ['cmaps', 'standard_fonts', 'wasm', 'iccs'].map((directory) => ({
    src: normalizePath(fileURLToPath(new URL(`./node_modules/pdfjs-dist/${directory}/*`, import.meta.url))), dest: `pdfjs/${directory}`, rename: { stripBase: true },
  })) })],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: { '/api': 'http://127.0.0.1:8787' },
  },
  build: { outDir: '../dist', emptyOutDir: true, sourcemap: false },
  test: {
    // Vite's app root is ./frontend, while the unit tests live in ./tests.
    include: ['../tests/**/*.test.ts'],
    environment: 'node',
  },
});
