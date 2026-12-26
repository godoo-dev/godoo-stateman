import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
export default defineConfig({
  resolve: { alias: { '@godoo-dev/stateman': fileURLToPath(new URL('./src/index.ts', import.meta.url)) } },
  // Files share workers: one process per file cost more CPU than the tests.
  test: { include: ['tests/**/*.test.ts'], isolate: false },
});
