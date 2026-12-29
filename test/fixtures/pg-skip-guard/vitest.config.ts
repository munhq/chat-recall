// The configuration of the repository, on the two fixtures of test/pg-skip-guard.test.ts.
import { fileURLToPath } from 'node:url';
import base from '../../../vitest.config.js';

export default { ...base, test: { ...base.test, root: fileURLToPath(new URL('../../..', import.meta.url)), include: ['test/fixtures/pg-skip-guard/*.pg.test.ts'] } };
