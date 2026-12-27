import { afterEach, describe, expect, test } from 'vitest';
import { PG_SCHEMA } from './pg-schema.js';
import { applyTableClasses, STORE_TABLE_CLASSES, tableComment, tableCommentsSql } from './table-classes.js';
import { pgPoolBuilder, setStoreClients, sharedRedis } from './clients.js';

describe('the class of each table', () => {
  test('each table of the schema has a class, and each class has a table', () => {
    const made = [...PG_SCHEMA.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)\s*\(/g)].map((m) => m[1]);
    expect([...new Set(made)].sort()).toEqual(Object.keys(STORE_TABLE_CLASSES).sort());
  });

  test('the comments stand after the last CREATE TABLE, so a new database has the table first', () => {
    expect(PG_SCHEMA.indexOf('COMMENT ON TABLE')).toBeGreaterThan(PG_SCHEMA.lastIndexOf('CREATE TABLE'));
  });

  test('a comment has its parts in the order that the check reads', () => {
    expect(tableComment({ class: 'record', retention: '90 days', reason: 'the law asks for it', text: 'The consents' }))
      .toBe('data-class: record; retention: 90 days; reason: the law asks for it; The consents');
  });

  test('a semicolon in a part is refused, because it would cut the comment', () => {
    expect(() => tableComment({ class: 'record', text: 'one; two' })).toThrow(/semicolon/);
  });

  test('names and texts are quoted', () => {
    expect(tableCommentsSql({ user: { class: 'record', text: "a person's account" } }))
      .toBe(`COMMENT ON TABLE "user" IS 'data-class: record; a person''s account';`);
  });

  test('only a comment that differs is written', async () => {
    const classes = { a: { class: 'record' as const, text: 'A' }, b: { class: 'record' as const, text: 'B' } };
    const sent: string[] = [];
    const pool = {
      async query(sql: string) {
        sent.push(sql);
        return { rows: [{ name: 'a', comment: 'data-class: record; A' }, { name: 'b', comment: null }] };
      },
    };
    expect(await applyTableClasses(pool, classes)).toEqual(['b']);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(`COMMENT ON TABLE "b" IS 'data-class: record; B';`);
  });
});

describe('the clients of the stores', () => {
  const key = Symbol.for('chat-recall.store-clients');
  const saved = (globalThis as any)[key];
  afterEach(() => setStoreClients(saved));

  test('with no registered client a pool fails with the reason, and Redis is absent', () => {
    setStoreClients(undefined);
    expect(() => pgPoolBuilder()).toThrow(/setStoreClients/);
    expect(sharedRedis()).toBeNull();
  });
});
