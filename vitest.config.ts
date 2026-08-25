import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Type safety is `tsc --noEmit`'s job (npm run typecheck); vitest strips types via esbuild and
    // runs the specs as real ESM. Same split as the SDK repo.
    environment: 'node',
  },
});
