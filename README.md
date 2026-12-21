# kysely-ddl

[![CI](https://github.com/hehmonke/kysely-ddl/actions/workflows/ci.yml/badge.svg)](https://github.com/hehmonke/kysely-ddl/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/kysely-ddl)](https://www.npmjs.com/package/kysely-ddl)
[![license](https://img.shields.io/npm/l/kysely-ddl)](LICENSE)

PostgreSQL schema as TypeScript code, SQL migrations generated from snapshot
diffs, Kysely table types, and a migration runner on top of your `Kysely`.

- **PostgreSQL only.** Tested with `pg` (Node and Bun) and with `Bun.SQL` through a Kysely dialect.
- **Column names stay literal in the types**, so the Kysely interface is derived
  from the column names in the database, without casing plugins or conventions.
- **Diffs are computed against a snapshot**, not a live database: generation is deterministic.
- **Migrations are plain `.sql` files**, run either by the built-in runner or by
  Kysely's `Migrator`: the journal is shared.

## Installation

```bash
bun add kysely-ddl kysely
# or
npm install kysely-ddl kysely
```

`kysely >= 0.29` is a peer dependency. The driver is yours: `pg` under Node or
Bun, or any PostgreSQL dialect for Kysely. Runtime: Node >= 20 or Bun >= 1.2.

## Entry points

| import | contents |
|---|---|
| `kysely-ddl` | table definitions, migration generation, migration files on disk, `InferKyselyTable` / `InferKyselyDatabase`, `jsonb` / `jsonbArray` |
| `kysely-ddl/migrator` | running migrations: `createMigrator` / `migrateToLatest` and `sqlFileMigrationProvider`. A separate entry point, so that a project which applies its migrations some other way does not pull the runner in |

## Quick start

`schema.ts`, the tables:

```ts
import { sql } from 'kysely';
import { defineTable, ref } from 'kysely-ddl';

export const userTable = defineTable({
  name: 'user',
  // builders arrive as an argument; they are not exported one by one
  columns: t => ({
    // no explicit column name -> derived from the property: created_at, apple_id, ...
    id: t.uuid().notNull().default(sql`gen_random_uuid()`),
    createdAt: t.timestamp({ withTimezone: true }).defaultNow().notNull(),
    nickname: t.varchar().notNull(),
    email: t.varchar(),
    status: t.enum(['active', 'banned']).notNull(),
  }),
  // no explicit names -> user_pk, user_nickname_idx, user_nickname_check
  primaryKey: { columns: ['id'] },
  indexes: [{ unique: true, columns: ['nickname'] }],
  checks: [{ expression: c => sql`char_length(${c.nickname}) >= 2` }],
});

export const sessionTable = defineTable({
  name: 'session',
  columns: t => ({
    id: t.uuid().notNull().default(sql`gen_random_uuid()`),
    userId: t.uuid().notNull(),
  }),
  primaryKey: { columns: ['id'] },
  foreignKeys: [{ columns: ['userId'], references: ref(userTable, ['id']), onDelete: 'cascade' }],
});
```

`generate.ts`, a new migration diffed against the latest snapshot:

```ts
import { generateMigration, readLatestSnapshot, writeMigration } from 'kysely-ddl';
import * as schema from './schema';

const dir = './migrations';
const result = generateMigration([schema.userTable, schema.sessionTable], readLatestSnapshot(dir));

if (result.changes.length === 0) {
  console.log('no changes');
} else {
  // one file, or two when the diff has indexes built CONCURRENTLY:
  // [ '20260910123045_migration', '20260910123046_migration_concurrently' ]
  console.log(writeMigration(dir, process.argv[2] ?? 'migration', result));
}
```

`migrate.ts`, applying migrations:

```ts
import { migrateToLatest } from 'kysely-ddl/migrator';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';

const db = new Kysely({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: process.env.DATABASE_URL }) }) });

try {
  const { applied } = await migrateToLatest({ db, migrationsDir: './migrations' });
  console.log(applied.length === 0 ? 'nothing to apply' : `applied: ${applied.join(', ')}`);
} finally {
  await db.destroy();
}
```

Types for queries:

```ts
import type { InferKyselyDatabase } from 'kysely-ddl';
import * as schema from './schema';

type DB = InferKyselyDatabase<typeof schema>;
const db = new Kysely<DB>({ dialect });

const rows = await db.selectFrom('user').select(['nickname', 'created_at']).execute();
//    ^? { nickname: string; created_at: Date }[]
```

## Describing tables

A hybrid: columns as chains, everything else as a declarative block.

| | |
|---|---|
| column types | `t.uuid` `t.varchar({ length })` `t.text` `t.smallint` `t.integer` (alias `t.int`) `t.bigint` `t.boolean` `t.numeric({ precision, scale })` `t.doublePrecision` `t.date` `t.timestamp({ withTimezone, precision })` `t.jsonb` `t.enum([...])` |
| modifiers | `.notNull()` `.default(v \| sql)` `.array()` `.$type<T>()`; on a timestamp `.defaultNow()`, on a smallint, integer or bigint `.generatedAlwaysAsIdentity()` and `.generatedByDefaultAsIdentity()` |
| table | `primaryKey` (composite too), `uniques`, `indexes` (unique, partial via `where`, a method via `using`, keys with an operator class, a sort order or an expression, built online via `concurrently`), `foreignKeys` (`onDelete` / `onUpdate`), `checks`; names are optional everywhere |
| expressions | Kysely's `` sql`...` ``: `${c.column}` is the column, `${value}` an inlined literal, fragments nest; `inArray(c.status, [...])` |

`sql` is Kysely's own template tag, imported from `kysely`; `kysely-ddl` has no
`sql` of its own. In a query `${value}` becomes a bind parameter; DDL has none,
so here it is inlined as an escaped literal, and `${c.column}` renders as the
quoted column name. Fragments compose the way they do in Kysely: a fragment
inside a fragment, `sql.join`, `sql.lit`, `sql.raw`. A value that cannot be
inlined, a `Date`, an object, an array, is an error at `defineTable`, naming the
table and the column, index or check.

Each column type has a builder of its own, and a modifier that applies to some
types only is offered exactly there: `defaultNow()` on a timestamp, the identity
modifiers on a smallint, integer or bigint. An array column is a plain column,
neither applies to it. The chain keeps its builder, so
`t.timestamp().notNull().defaultNow()` works.

`generatedAlwaysAsIdentity()` leaves the value to postgres: an insert that gives
one fails. `generatedByDefaultAsIdentity()` behaves like `serial`: the sequence
fills the value unless the insert gives one, which is what seeds with fixed ids
need. The sequence does not move past such ids by itself, so a seed ends with
`select setval(pg_get_serial_sequence('locale', 'id'), max(id)) from locale`.
Switching a column between the two is `ALTER COLUMN ... SET GENERATED`.

When a column name is not given, it is derived from the property name with the
same snake_case rule as Kysely's `CamelCasePlugin`: `createdAt` -> `created_at`,
`appleID` -> `apple_id`. A name can also be set explicitly, `t.uuid('id')`, and
then it is what ends up in the type. The builder takes the name first and the
config second: `t.varchar('title', { length: 200 })`.

TypeScript value types match what the driver returns, without modes like
`bigint({ mode })`: `bigint` and `numeric` are strings (no precision loss),
`smallint`, `integer` and `doublePrecision` are numbers, `text` is a string,
`date` and `timestamp` are `Date`, `jsonb` is `unknown`. A driver told to
return int8 as `bigint` is matched by the `bigint: true` infer option, see "Types
for Kysely". For another type use `$type<T>()` and convert on your side.

### `date()`

A calendar day without a time, postgres `date`. It is `Date` in the types because
both drivers return a `Date`, but not the same one:

| | `pg` | `Bun.SQL` |
|---|---|---|
| `'2024-03-15'` reads as | midnight in the process time zone | midnight UTC, `2024-03-15T00:00:00.000Z` |
| a `Date` is written as | its day in the process time zone | its day in UTC |

Each driver writes back what it read as the same day, so a value that only goes
through the database is safe. A `Date` built in code has to be at the driver's
midnight: `new Date(Date.UTC(2024, 2, 15))` for `Bun.SQL`,
`new Date(2024, 2, 15)` for `pg`. Take the day with `getUTCDate()` and friends
under `Bun.SQL`, with `getDate()` under `pg`. With the process in `TZ=UTC` the two
agree. To work with `'YYYY-MM-DD'` strings instead, tell the driver to leave oid
1082 (and 1182 for `date[]`) unparsed, `types.setTypeParser(1082, v => v)` in
`pg`, and type the column `t.date().$type<string>()`.

The default for today is `` .default(sql`current_date`) ``; `defaultNow()` is for
timestamps only. A `timestamp` column changed to `date()` becomes
`ALTER COLUMN ... TYPE date`, and postgres takes the day in the session's
`TimeZone`: under anything but UTC a value stored at midnight UTC can land on the
previous day. Run such a migration with `TimeZone` set to UTC, or edit the
generated statement to `TYPE date USING (... AT TIME ZONE 'UTC')::date`.

### `enum([...])`

The column stays `varchar`, the allowed values go into a check constraint named
`{table}_{column}_check`, and in TypeScript it is a union of string literals:

```sql
"status" varchar NOT NULL,
CONSTRAINT "user_status_check" CHECK ("status" in ('active', 'banned'))
```

The list is any array typed as string literals, not only one written in place,
so it can be shared with the validation layer:

```ts
const TicketStatus = z.enum(['new', 'in-progress', 'closed']);

status: t.enum(TicketStatus.options).notNull(), // 'new' | 'in-progress' | 'closed'
level: t.enum(Object.values(Level)), // a string enum
```

A plain `string[]` is a compile error: without literals the column would be typed
`string`, which is what `enum()` exists to avoid. Type the list, or use `varchar()`
with a check.

There is deliberately no native `create type ... as enum`: a new value cannot be
used in the same transaction that adds it, which breaks exactly when migrations
run in a single transaction. Changing the value list of `varchar` + check is a
regular `ALTER TABLE ... DROP CONSTRAINT ..., ADD CONSTRAINT ...`, and the diff
catches it. `enum().array()` is not supported yet.

### Foreign keys

The target is given through `ref(table, [columns])`, so TypeScript checks the
column names on both sides, and single-column and composite keys look the same:

```ts
foreignKeys: [
  { columns: ['ticketId', 'locale'], references: ref(ticketTranslationTable, ['ticketId', 'locale']), onDelete: 'cascade' },
],
```

Foreign keys are always emitted as separate `ALTER TABLE` statements after all
`CREATE TABLE`s, so declaration order and circular references do not matter.

### Indexes

A key in `columns` is a column, a column with options, or an expression; `using`
picks the access method, btree when it is not given:

```ts
indexes: [
  { using: 'gin', columns: [{ column: 'firstname', opclass: 'gin_trgm_ops' }] },
  { using: 'gin', columns: ['permissions'] }, // an int[] column, the default array_ops
  { columns: ['accountId', { column: 'createdAt', order: 'desc' }] },
  {
    unique: true,
    columns: [
      { expression: c => sql`least(${c.characterIdA}, ${c.characterIdB})` },
      { expression: c => sql`greatest(${c.characterIdA}, ${c.characterIdB})` },
    ],
  },
  {
    columns: [{ expression: c => sql`${c.metadata} ->> 'vehicleId'` }, 'status'],
    where: c => sql`${c.metadata} ->> 'type' = 'vehicle'`,
  },
],
```

Three of them in SQL, each on a table of its own:

```sql
CREATE INDEX "character_firstname_idx" ON "character" USING gin ("firstname" gin_trgm_ops);
CREATE INDEX "economy_posting_account_id_created_at_idx" ON "economy_posting" ("account_id","created_at" DESC);
CREATE UNIQUE INDEX "friend_character_id_a_character_id_b_idx" ON "friend" ((least("character_id_a", "character_id_b")),(greatest("character_id_a", "character_id_b")));
```

An expression is written without the outer parentheses: the index adds them.
`opclass` and `using` are written into the DDL as is, so each must be a name:
`gin_trgm_ops` or `public.gin_trgm_ops`, `gin` or a method an extension installs,
`bloom`, pgvector's `hnsw`. The extension is yours to create, in a migration of
its own. For the built-in methods `defineTable` checks what the postgres docs
state: only btree is unique and sorts (`order`, `nulls`), and hash and spgist
take one key. A method from an extension is left to postgres to judge. Options
equal to the postgres defaults, `btree`, `asc`, `nulls last` after asc and
`nulls first` after desc, are not written to the snapshot, so spelling one out
is not a change.

### Names: auto-generation and the postgres limit

| object | pattern | example |
|---|---|---|
| primary key | `{table}_pk` | `user_pk` |
| unique | `{table}_{columns}_uq` | `ticket_number_uq` |
| foreign key | `{table}_{columns}_fk` | `session_user_id_fk` |
| check | `{table}_{expression columns}_check` | `ticket_status_check` |
| index | `{table}_{columns}_idx`, expression keys by the columns they reference | `user_resource_transaction_user_id_resource_idx` |

Postgres identifiers are limited to **63 bytes**, and anything longer is silently
truncated. The snapshot would remember the long name, the database would hold
the short one, and the diff would forever try to create the "missing" index.
So auto-names are shortened deterministically with a hash suffix derived from
the full name, while an explicit name over the limit is a `defineTable` error.
Collisions are caught too: two objects on the same columns, an index named like
a unique constraint, a check or an index with neither columns nor a name, two
properties mapping to the same database name.

### Extending a table: `extends`

A package that keeps its own rows, sessions in an auth library say, can ship the
table as a base, and a project builds its table on it with `extends`:

```ts
// in the library
export const userBaseTable = defineTable({
  name: 'user',
  columns: t => ({
    id: t.uuid().notNull().default(sql`gen_random_uuid()`),
    email: t.varchar().notNull(),
  }),
  primaryKey: { columns: ['id'] },
  uniques: [{ columns: ['email'] }],
});

// in the project
export const userTable = defineTable({
  extends: userBaseTable,
  columns: (t, base) => ({
    ...base,
    email: base.email.notNull(false),
    nickname: t.varchar().notNull(),
  }),
  uniques: [{ columns: ['nickname'] }],
});
```

The `columns` callback gets the base's builders as its second argument and
returns the whole column set: a base column is kept by the spread, replaced by a
property of the same name, or left out. `notNull(false)` takes `NOT NULL` back on a
column taken this way. The name comes from the base unless `name` is given. The
base's primary key, uniques, indexes, foreign keys and checks are inherited and
resolved against the new columns, so their auto-names and the column names in
their expressions follow the new table; the ones declared next to `extends` are
added after them. A base constraint on a column left out is an error, and so is
a primary key declared on both sides. The base itself is left as it was.

The result is a plain table, so the snapshot and the migrations know nothing of
`extends`. The base is a table too: when the project uses it unchanged, a
schema file re-exports it, and `loadTables` reports a base and its extension
exported side by side as two tables with the same name.

### Limitations

Native enums, stored generated columns, schemas other than `public`, views,
`DEFERRABLE`, `json` (use `jsonb`). Of `CREATE INDEX`: `INCLUDE`, `NULLS NOT
DISTINCT`, `COLLATE` and operator class parameters on a key, `WITH (...)` storage
parameters, `TABLESPACE`. Pull requests are
welcome; [CONTRIBUTING.md](CONTRIBUTING.md) describes how such a feature is added.

## Types for Kysely

```ts
import type { InferKyselyDatabase, InferKyselyTable } from 'kysely-ddl';
import type { Insertable, Selectable } from 'kysely';

type UserTable = InferKyselyTable<typeof userTable>;
type DB = InferKyselyDatabase<typeof schema>; // anything that is not a table is filtered out

type UserRow = Selectable<UserTable>;
type NewUser = Insertable<UserTable>;
```

Keys are **the column names in the database**: they are known at the type level
because `defineTable` keeps them as literals. The second parameter of both types
is an options object, `InferOptions`: `{ camelCase: true }` for Kysely's
`CamelCasePlugin`, `{ bigint: true }` for a driver that returns int8 as `bigint`;
both are described below, and they combine. Write rules:

| column | `Insertable` |
|---|---|
| `notNull()` without a default | required field |
| has `default()` / `defaultNow()` | optional |
| nullable | optional, accepts `null` |
| `generatedAlwaysAsIdentity()` | no key at all |
| `jsonb()` | branded `Jsonb<T>`: values only through the `jsonb()` helper, `jsonbArray()` for `jsonb[]` |

### CamelCasePlugin

`CamelCasePlugin` rewrites camelCase in code to snake_case in SQL and back in
result row keys. To have the types reflect that, pass `{ camelCase: true }` to
either `infer` type:

```ts
import { CamelCasePlugin, Kysely } from 'kysely';

type DB = InferKyselyDatabase<typeof schema, { camelCase: true }>;
const db = new Kysely<DB>({ dialect, plugins: [new CamelCasePlugin()] });

await db.selectFrom('auditLog').select(['userId', 'happenedAt']).execute();
// select "user_id", "happened_at" from "audit_log"
//    ^? { userId: string; happenedAt: Date }[]
```

Keys are computed from the database names with the same algorithm as the plugin
with default options (`created_at` -> `createdAt`), and `toSnakeCase` in
`defineTable` follows the same rule: consecutive capitals are not split,
`appleID` gives `apple_id`, `parseJSONValue` gives `parse_jsonvalue`. So names
derived from properties round-trip without loss, while explicit names deserve a
check: the plugin does not restore an underscore before a digit (`field_2`) or a
leading underscore. Plugin options (`upperCase`, `underscoreBeforeDigits`,
`underscoreBetweenUppercaseLetters`) are not supported by the types. The
conversions themselves are exported too: the types `SnakeCase`, `CamelCase` and
the functions `toSnakeCase`, `toCamelCase`.

### bigint: when the driver returns `bigint`

`bigint()` columns are strings in the types because that is what `pg` and
`Bun.SQL` return for int8 by default. Both can return `bigint` instead, and then
the types follow with `{ bigint: true }`: `bigint()` columns read and write as
`bigint`, `bigint().array()` columns as `bigint[]`, nullable ones as
`bigint | null`. A column with `$type<T>()` stays `T`, and `numeric` stays a
string either way.

```ts
// Bun.SQL: its own option
const sql = new SQL(process.env.DATABASE_URL, { bigint: true });

// pg: a parser for int8 (oid 20); int8[] (oid 1016) is parsed separately and has no entry in pg.types.builtins
pg.types.setTypeParser(pg.types.builtins.INT8, BigInt);
const INT8_ARRAY = 1016 as Parameters<typeof pg.types.getTypeParser>[0];
const parseInt8Array = pg.types.getTypeParser(INT8_ARRAY) as (value: string) => (string | null)[];
pg.types.setTypeParser(INT8_ARRAY, value => parseInt8Array(value).map(item => (item === null ? null : BigInt(item))));

type DB = InferKyselyDatabase<typeof schema, { bigint: true }>;
// together with CamelCasePlugin: { camelCase: true, bigint: true }

const row = await db.selectFrom('ledger').select(['amount', 'history']).executeTakeFirstOrThrow();
//    ^? { amount: bigint; history: bigint[] }
```

Values past 2^53 stay exact on both drivers, in parameters as well as in
results, which is the point of `bigint` over `number`.

### jsonb: values through `jsonb()` and `jsonbArray()`

Drivers disagree on how a jsonb parameter should be passed, and there is no raw
representation both accept: `pg` expects a JSON string and turns a JS array into
a postgres array literal (`invalid input syntax for type json`), while `Bun.SQL`
expects a raw value and encodes a ready JSON string a second time. The helpers
build an expression with an explicit `$1::text::jsonb` cast that both understand,
and the `Jsonb<T>` brand in the write types keeps raw objects and strings from
slipping past them:

```ts
import { jsonb, jsonbArray } from 'kysely-ddl';

await db.insertInto('user').values({ settings: jsonb({ theme: 'dark', tags: ['a'] }) }).execute();
await db.updateTable('user').set({ settings: jsonb({ theme: 'light' }) }).where('id', '=', id).execute();
await db.selectFrom('user').selectAll().where('settings', '@>', jsonb({ theme: 'dark' })).execute();

await db.insertInto('audit').values({ changes: jsonbArray([{ field: 'a' }, { field: 'b' }]) }).execute(); // jsonb[]
```

`jsonb()` accepts an object, an array, a string, a number or a boolean. It does
not accept `null` or `undefined`: `jsonb(null)` would write JSON null rather than
SQL NULL, which passes a `NOT NULL` column, is invisible to `IS NULL` and
`COALESCE`, and is indistinguishable from SQL NULL when read. SQL NULL for a
nullable column is passed as a plain `null` without the helper. Inside objects
and arrays `null` stays regular JSON.

The type inside `Jsonb<T>` comes from the column's `$type<T>()`, so
`jsonb({ theme: 'blue' })` does not compile for `$type<{ theme: 'light' | 'dark' }>()`.
On read, jsonb arrives as a parsed value with both drivers.

## Generating migrations

```ts
const result = generateMigration(tables, previousSnapshot);
// result.sql        — the migration text; '' when there are no changes
// result.statements — the same SQL as individual statements
// result.snapshot   — the state after the migration; writeMigration stores it
// result.changes    — the parsed changes, handy for a "what changed" summary
```

### Pointing at the schema files: `loadTables`

Listing the tables by hand stops scaling once they live in a package of their
own. `loadTables` takes glob patterns instead:

```ts
import { generateMigration, loadTables, readLatestSnapshot, writeMigration } from 'kysely-ddl';

const dir = './migrations';
const tables = await loadTables('../database-schema-core/src/lib/tables/**/*.table.ts');
const result = generateMigration(tables, readLatestSnapshot(dir));
```

Patterns resolve against `process.cwd()`, or against `cwd` when it is given; a
list is accepted, and a pattern starting with `!` excludes:

```ts
await loadTables(['schema/**/*.ts', '!schema/**/*.test.ts'], { cwd: import.meta.dirname });
```

`*`, `**`, `?`, `{a,b}` and the leading `!` are supported; character classes
(`[a-z]`) are not and match themselves. Wildcards do not match entries starting
with a dot, and `**` does not descend into `node_modules` or dot-directories:
name such a directory explicitly to reach inside.

Every matched file is imported and every exported table collected, sorted by
table name, so the result does not depend on where a table lives. A table
re-exported through a barrel is counted once. Two different tables with the same
database name are an error, as they are for `generateMigration`.

The loading is strict on purpose: a table the pattern misses is not merely
absent, the diff sees it as dropped. So each of these is an error rather than a
warning:

- nothing matches the patterns, or nothing among the matched files exports a table;
- a matched file fails to import — the message names the file;
- a foreign key points at a table none of the matched files exports: the pattern
  is too narrow, and the migration would reference a table the snapshot does not have.

Importing `.ts` at runtime is the runtime's business: Bun imports it directly,
Node needs type stripping (on by default since 22.18, `--experimental-strip-types`
before that) or a loader such as `tsx`.

Row types still come from a static import: `InferKyselyDatabase<typeof schema>`
needs names TypeScript can see, and a glob is resolved when the script runs.

### Layout on disk

```
migrations/
  20260910120000_init.sql
  20260910123000_add_tickets.sql
  snapshot.json
```

`writeMigration(dir, name, result)` writes the `.sql` files and updates
`snapshot.json`, returning the names in application order.
`readLatestSnapshot(dir)` reads the snapshot for the next diff, and
`listMigrations(dir)` returns names in the order the runner applies them (by
character codes, like Kysely). There is no separate journal on disk: the table in
the database knows what has been applied.

An ordinary migration is plain SQL. The runner sends the whole file to postgres
as one query, and postgres runs a multi-statement query as one implicit
transaction, so even under `transaction: 'none'` a failing statement rolls the
file back. `MigrationError.line` says which line postgres pointed at.

### Indexes built `CONCURRENTLY`

`CREATE INDEX CONCURRENTLY` does not lock the table against writes, but postgres
refuses it inside a transaction and inside a multi-statement query alike. An
index declared with `concurrently: true` is therefore written as a migration of
its own, one second after the ordinary one:

```ts
indexes: [{ columns: ['userId'], concurrently: true }],
```

```
migrations/
  20260910120000_add_tickets.sql               <- the table and its fk, one transaction
  20260910120001_add_tickets_concurrently.sql  <- the index, outside any transaction
```

```sql
--> no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "ticket_user_id_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "ticket_user_id_idx" ON "ticket" ("user_id");
```

The `--> no-transaction` marker in the header tells the runner to skip the
transaction, and `--> statement-breakpoint` makes it send the statements one at a
time, which `CONCURRENTLY` also demands. Both are comments for `psql`. Dropping
such an index is `DROP INDEX CONCURRENTLY` in the same kind of file. A failed
`CREATE INDEX CONCURRENTLY` leaves an invalid index behind while the migration
stays unrecorded, hence the `DROP INDEX CONCURRENTLY IF EXISTS` in front: the
rerun is clean. Toggling `concurrently` on an existing index changes nothing.

The runner applies such a migration under the default `transaction: 'each'` and
under `'none'`, and rejects it under `'all'` before touching the database; through the provider,
Kysely's `Migrator` needs `transactionMode: 'per-migration'` (Kysely 0.30+).
Both markers may also be written by hand. A `--> no-transaction` below the
header is an error: postgres would take it for a comment. `readMigration(dir, name)`
returns the execution chunks together with the `transaction` flag.

Names are monotonic: if the previous migration was created in the same second,
the timestamp is bumped forward, otherwise the suffix would decide the order.

There is a single snapshot describing the state after the latest migration. The
price is merge conflicts: two branches that each add a migration diverge in
`snapshot.json`, and it has to be regenerated after the merge.

### Statement order

Fixed, so it does not depend on the order tables are declared in:

```
DROP INDEX -> DROP CONSTRAINT -> CREATE TABLE -> ADD COLUMN -> ALTER COLUMN
  -> ADD / REPLACE CONSTRAINT -> CREATE INDEX -> ADD FOREIGN KEY
  -> DROP COLUMN -> DROP TABLE
```

Within a step, tables go by name, compared by code unit rather than by locale;
`snapshot.json` lists them in the same order. A hand-written list, a module's
exports and `loadTables` therefore produce the same migration and the same
snapshot on every machine.

`PRIMARY KEY`, `UNIQUE` and `CHECK` of a new table go inside `CREATE TABLE`.
Replacing a constraint is a single `ALTER TABLE ... DROP CONSTRAINT ..., ADD CONSTRAINT ...`.
`DROP COLUMN` and `DROP TABLE` are printed as is, so review a migration before
committing it.

### Why diff against a snapshot, not the database

Postgres normalizes expressions on save: `x in (...)` becomes
`x = ANY (ARRAY[...])`, `trim(x)` becomes `TRIM(BOTH FROM x)`. A tool that reads
the schema back from the database gets a perpetual diff on the same checks. The
snapshot compares two representations produced by the same code. The price is
that database drift (someone edited the schema by hand) is invisible to it.

## Running migrations

The runner takes a ready `Kysely` with any PostgreSQL dialect and works through a
single connection (`db.connection()`): the lock and the transaction live on it.

```ts
import { createMigrator, migrateToLatest } from 'kysely-ddl/migrator';

const migrator = createMigrator({
  db,                          // a Kysely instance, not a Transaction
  migrationsDir: './migrations',
  journalTable: 'kysely_migration', // the default, same as Kysely
  transaction: 'each',         // the default; 'all' | 'each' | 'none'
  allowUnordered: false,
});

await migrator.status();   // { applied: string[], pending: string[] }
await migrator.toLatest(); // { applied: string[] }, what this run applied

await migrateToLatest({ db, migrationsDir: './migrations' }); // the same in one line
```

| option | effect |
|---|---|
| `transaction: 'each'` | the default: one transaction per migration, the ones before the failure stay applied. A `--> no-transaction` migration runs without one, its journal row in autocommit right after it |
| `transaction: 'all'` | the whole run in one transaction, like Kysely: a failing migration rolls back the earlier ones from the same run. A `--> no-transaction` migration is an error before anything is applied: one shared transaction cannot leave it out |
| `transaction: 'none'` | no `BEGIN` at all. A plain file still runs as one implicit transaction; only a file split by `--> statement-breakpoint` fails statement by statement. `--> no-transaction` changes nothing here |
| `allowUnordered` | apply migrations that sort before already applied ones (branch merges). An error by default |

A failing query throws `MigrationError` with `migration`, `statement` (the text
sent: a whole file, or one chunk between breakpoints), `line` (where postgres
pointed inside it), `applied` (what this run applied before the failure) and the
driver's `cause`.
A migration present in the journal but missing on disk is an error: restore the
file from history or delete the row by hand.

Concurrent runs are safe: the runner takes a session-level advisory lock with the
same key as Kysely's `Migrator` and re-reads the journal after waiting.

### Compatibility with Kysely's `Migrator`

The journal is the same `kysely_migration` table with the same columns, and the
lock is the same `pg_advisory_lock`. So `.sql` migrations can also be run by the
built-in `Migrator`, and the two runners can alternate on one database:

```ts
import { sqlFileMigrationProvider } from 'kysely-ddl/migrator';
import { Migrator } from 'kysely/migration';

const migrator = new Migrator({ db, provider: sqlFileMigrationProvider('./migrations') });
const { error, results } = await migrator.migrateToLatest();
```

`--> no-transaction` reaches the `Migrator` as `config: { transaction: false }`
on the migration, the field Kysely 0.30+ honors under
`new Migrator({ ..., transactionMode: 'per-migration' })`: every migration in
its own transaction, the marked one without. Under the default `'per-run'`
Kysely itself reports the marked migration as an error and applies nothing.
Older Kysely ignores `config`; there the marked migration checks that it is not
inside a transaction and fails with an error naming the fix, and the only way to
run it is `disableTransactions: true` for the whole run.

There are no rollbacks: the generator only writes forward. Without `down`,
Kysely skips a migration on `migrateDown` (`NotExecuted`) and leaves it in the
journal, so by default the provider supplies a `down` that fails with a clear
error: a rollback must not look successful.
`sqlFileMigrationProvider(dir, { onDown: 'skip' })` restores Kysely's behaviour.

### Under Bun

`pg` works under Bun as is. The built-in `Bun.SQL` is connected through any
PostgreSQL dialect for Kysely; the package does not ship one. A test
implementation lives in `test/helpers/bun-dialect.ts`, and the whole suite runs
through it alongside `pg`.

### Driver differences

What the checks showed on `pg` 8.23 and `Bun.SQL` 1.4 (parameters via Kysely):

| value -> column | `pg` | `Bun.SQL` | what to do |
|---|---|---|---|
| object -> `jsonb` | ok | ok | `jsonb(obj)`, works everywhere |
| JS array -> `jsonb` | error: postgres array literal | ok | `jsonb([...])` |
| JSON string -> `jsonb` | ok | encoded twice, into a jsonb string | `jsonb(value)` |
| number, boolean -> `jsonb` | ok | parameter type error | `jsonb(42)` |
| array of objects -> `jsonb[]` | ok | error: arrays are not encoded | `jsonbArray([...])` |
| array of strings -> `varchar[]` | ok, including commas, quotes, `null` | error: elements joined with commas | a Bun dialect must encode arrays into literals itself, as the test one does |
| `numeric` = 0 on read | `'0.00'` | `'0'` | compare as numbers |
| `date` on read | `Date`, local midnight | `Date`, midnight UTC | see `date()` above |
| `int8` on read | `'42'`; `42n` with a parser for oid 20, and 1016 for `int8[]` | `'42'`; `42n` with `{ bigint: true }` | the `bigint: true` infer option once the driver returns `bigint` |

Reading jsonb, JSON arrays, `jsonb[]` and `varchar[]` yields parsed JS values
with both drivers.

## Contributing

Bug reports and pull requests are welcome on
[GitHub](https://github.com/hehmonke/kysely-ddl/issues). [CONTRIBUTING.md](CONTRIBUTING.md)
covers setting up the repository, running the tests and cutting a release.
Changes between versions are listed in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
