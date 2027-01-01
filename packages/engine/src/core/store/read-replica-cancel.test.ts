/**
 * The replica cancels a read when it replays a change of the rows that the read uses. The pool of `openPgPoolRo` runs that
 * read once more on the replica, and then on the primary. The two pools are fakes that answer, or throw the error of a cancel.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { setStoreClients } from './clients.js';
import { isReplicaCancel, openPgPool, openPgPoolRo, tenantQuery, tenantQueryRo } from './pg-pool.js';

const PRIMARY = 'postgres://primary.example/app';
const REPLICA = 'postgres://replica.example/app';
const TEXT = 'canceling statement due to conflict with recovery';
const cancel = () => Object.assign(new Error(TEXT), { code: '40001' });

const calls: string[] = [];
let errors: Record<string, unknown[]> = {};

function statement(name: string, sql: string) {
  if (/^(BEGIN|COMMIT|ROLLBACK|SET|SELECT set_config)/i.test(sql.trim())) return { rows: [] };
  calls.push(name);
  const error = errors[name]?.shift();
  if (error) throw error;
  return { rows: [{ from: name }] };
}

function fakePool(url: string) {
  const name = url === REPLICA ? 'replica' : 'primary';
  const query = async (sql: string) => statement(name, sql);
  return { query, connect: async () => ({ query, on() {}, removeListener() {}, release() {} }) };
}

const before = { rw: process.env.DATABASE_URL, ro: process.env.DATABASE_URL_RO };
const put = (key: string, value?: string) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };

beforeAll(() => {
  setStoreClients({ pgPool: fakePool } as never);
  put('DATABASE_URL', PRIMARY);
  put('DATABASE_URL_RO', REPLICA);
});
afterAll(() => {
  put('DATABASE_URL', before.rw);
  put('DATABASE_URL_RO', before.ro);
});
beforeEach(() => { calls.length = 0; errors = {}; });

const reads: [string, () => Promise<{ rows: unknown[] }>][] = [
  ['query of the pool', async () => (await openPgPoolRo()).query('SELECT 1')],
  ['tenantQuery', async () => tenantQuery(await openPgPoolRo(), 't1', 'SELECT 1')],
  ['tenantQueryRo', async () => tenantQueryRo(await openPgPoolRo(), await openPgPool(PRIMARY), 't1', 'SELECT 1')],
];

describe.each(reads)('a read of the replica with %s', (_name, read) => {
  test('the replica answers, and the primary gets no read', async () => {
    expect((await read()).rows).toEqual([{ from: 'replica' }]);
    expect(calls).toEqual(['replica']);
  });

  test('one cancel: the replica answers the second attempt', async () => {
    errors = { replica: [cancel()] };
    expect((await read()).rows).toEqual([{ from: 'replica' }]);
    expect(calls).toEqual(['replica', 'replica']);
  });

  test('two cancels: the primary answers', async () => {
    errors = { replica: [cancel(), cancel()] };
    expect((await read()).rows).toEqual([{ from: 'primary' }]);
    expect(calls).toEqual(['replica', 'replica', 'primary']);
  });

  test('a wrong statement runs once', async () => {
    errors = { replica: [Object.assign(new Error('syntax error'), { code: '42601' })] };
    await expect(read()).rejects.toMatchObject({ code: '42601' });
    expect(calls).toEqual(['replica']);
  });
});

test('a write conflict of two transactions is no cancel of the replica', () => {
  expect(isReplicaCancel(cancel())).toBe(true);
  expect(isReplicaCancel(Object.assign(new Error('could not serialize access due to concurrent update'), { code: '40001' }))).toBe(false);
  expect(isReplicaCancel(undefined)).toBe(false);
});

test('tenantQuery on the pool of the primary runs once', async () => {
  errors = { primary: [cancel()] };
  await expect(tenantQuery(await openPgPool(PRIMARY), 't1', 'SELECT 1')).rejects.toMatchObject({ code: '40001' });
  expect(calls).toEqual(['primary']);
});
