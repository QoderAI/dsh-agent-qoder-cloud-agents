import { defineConfig } from 'tsdown'

export default defineConfig([{
  entry: {
    index: 'src/index.ts',
    bin: 'src/bin.ts',
  },
  format: ['esm'],
  outDir: 'lib',
  dts: false,
  sourcemap: true,
  clean: false,
  platform: 'node',
  target: 'node24',
  // The published CLI checks engines.dsh without installing development dependencies.
  noExternal: [/^semver(\/|$)/],
  external: [
    /^@deepseek-ai\//,
    /^qoder-cloud-agents-sdk(\/|$)/,
    /^zod(\/|$)/,
    /^node:/,
  ],
}, {
  // DSH loads browser plugins as self-registering scripts, without ESM imports.
  entry: { 'model-picker': 'src/web.ts' },
  format: ['iife'],
  platform: 'browser',
  target: 'es2022',
  outDir: 'lib',
  clean: false,
  dts: false,
}])
