import { describe, expect, test } from 'bun:test';

import { ColumnBuilder, IntegerColumnBuilder, columnBuilders as t, TimestampColumnBuilder } from '../src/index.ts';

describe('column builders: one builder per column type', () => {
  test('a modifier of a type is only there on that type', () => {
    expect('defaultNow' in t.timestamp()).toBe(true);
    expect('defaultNow' in t.uuid()).toBe(false);
    expect('generatedAlwaysAsIdentity' in t.integer()).toBe(true);
    expect('generatedAlwaysAsIdentity' in t.bigint()).toBe(true);
    expect('generatedAlwaysAsIdentity' in t.smallint()).toBe(true);
    expect('generatedByDefaultAsIdentity' in t.integer()).toBe(true);
    expect('generatedAlwaysAsIdentity' in t.numeric()).toBe(false);
    expect('generatedAlwaysAsIdentity' in t.doublePrecision()).toBe(false);
  });

  test('notNull(false) takes NOT NULL back and keeps the builder of the type', () => {
    const column = t.timestamp().notNull().notNull(false);
    expect(column.spec.notNull).toBe(false);
    expect(column).toBeInstanceOf(TimestampColumnBuilder);
  });

  test('the identity modifiers set the kind of identity and NOT NULL', () => {
    expect(t.integer().generatedAlwaysAsIdentity().spec).toMatchObject({ identity: 'always', notNull: true });
    expect(t.smallint().generatedByDefaultAsIdentity().spec).toMatchObject({ identity: 'byDefault', notNull: true });
  });

  test('text, smallint and double precision', () => {
    expect(t.text().spec).toMatchObject({ kind: 'text', sqlType: 'text' });
    expect(t.smallint().spec).toMatchObject({ kind: 'smallint', sqlType: 'smallint' });
    expect(t.doublePrecision().spec).toMatchObject({ kind: 'doublePrecision', sqlType: 'double precision' });
  });

  test('date is a plain column: no defaultNow(), no identity', () => {
    expect(t.date().spec).toMatchObject({ kind: 'date', sqlType: 'date' });
    expect(t.date('day').array().spec).toMatchObject({ kind: 'date', sqlType: 'date', name: 'day', array: true });
    expect(t.date()).not.toBeInstanceOf(TimestampColumnBuilder);
    expect('defaultNow' in t.date()).toBe(false);
  });

  test('int() is integer() under its short name', () => {
    expect(t.int).toBe(t.integer);
    expect(t.int('n').spec).toEqual(t.integer('n').spec);
  });

  test('a chain keeps its builder; an array column is a plain column', () => {
    expect(t.timestamp().notNull()).toBeInstanceOf(TimestampColumnBuilder);
    expect(t.bigint().notNull().default(0)).toBeInstanceOf(IntegerColumnBuilder);
    expect(t.timestamp().array()).toBeInstanceOf(ColumnBuilder);
    expect(t.timestamp().array()).not.toBeInstanceOf(TimestampColumnBuilder);
  });

  test('the spec records the column kind', () => {
    expect(t.timestamp().spec.kind).toBe('timestamp');
    expect(t.enum(['a']).spec.kind).toBe('varchar');
  });

  test('a repeated modifier is not an error: the last call wins', () => {
    expect(t.varchar().default('a').default('b').spec.default).toBe('b');
    expect(t.varchar().notNull().notNull().spec.notNull).toBe(true);
  });
});
