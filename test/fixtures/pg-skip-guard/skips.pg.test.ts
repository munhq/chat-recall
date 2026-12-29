import { describe, expect, test } from 'vitest';

test('one test runs', () => { expect(1).toBe(1); });

describe.skip('the Postgres half', () => {
  test('needs a database', () => {});
});
