import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@st-mp/protocol': path.resolve(__dirname, 'packages/protocol/src/index.ts'),
      '@st-mp/room-server': path.resolve(__dirname, 'packages/room-server/src/index.ts'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['packages/**/*.test.ts', 'tests/**/*.test.ts'],
    server: {
      deps: {
        external: ['node:sqlite'],
      },
    },
  },
});
