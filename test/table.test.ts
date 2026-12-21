import { describe, expect, test } from 'bun:test';

import { sql } from 'kysely';

import { type AnyTable, AUTO_NAMES, defineTable, isTable, ref, renderSql, toSnakeCase } from '../src/index.ts';

const userTable = defineTable({
  name: 'user',
  columns: t => ({
    id: t.uuid().notNull().default(sql`gen_random_uuid()`),
    createdAt: t.timestamp({ withTimezone: true }).defaultNow().notNull(),
    nickname: t.varchar({ length: 32 }).notNull(),
    email: t.varchar(),
    status: t.enum(['active', 'banned']).notNull(),
    legacyName: t.varchar('legacy'),
  }),
  primaryKey: { columns: ['id'] },
  uniques: [{ columns: ['email'] }],
  indexes: [{ unique: true, columns: ['nickname'], where: c => sql`${c.email} is not null` }],
  checks: [{ expression: c => sql`char_length(${c.nickname}) >= 2` }],
});

describe('toSnakeCase', () => {
  test('converts camelCase to snake_case', () => {
    expect(toSnakeCase('createdAt')).toBe('created_at');
    expect(toSnakeCase('appleId')).toBe('apple_id');
    expect(toSnakeCase('id')).toBe('id');
    expect(toSnakeCase('already_snake')).toBe('already_snake');
  });

  test('the first letter is lowercased, not prefixed with an underscore', () => {
    expect(toSnakeCase('UserId')).toBe('user_id');
  });

  test('consecutive capitals are not split, like CamelCasePlugin', () => {
    expect(toSnakeCase('appleID')).toBe('apple_id');
    expect(toSnakeCase('parseJSONValue')).toBe('parse_jsonvalue'); // the boundary after an acronym is lost, like the plugin
  });
});

describe('defineTable: columns', () => {
  test('the column name is derived from the property name', () => {
    expect(userTable.spec.columns.map(c => c.name)).toEqual(['id', 'created_at', 'nickname', 'email', 'status', 'legacy']);
  });

  test('an explicit name overrides the derived one', () => {
    expect(userTable.spec.columns.find(c => c.key === 'legacyName')?.name).toBe('legacy');
  });

  test('sqlType reflects the builder parameters', () => {
    const byKey = Object.fromEntries(userTable.spec.columns.map(c => [c.key, c]));
    expect(byKey.createdAt?.sqlType).toBe('timestamp with time zone');
    expect(byKey.nickname?.sqlType).toBe('varchar(32)');
    expect(byKey.email?.sqlType).toBe('varchar');
    expect(byKey.status?.sqlType).toBe('varchar');
  });

  test('numeric with no parameters, a precision alone, and both; boolean', () => {
    const table = defineTable({
      name: 'amounts',
      columns: t => ({
        bare: t.numeric(),
        precise: t.numeric({ precision: 20 }),
        scaled: t.numeric('scaled', { precision: 10, scale: 2 }),
        named: t.numeric('named', { precision: 5 }),
        active: t.boolean().notNull().default(false),
        flag: t.boolean('is_flag'),
      }),
    });

    expect(table.spec.columns.map(c => [c.name, c.sqlType])).toEqual([
      ['bare', 'numeric'],
      ['precise', 'numeric(20)'],
      ['scaled', 'numeric(10, 2)'],
      ['named', 'numeric(5)'],
      ['active', 'boolean'],
      ['is_flag', 'boolean'],
    ]);
    expect(table.spec.columns.find(c => c.key === 'active')).toMatchObject({ kind: 'boolean', default: false, notNull: true });
  });

  test('enum() turns into a check on the values', () => {
    const check = userTable.spec.checks.find(c => c.name === 'user_status_check');
    expect(check).toBeDefined();
    expect(renderSql(check!.expression)).toBe(`"status" in ('active', 'banned')`);
  });

  test('two properties with the same database name are an error', () => {
    expect(() => defineTable({ name: 't', columns: t => ({ userId: t.uuid(), user_id: t.uuid() }) })).toThrow(
      /"user_id" is used twice/,
    );
  });

  test('enum().array() is not supported yet', () => {
    expect(() => defineTable({ name: 't', columns: t => ({ tags: t.enum(['a']).array() }) })).toThrow(
      /enum\(\)\.array\(\)/,
    );
  });

  test('enum() without values is an error', () => {
    expect(() => defineTable({ name: 't', columns: t => ({ s: t.enum([] as unknown as ['x']) }) })).toThrow(
      /non-empty list/,
    );
  });

  test('enum() takes a plain array of values, not only a literal list', () => {
    const values: ('new' | 'closed')[] = ['new', 'closed'];
    const table = defineTable({ name: 'ticket', columns: t => ({ status: t.enum(values) }) });
    expect(renderSql(table.spec.checks[0]!.expression)).toBe(`"status" in ('new', 'closed')`);
  });
});

describe('defineTable: auto-names', () => {
  test('the primary key is named without columns', () => {
    expect(userTable.spec.primaryKey?.name).toBe(`user_${AUTO_NAMES.primaryKey}`);
  });

  test('unique, index and check are built from the table and columns', () => {
    expect(userTable.spec.uniques.map(u => u.name)).toEqual(['user_email_uq']);
    expect(userTable.spec.indexes.map(i => i.name)).toEqual(['user_nickname_idx']);
    expect(userTable.spec.checks.map(c => c.name).toSorted()).toEqual(['user_nickname_check', 'user_status_check']);
  });

  test('a check name is built from the columns the expression references', () => {
    const table = defineTable({
      name: 'account',
      columns: t => ({ balance: t.numeric(), reserved: t.numeric() }),
      checks: [{ expression: c => sql`${c.reserved} <= ${c.balance}` }],
    });
    expect(table.spec.checks[0]?.name).toBe('account_reserved_balance_check');
  });

  test('a check with neither columns nor a name is an error', () => {
    expect(() =>
      defineTable({
        name: 't',
        columns: t => ({ a: t.integer() }),
        checks: [{ expression: () => sql`1 = 1` }],
      }),
    ).toThrow(/must reference at least one column/);
  });

  test('foreign key: name, columns and target resolve to database names', () => {
    const session = defineTable({
      name: 'session',
      columns: t => ({ id: t.uuid().notNull(), userId: t.uuid().notNull() }),
      primaryKey: { columns: ['id'] },
      foreignKeys: [{ columns: ['userId'], references: ref(userTable, ['id']), onDelete: 'cascade' }],
    });
    expect(session.spec.foreignKeys).toEqual([
      {
        name: 'session_user_id_fk',
        columns: ['user_id'],
        refTable: 'user',
        refColumns: ['id'],
        onDelete: 'cascade',
        onUpdate: undefined,
      },
    ]);
  });

  test('a foreign key to a missing target column is a runtime error', () => {
    const target = userTable as AnyTable;
    expect(() =>
      defineTable({
        name: 'session',
        columns: t => ({ userId: t.uuid() }),
        foreignKeys: [{ columns: ['userId'], references: ref(target, ['nope']) }],
      }),
    ).toThrow(/has no column nope/);
  });

  test('a long auto-name is shortened to 63 bytes with a hash', () => {
    const table = defineTable({
      name: 'user_resource_reconciliation_snapshot',
      columns: t => ({ reconciliationBatchIdentifier: t.uuid(), resourceKind: t.varchar() }),
      indexes: [{ columns: ['reconciliationBatchIdentifier', 'resourceKind'] }],
    });
    const name = table.spec.indexes[0]!.name;
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63);
    expect(name).toMatch(/_[0-9a-f]{8}$/);
    expect(name.startsWith('user_resource_reconciliation_snapshot_reconciliation_b')).toBe(true);
  });

  test('an explicit name over 63 bytes is an error', () => {
    expect(() =>
      defineTable({
        name: 't',
        columns: t => ({ a: t.integer() }),
        indexes: [{ name: 'i'.repeat(64), columns: ['a'] }],
      }),
    ).toThrow(/is 64 bytes long/);
  });

  test('two indexes on the same columns share an auto-name, which is an error', () => {
    expect(() =>
      defineTable({
        name: 't',
        columns: t => ({ a: t.integer() }),
        indexes: [{ columns: ['a'] }, { unique: true, columns: ['a'] }],
      }),
    ).toThrow(/index name "t_a_idx" is used twice/);
  });

  test('unique and check share one namespace', () => {
    expect(() =>
      defineTable({
        name: 't',
        columns: t => ({ a: t.integer() }),
        uniques: [{ columns: ['a'] }],
        checks: [{ name: 't_a_uq', expression: c => sql`${c.a} > 0` }],
      }),
    ).toThrow(/is taken twice/);
  });

  test('an index named like a unique constraint is an error', () => {
    expect(() =>
      defineTable({
        name: 't',
        columns: t => ({ a: t.integer() }),
        uniques: [{ columns: ['a'] }],
        indexes: [{ name: 't_a_uq', columns: ['a'] }],
      }),
    ).toThrow(/same name as the unique/);
  });
});

describe('defineTable: concurrently', () => {
  test('an index can ask to be built concurrently; by default it is not', () => {
    const table = defineTable({
      name: 't',
      columns: t => ({ a: t.integer(), b: t.integer() }),
      indexes: [{ columns: ['a'], concurrently: true }, { columns: ['b'] }],
    });

    expect(table.spec.indexes.map(index => [index.name, index.concurrently])).toEqual([
      ['t_a_idx', true],
      ['t_b_idx', false],
    ]);
  });
});

describe('defineTable: expressions', () => {
  test('a check may be assembled from fragments; the name covers every column referenced', () => {
    const table = defineTable({
      name: 'account',
      columns: t => ({ balance: t.numeric(), reserved: t.numeric() }),
      checks: [
        {
          expression: c => {
            const positive = sql`${c.balance} >= 0`;

            return sql`${positive} and ${c.reserved} <= ${c.balance}`;
          },
        },
      ],
    });
    expect(table.spec.checks[0]?.name).toBe('account_balance_reserved_check');
    expect(renderSql(table.spec.checks[0]!.expression)).toBe('"balance" >= 0 and "reserved" <= "balance"');
  });

  test('a default that cannot be rendered is reported with the table and column', () => {
    expect(() =>
      defineTable({
        name: 't',
        columns: t => ({ since: t.timestamp().default(sql`${new Date(0)}`) }),
      }),
    ).toThrow(/^t\.since: default: cannot interpolate into sql``/);
  });

  test('a check that cannot be rendered is reported with the table and the check name', () => {
    expect(() =>
      defineTable({
        name: 't',
        columns: t => ({ a: t.integer() }),
        checks: [{ expression: c => sql`${c.a} = ${{ nope: 1 }}` }],
      }),
    ).toThrow(/^t: check t_a_check: cannot interpolate into sql``: \{"nope":1\}/);
  });

  test('a partial index condition that cannot be rendered is reported with the index name', () => {
    expect(() =>
      defineTable({
        name: 't',
        columns: t => ({ a: t.integer() }),
        indexes: [{ columns: ['a'], where: c => sql`${c.a} in ${[1, 2]}` }],
      }),
    ).toThrow(/^t: index t_a_idx: cannot interpolate into sql``: \[1,2\], for a list use inArray\(\) or sql\.join\(\)/);
  });

  test('a column reference renders the exact database name, even with a dot in it', () => {
    const table = defineTable({
      name: 't',
      columns: t => ({ odd: t.integer('a.b') }),
      checks: [{ expression: c => sql`${c.odd} > 0` }],
    });
    expect(renderSql(table.spec.checks[0]!.expression)).toBe('"a.b" > 0');
    expect(table.spec.checks[0]?.name).toBe('t_a.b_check');
  });
});

describe('defineTable: extends', () => {
  const accountBase = defineTable({
    name: 'account',
    columns: t => ({
      id: t.uuid().notNull(),
      email: t.varchar().notNull(),
      ownerId: t.uuid(),
    }),
    primaryKey: { columns: ['id'] },
    uniques: [{ columns: ['email'] }],
    foreignKeys: [{ columns: ['ownerId'], references: ref(userTable, ['id']) }],
    checks: [{ expression: c => sql`${c.email} = lower(${c.email})` }],
  });

  test('the name, the columns and the constraints come from the base; own ones are added after them', () => {
    const table = defineTable({
      extends: accountBase,
      columns: (t, base) => ({ ...base, nickname: t.varchar() }),
      uniques: [{ columns: ['nickname'] }],
      indexes: [{ columns: ['email', 'nickname'] }],
    });

    expect(table.spec.name).toBe('account');
    expect(table.spec.columns.map(c => c.name)).toEqual(['id', 'email', 'owner_id', 'nickname']);
    expect(table.spec.primaryKey).toEqual({ name: 'account_pk', columns: ['id'] });
    expect(table.spec.uniques.map(u => u.name)).toEqual(['account_email_uq', 'account_nickname_uq']);
    expect(table.spec.indexes.map(i => i.name)).toEqual(['account_email_nickname_idx']);
    expect(table.spec.foreignKeys).toMatchObject([{ name: 'account_owner_id_fk', refTable: 'user', refColumns: ['id'] }]);
    expect(table.spec.checks.map(c => c.name)).toEqual(['account_email_check']);
  });

  test('the base is left as it was', () => {
    defineTable({ extends: accountBase, columns: (t, base) => ({ ...base, nickname: t.varchar() }) });

    expect(accountBase.spec.columns.map(c => c.name)).toEqual(['id', 'email', 'owner_id']);
    expect(accountBase.spec.uniques).toHaveLength(1);
  });

  test('a base column can be loosened with notNull(false)', () => {
    const table = defineTable({
      extends: accountBase,
      columns: (_t, base) => ({ ...base, email: base.email.notNull(false) }),
    });

    expect(table.spec.columns.find(c => c.key === 'email')?.notNull).toBe(false);
  });

  test('base constraints are resolved against the new columns', () => {
    const table = defineTable({
      extends: accountBase,
      columns: (t, base) => ({ ...base, email: t.varchar('mail').notNull() }),
    });

    expect(table.spec.uniques).toEqual([{ name: 'account_mail_uq', columns: ['mail'] }]);
    expect(renderSql(table.spec.checks[0]!.expression)).toBe('"mail" = lower("mail")');
  });

  test('leaving out a column a base constraint needs is an error', () => {
    expect(() =>
      defineTable({
        extends: accountBase,
        columns: (_t, { email: _email, ...rest }) => rest,
      }),
    ).toThrow('account: no column email');
  });

  test('an own name replaces the base one, and the auto-names follow it', () => {
    const table = defineTable({ name: 'member', extends: accountBase, columns: (_t, base) => base });

    expect(table.spec.name).toBe('member');
    expect(table.spec.primaryKey?.name).toBe('member_pk');
    expect(table.spec.uniques.map(u => u.name)).toEqual(['member_email_uq']);
  });

  test('a plain table without a name is an error at runtime too', () => {
    // @ts-expect-error the types ask for the name as well
    expect(() => defineTable({ columns: t => ({ id: t.uuid() }) })).toThrow('a table needs a name');
  });

  test('a second primary key is an error', () => {
    expect(() =>
      defineTable({ extends: accountBase, columns: (_t, base) => base, primaryKey: { columns: ['email'] } }),
    ).toThrow('the primary key comes from the base table');
  });

  test('an extended table can be extended in turn', () => {
    const middle = defineTable({
      extends: accountBase,
      columns: (t, base) => ({ ...base, nickname: t.varchar() }),
      uniques: [{ columns: ['nickname'] }],
    });
    const table = defineTable({
      extends: middle,
      columns: (t, base) => ({ ...base, bio: t.text() }),
    });

    expect(table.spec.columns.map(c => c.name)).toEqual(['id', 'email', 'owner_id', 'nickname', 'bio']);
    expect(table.spec.uniques.map(u => u.name)).toEqual(['account_email_uq', 'account_nickname_uq']);
  });

  test('a table without the stored constraints, from an older copy of the package, cannot be extended', () => {
    const old = { ...accountBase } as AnyTable;
    delete (old as unknown as Record<symbol, unknown>)[Symbol.for('kysely-ddl.table.constraints')];

    expect(() => defineTable({ extends: old, columns: () => ({}) })).toThrow('cannot be extended');
  });
});

describe('isTable', () => {
  test('true for a table, false for anything shaped like one', () => {
    expect(isTable(userTable)).toBe(true);
    expect(isTable({ _: { name: 'user', columns: {} }, spec: userTable.spec })).toBe(false);
    expect(isTable(undefined)).toBe(false);
    expect(isTable(null)).toBe(false);
    expect(isTable('user')).toBe(false);
  });

  test('the brand is shared by `Symbol.for`, so another copy of the package is recognized', () => {
    const other = { spec: userTable.spec, [Symbol.for('kysely-ddl.table')]: true };
    expect(isTable(other)).toBe(true);
  });
});
