import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    server: {
      deps: {
        // Loaded by Node as built, like in production: core's modules import
        // each other in a cycle that only native module loading resolves.
        external: [/\/packages\/core\/dist\//],
      },
    },
  },
});
