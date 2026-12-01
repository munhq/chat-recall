import { defineConfig } from 'vitest/config';
import base from './vitest.config';

// The headless e2e suites (munhq/desk#264): each one drives the product through its HTTP API against the stateful twins
// of @munhq/twins, so they need no secret and no network. They run in the check `e2e`, and the images wait for it.
// The base config stays as it is, except the files: `include` and `exclude` replace the lists of the base.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['packages/*/src/**/*.e2e.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
});
