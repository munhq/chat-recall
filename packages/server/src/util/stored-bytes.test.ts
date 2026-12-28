import { beforeEach, expect, test, vi } from 'vitest';

const db = vi.hoisted(() => ({
  rows: new Map<string, string>(),
  measured: 0,
  size: 100,
  gate: null as Promise<void> | null,
}));

vi.mock('../imports.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../imports.js')>();
  return {
    ...real,
    createStore: async () => ({
      approxStoredBytes: async () => { db.measured++; await db.gate; return db.size; },
      kvGet: async (scope: string, key: string) => {
        const value = db.rows.get(`${scope}/${key}`);
        return value === undefined ? null : { value, updated_at: 0 };
      },
      kvSet: async (scope: string, key: string, value: string) => { db.rows.set(`${scope}/${key}`, value); },
      close: async () => {},
    }),
  };
});

/** A server that has just started: its caches are empty, and the database is the same. */
async function freshServer() {
  vi.resetModules();
  return import('./billing.js');
}
const age = (ms: number, bytes: number) => db.rows.set('meter/stored_bytes', JSON.stringify({ bytes, at: Date.now() - ms }));

beforeEach(() => { db.rows.clear(); db.measured = 0; db.size = 100; db.gate = null; });

test('a second server and a restart take the size that is stored, with no measurement', async () => {
  expect(await (await freshServer()).tenantStoredBytes('acme')).toBe(100);
  expect(await (await freshServer()).tenantStoredBytes('acme')).toBe(100);
  expect(db.measured).toBe(1);
});

test('parallel first requests share one measurement', async () => {
  const s = await freshServer();
  expect(await Promise.all([s.tenantStoredBytes('acme'), s.tenantStoredBytes('acme')])).toEqual([100, 100]);
  expect(db.measured).toBe(1);
});

test('an old size answers at once, and one server measures it again', async () => {
  age(11 * 60_000, 40);
  let open = () => {};
  db.gate = new Promise<void>((done) => { open = done; });
  const [a, b] = [await freshServer(), await freshServer()];
  // The measurement cannot end before `open`, so these answers did not wait for it.
  expect(await a.tenantStoredBytes('acme')).toBe(40);
  expect(await b.tenantStoredBytes('acme')).toBe(40);
  open();
  await vi.waitFor(() => expect(JSON.parse(db.rows.get('meter/stored_bytes')!).bytes).toBe(100));
  expect(db.measured).toBe(1);
  expect(await (await freshServer()).tenantStoredBytes('acme')).toBe(100);
});

test('after a delete of everything, every server reads 0', async () => {
  age(0, 5_000);
  await (await freshServer()).noteStorageWiped('acme');
  expect(await (await freshServer()).tenantStoredBytes('acme')).toBe(0);
  expect(db.measured).toBe(0);
});
