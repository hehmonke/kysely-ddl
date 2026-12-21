/**
 * `defineTable`, a hybrid: columns as chains, everything else as a declarative block.
 *
 * The key difference from drizzle rc5: **the column name stays a literal in the type**.
 * When a name is not set explicitly, it is derived from the property name with the
 * same snake_case that is applied at runtime, at the type level too (see `SnakeCase`).
 * This is exactly what rc5 lacks, where `Column['_']['name']` collapses to `string`.
 *
 * Index and constraint names are optional as well, see `AUTO_NAMES`.
 */
import { type SnakeCase, toSnakeCase } from './casing.ts';
import { columnBuilders, type ColumnBuilders } from './column-types/index.ts';
import type { AnyColumn, ColumnCfg, ColumnSpec } from './columns.ts';
import { assertIdentifier, autoName } from './identifier.ts';
import { collectColumns, columnRef, inArray, isSql, renderSql, type Sql } from './sql.ts';

/**
 * Auto-name suffixes. The convention:
 *
 *   user_pk
 *   ticket_number_uq
 *   session_user_id_fk
 *   ticket_status_check
 *   user_resource_transaction_user_id_resource_idx
 *
 * The primary key is the only one named without columns: there is one per table.
 */
export const AUTO_NAMES = {
  primaryKey: 'pk',
  unique: 'uq',
  foreignKey: 'fk',
  check: 'check',
  index: 'idx',
} as const;

// ── table types ──────────────────────────────────────────────────────────────

/** Column config after its name has been resolved; `typed` is builder state and stays behind. */
export interface ResolvedColumnCfg extends Omit<ColumnCfg, 'name' | 'typed'> {
  readonly name: string;
}

type ResolveName<K extends string, C extends AnyColumn> = C['_']['name'] extends string
  ? C['_']['name']
  : SnakeCase<K>;

export type ResolveColumns<TCols extends Record<string, AnyColumn>> = {
  readonly [K in keyof TCols & string]: {
    readonly name: ResolveName<K, TCols[K]>;
    readonly kind: TCols[K]['_']['kind'];
    readonly data: TCols[K]['_']['data'];
    readonly notNull: TCols[K]['_']['notNull'];
    readonly hasDefault: TCols[K]['_']['hasDefault'];
    readonly array: TCols[K]['_']['array'];
    readonly identity: TCols[K]['_']['identity'];
    readonly enumValues: TCols[K]['_']['enumValues'];
    readonly json: TCols[K]['_']['json'];
    readonly bigint: TCols[K]['_']['bigint'];
  };
};

export type ReferentialAction = 'cascade' | 'restrict' | 'no action' | 'set null' | 'set default';

/**
 * Index access methods: the ones built into postgres, `btree` being what it builds
 * when none is given, or any other name, for a method an extension installs
 * (`bloom`, pgvector's `hnsw` and `ivfflat`).
 */
export type IndexMethod = 'btree' | 'hash' | 'gist' | 'spgist' | 'gin' | 'brin' | (string & {});

/** Options of one index key. `order` and `nulls` are btree only: the other methods do not sort. */
export interface IndexKeyOptions {
  /** An operator class, written as is: `gin_trgm_ops`, `public.gin_trgm_ops`. */
  readonly opclass?: string;
  readonly order?: 'asc' | 'desc';
  readonly nulls?: 'first' | 'last';
}

/** An index key resolved: exactly one of `column`, the database name, and `expression` is set. */
export interface IndexKey {
  readonly column: string | undefined;
  readonly expression: Sql | undefined;
  readonly opclass: string | undefined;
  readonly order: 'asc' | 'desc' | undefined;
  readonly nulls: 'first' | 'last' | undefined;
}

/** A column with its name already resolved; this is what goes into the snapshot. */
export interface ResolvedColumn extends Omit<ColumnSpec, 'name'> {
  readonly name: string;
  /** The property name in the schema; needed for clear error messages. */
  readonly key: string;
}

export interface TableSpec {
  readonly name: string;
  readonly columns: readonly ResolvedColumn[];
  readonly primaryKey: { readonly name: string; readonly columns: readonly string[] } | undefined;
  readonly uniques: readonly { readonly name: string; readonly columns: readonly string[] }[];
  readonly indexes: readonly {
    readonly name: string;
    readonly unique: boolean;
    readonly using: IndexMethod | undefined;
    readonly columns: readonly IndexKey[];
    readonly where: Sql | undefined;
    /** Built and dropped with `CONCURRENTLY`, in a migration of its own. */
    readonly concurrently: boolean;
  }[];
  readonly foreignKeys: readonly {
    readonly name: string;
    readonly columns: readonly string[];
    readonly refTable: string;
    readonly refColumns: readonly string[];
    readonly onDelete: ReferentialAction | undefined;
    readonly onUpdate: ReferentialAction | undefined;
  }[];
  readonly checks: readonly { readonly name: string; readonly expression: Sql }[];
}

export interface Table<
  TName extends string = string,
  TColumns extends Record<string, ResolvedColumnCfg> = Record<string, ResolvedColumnCfg>,
  TBuilders extends Record<string, AnyColumn> = Record<string, AnyColumn>,
> {
  readonly _: {
    readonly name: TName;
    /** Type only: resolved columns, what the Kysely types are built from. */
    readonly columns: TColumns;
    /** The column builders as declared, for a table that `extends` this one. */
    readonly builders: TBuilders;
  };
  readonly spec: TableSpec;
}

export type AnyTable = Table<string, Record<string, ResolvedColumnCfg>, Record<string, AnyColumn>>;

/**
 * The mark `isTable` looks for. `Symbol.for`, not a fresh symbol: a schema
 * package of its own brings its own copy of kysely-ddl, and a table defined
 * there must still be recognized here.
 */
const TABLE_BRAND = Symbol.for('kysely-ddl.table');

/**
 * The constraints as declared, callbacks unresolved: a table that `extends` this
 * one resolves them again against its own columns and name. Kept off the public
 * type, like the brand.
 */
const TABLE_CONSTRAINTS = Symbol.for('kysely-ddl.table.constraints');

/**
 * Is this a table? By the brand, not by the shape: `loadTables` walks whole
 * modules and must not mistake a config object for a table.
 */
export function isTable(value: unknown): value is AnyTable {
  return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[TABLE_BRAND] === true;
}

/** Column references for the callbacks in checks, partial indexes and index expressions. */
type Refs<TCols> = { readonly [K in keyof TCols]: Sql };

/**
 * An index key: a column, a column with options, or an expression. An expression
 * is wrapped in parentheses when rendered, so `` sql`lower(${c.email})` `` and
 * `` sql`${c.metadata} ->> 'type'` `` are both written without them.
 */
export type IndexColumn<TCols> =
  | (keyof TCols & string)
  | (IndexKeyOptions & { readonly column: keyof TCols & string; readonly expression?: never })
  | (IndexKeyOptions & { readonly expression: (c: Refs<TCols>) => Sql; readonly column?: never });

// ── options ──────────────────────────────────────────────────────────────────

export interface Reference {
  readonly table: AnyTable;
  readonly columns: readonly string[];
}

export interface ForeignKeyDef<TCols> {
  /** When not set, built as `{table}_{columns}_fk`. */
  readonly name?: string;
  readonly columns: readonly (keyof TCols & string)[];
  readonly references: Reference;
  readonly onDelete?: ReferentialAction;
  readonly onUpdate?: ReferentialAction;
}

/**
 * A reference to another table's columns.
 *
 * The target table comes first, so TypeScript infers it and checks the column
 * names. A field inside `foreignKeys` cannot do that: the array element type is
 * fixed, and there is nothing to infer from a neighbouring field.
 *
 * Checking element by element is still possible, via `const` inference of the
 * whole array intersected with a mapped type, but measurements put it at six
 * times the cost (175k instantiations vs 30k for 64 tables) for the same errors.
 */
export function ref<T extends AnyTable>(
  table: T,
  columns: readonly (keyof T['_']['columns'] & string)[],
): Reference {
  return { table, columns };
}

/**
 * `TBase` is the table given in `extends`, `never` when there is none.
 *
 * One interface for both forms, not two overloads: a call no overload matches is
 * reported against one of them as a whole, and the error loses the property it is
 * about.
 */
export interface TableOptions<
  TName extends string,
  TCols extends Record<string, AnyColumn>,
  TBase extends AnyTable = never,
> extends TableConstraints<TCols> {
  /**
   * The table name in the database. Inferred as a literal; the Kysely interface
   * keys come from it. Required, unless the table `extends` another one: then the
   * base's name is taken when this is not set.
   */
  readonly name?: TName;
  /**
   * A table to build this one on, a base a library ships, say:
   *
   * ```ts
   * const userTable = defineTable({
   *   extends: userBaseTable,
   *   columns: (t, base) => ({ ...base, email: base.email.notNull(false), nickname: t.varchar() }),
   *   uniques: [{ columns: ['nickname'] }],
   * });
   * ```
   *
   * The `columns` callback gets the base's builders and returns the whole column
   * set, so a base column is kept, replaced or left out in plain code. The base's
   * constraints are inherited and resolved against the new columns and name,
   * auto-names included; the ones declared here are added after them. A base
   * constraint on a column left out is an error, and so is a second primary key.
   */
  readonly extends?: TBase;
  /**
   * Columns are declared with a callback that receives the builder set:
   *
   * ```ts
   * columns: t => ({ id: t.uuid().notNull(), status: t.enum(['new']) })
   * ```
   *
   * Builders are not exported one by one: there is exactly one form, and the
   * import list in the schema file does not need editing for every new column.
   *
   * Type inference is unaffected: TypeScript infers `TCols` from the callback's
   * return type BEFORE it starts checking the rest of the literal, so `indexes`,
   * `uniques`, `foreignKeys` and `checks` are typed as usual.
   */
  readonly columns: (t: ColumnBuilders, base: TBase['_']['builders']) => TCols;
}

/** `name` is required unless the table extends another one. */
type NameRequired<TBase extends AnyTable> = [TBase] extends [never] ? { readonly name: string } : unknown;

/** Everything but the name and the columns. */
export interface TableConstraints<TCols extends Record<string, AnyColumn>> {
  readonly primaryKey?: {
    /** When not set, built as `{table}_pk`. */
    readonly name?: string;
    readonly columns: readonly (keyof TCols & string)[];
  };
  readonly uniques?: readonly {
    /** When not set, built as `{table}_{columns}_uq`. */
    readonly name?: string;
    readonly columns: readonly (keyof TCols & string)[];
  }[];
  readonly indexes?: readonly {
    /**
     * When not set, built as `{table}_{columns}_idx`, where the columns of an
     * expression key are the ones it references.
     */
    readonly name?: string;
    readonly unique?: boolean;
    /**
     * The access method; btree when not set. Among the built-in ones `unique`,
     * `order` and `nulls` need btree, and hash and spgist take one key.
     */
    readonly using?: IndexMethod;
    readonly columns: readonly IndexColumn<TCols>[];
    readonly where?: (c: Refs<TCols>) => Sql;
    /**
     * Build and drop the index with `CONCURRENTLY`, without locking the table
     * against writes. Postgres refuses that inside a transaction, so the
     * generator puts such statements into a separate migration marked
     * `--> no-transaction`, which the runner applies under `transaction: 'each'`.
     * Toggling the flag on an existing index changes nothing in the database.
     */
    readonly concurrently?: boolean;
  }[];
  readonly foreignKeys?: readonly ForeignKeyDef<TCols>[];
  readonly checks?: readonly {
    /** When not set, built as `{table}_{expression columns}_check`. */
    readonly name?: string;
    readonly expression: (c: Refs<TCols>) => Sql;
  }[];
}

/** An operator class, optionally schema-qualified. It is written into the DDL unquoted. */
const OPCLASS = /^[a-z_][a-z0-9_$]*(\.[a-z_][a-z0-9_$]*)?$/i;

/** An access method name. `using` is written into the DDL unquoted too. */
const METHOD = /^[a-z_][a-z0-9_$]*$/i;

/**
 * What the built-in methods other than btree cannot do, from the postgres docs:
 * only btree is unique and sorts, and only btree, gist, gin and brin take more
 * than one key. A method an extension installs is left to postgres to judge.
 */
const BUILTIN_NOT_BTREE: ReadonlySet<string> = new Set(['hash', 'gist', 'spgist', 'gin', 'brin']);
const SINGLE_KEY_METHODS: ReadonlySet<string> = new Set(['hash', 'spgist']);

/**
 * A fragment that cannot be rendered is a mistake in the schema. It is caught
 * here, where the schema is defined and the table and column are known, not
 * later in the generator.
 */
function assertRenders(expression: Sql, what: string): void {
  try {
    renderSql(expression);
  } catch (error) {
    throw new Error(`${what}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

// ── defineTable ──────────────────────────────────────────────────────────────

/** Constraints with the column keys erased: what is stored on a table and resolved by `buildTable`. */
type AnyConstraints = TableConstraints<Record<string, AnyColumn>>;

// The parameters with defaults are inferred all the same; the defaults are for
// what a call does not give: no `extends`, or no `name` next to it.
export function defineTable<
  TBase extends AnyTable = never,
  TName extends string = TBase['_']['name'],
  TCols extends Record<string, AnyColumn> = Record<string, AnyColumn>,
>(options: TableOptions<TName, TCols, TBase> & NameRequired<TBase>): Table<TName, ResolveColumns<TCols>, TCols>;
export function defineTable(options: TableOptions<string, Record<string, AnyColumn>, AnyTable>): AnyTable {
  const base = options.extends;

  if (base === undefined) {
    if (options.name === undefined) {
      throw new Error('defineTable: a table needs a name, or a table to extend');
    }

    return buildTable(options.name, options.columns(columnBuilders, {}), options);
  }

  const name = options.name ?? base.spec.name;
  const inherited = (base as unknown as Record<symbol, AnyConstraints | undefined>)[TABLE_CONSTRAINTS];

  if (inherited === undefined) {
    throw new Error(
      `${name}: table ${base.spec.name} cannot be extended, it was defined by a kysely-ddl ` +
        'older than 0.11: update the package that defines it.',
    );
  }

  const own: AnyConstraints = options;

  if (inherited.primaryKey !== undefined && own.primaryKey !== undefined) {
    throw new Error(`${name}: the primary key comes from the base table, it cannot be declared again`);
  }

  return buildTable(name, options.columns(columnBuilders, base._.builders), {
    primaryKey: own.primaryKey ?? inherited.primaryKey,
    uniques: [...(inherited.uniques ?? []), ...(own.uniques ?? [])],
    indexes: [...(inherited.indexes ?? []), ...(own.indexes ?? [])],
    foreignKeys: [...(inherited.foreignKeys ?? []), ...(own.foreignKeys ?? [])],
    checks: [...(inherited.checks ?? []), ...(own.checks ?? [])],
  });
}

function buildTable(name: string, builders: Record<string, AnyColumn>, options: AnyConstraints): AnyTable {
  type TCols = Record<string, AnyColumn>;
  assertIdentifier(name, 'table');

  const columns: ResolvedColumn[] = [];
  const dbName: Record<string, string> = {};
  const refs: Record<string, Sql> = {};

  for (const [key, builder] of Object.entries(builders)) {
    const resolved = builder.spec.name ?? toSnakeCase(key);
    assertIdentifier(resolved, `${name}.${key}`);

    if (builder.spec.enumValues !== undefined && builder.spec.array) {
      throw new Error(
        `${name}.${key}: enum().array() is not supported yet: a check for an array ` +
          'is written with `<@ ARRAY[...]`, add it by hand.',
      );
    }

    if (isSql(builder.spec.default)) {
      assertRenders(builder.spec.default, `${name}.${key}: default`);
    }

    columns.push({ ...builder.spec, name: resolved, key });
    dbName[key] = resolved;
    refs[key] = columnRef(resolved);
  }

  const seenColumns = new Set<string>();

  for (const column of columns) {
    if (seenColumns.has(column.name)) {
      throw new Error(`${name}: column name "${column.name}" is used twice`);
    }
    seenColumns.add(column.name);
  }

  const toDb = (keys: readonly string[]): string[] =>
    keys.map(key => {
      const resolved = dbName[key];

      if (resolved === undefined) {
        throw new Error(`${name}: no column ${key}`);
      }

      return resolved;
    });

  /** An explicit name is checked against the limit; a missing one is built and shortened. */
  const resolveName = (
    explicit: string | undefined,
    parts: readonly string[],
    suffix: string,
    what: string,
  ): string => {
    if (explicit !== undefined) {
      assertIdentifier(explicit, `${name}: ${what}`);

      return explicit;
    }

    return autoName([name, ...parts], suffix);
  };

  const typedRefs = refs as Refs<TCols>;

  // ── indexes ────────────────────────────────────────────────────────────────
  const resolveKey = (key: IndexColumn<TCols>): IndexKey => {
    if (typeof key === 'string') {
      return { column: toDb([key])[0], expression: undefined, opclass: undefined, order: undefined, nulls: undefined };
    }

    if ((key.column === undefined) === (key.expression === undefined)) {
      throw new Error(`${name}: an index key has either \`column\` or \`expression\`, exactly one of them`);
    }

    if (key.opclass !== undefined && !OPCLASS.test(key.opclass)) {
      throw new Error(`${name}: "${key.opclass}" is not an operator class name`);
    }

    return {
      column: key.column === undefined ? undefined : toDb([key.column])[0],
      expression: key.expression?.(typedRefs),
      opclass: key.opclass,
      order: key.order,
      nulls: key.nulls,
    };
  };

  const indexes = (options.indexes ?? []).map(index => {
    if (index.columns.length === 0) {
      throw new Error(`${name}: ${index.name === undefined ? 'an index' : `index ${index.name}`} has no columns`);
    }

    if (index.using !== undefined && !METHOD.test(index.using)) {
      throw new Error(`${name}: "${index.using}" is not an index method name`);
    }

    const keys = index.columns.map(resolveKey);
    // plain columns name the index as they always have; an expression adds the
    // columns it references that are not named yet
    const referenced: string[] = [];

    for (const key of keys) {
      if (key.expression === undefined) {
        referenced.push(key.column ?? '');
      } else {
        referenced.push(...collectColumns(key.expression).filter(column => !referenced.includes(column)));
      }
    }

    if (index.name === undefined && referenced.length === 0) {
      throw new Error(
        `${name}: an index without a name must reference at least one column, ` +
          'otherwise there is nothing to build the name from. Set the name explicitly.',
      );
    }

    const indexName = resolveName(index.name, referenced, AUTO_NAMES.index, 'index');
    const where = index.where !== undefined ? index.where(typedRefs) : undefined;

    if (where !== undefined) {
      assertRenders(where, `${name}: index ${indexName}`);
    }

    for (const key of keys) {
      if (key.expression !== undefined) {
        assertRenders(key.expression, `${name}: index ${indexName}`);
      }
    }

    const using = index.using;

    if (using !== undefined && BUILTIN_NOT_BTREE.has(using)) {
      if (index.unique === true) {
        throw new Error(`${name}: index ${indexName}: only btree indexes can be unique, not ${using}`);
      }

      if (keys.some(key => key.order !== undefined || key.nulls !== undefined)) {
        throw new Error(`${name}: index ${indexName}: \`order\` and \`nulls\` need btree, ${using} does not sort`);
      }

      if (SINGLE_KEY_METHODS.has(using) && keys.length > 1) {
        throw new Error(`${name}: index ${indexName}: ${using} indexes take one key, not ${keys.length}`);
      }
    }

    return {
      name: indexName,
      unique: index.unique ?? false,
      using,
      columns: keys,
      where,
      concurrently: index.concurrently ?? false,
    };
  });

  // ── primary key ────────────────────────────────────────────────────────────
  const primaryKey = options.primaryKey !== undefined
    ? {
        // the only one named without columns: there is one per table
        name: resolveName(options.primaryKey.name, [], AUTO_NAMES.primaryKey, 'primary key'),
        columns: toDb(options.primaryKey.columns),
      }
    : undefined;

  // ── unique constraints ─────────────────────────────────────────────────────
  const uniques = (options.uniques ?? []).map(unique => {
    const uniqueColumns = toDb(unique.columns);

    return {
      name: resolveName(unique.name, uniqueColumns, AUTO_NAMES.unique, 'unique'),
      columns: uniqueColumns,
    };
  });

  // ── foreign keys ───────────────────────────────────────────────────────────
  const foreignKeys = (options.foreignKeys ?? []).map(foreignKey => {
    const fkColumns = toDb(foreignKey.columns);

    return {
      name: resolveName(foreignKey.name, fkColumns, AUTO_NAMES.foreignKey, 'foreign key'),
      columns: fkColumns,
      refTable: foreignKey.references.table.spec.name,
      refColumns: foreignKey.references.columns.map(key => {
        const target = foreignKey.references.table.spec.columns.find(c => c.key === key);

        if (target === undefined) {
          throw new Error(
            `${name}: table ${foreignKey.references.table.spec.name} has no column ${key}`,
          );
        }

        return target.name;
      }),
      onDelete: foreignKey.onDelete,
      onUpdate: foreignKey.onUpdate,
    };
  });

  // ── checks: automatic ones from enum() first, then the declared ones ───────
  const checks: { name: string; expression: Sql }[] = [];

  for (const column of columns) {
    if (column.enumValues === undefined) {
      continue;
    }
    checks.push({
      name: autoName([name, column.name], AUTO_NAMES.check),
      expression: inArray(columnRef(column.name), column.enumValues),
    });
  }

  for (const check of options.checks ?? []) {
    const expression = check.expression(typedRefs);
    const referenced = collectColumns(expression);

    if (check.name === undefined && referenced.length === 0) {
      throw new Error(
        `${name}: a check without a name must reference at least one column, ` +
          'otherwise there is nothing to build the name from. Set the name explicitly.',
      );
    }

    const checkName = resolveName(check.name, referenced, AUTO_NAMES.check, 'check');
    assertRenders(expression, `${name}: check ${checkName}`);
    checks.push({ name: checkName, expression });
  }

  // ── name uniqueness ────────────────────────────────────────────────────────
  // Constraint names are unique within a table, index names within the schema.
  // The overlap is checked only where it really conflicts: PRIMARY KEY and
  // UNIQUE create an index under their own name.
  const constraintNames = new Map<string, string>();

  const claim = (kind: string, constraintName: string) => {
    const owner = constraintNames.get(constraintName);

    if (owner !== undefined) {
      const who = owner === kind ? `twice as ${kind}` : `as ${owner} and as ${kind}`;
      throw new Error(
        `${name}: name "${constraintName}" is taken twice, ${who}. ` +
          'Auto-names are built from the table and columns, so two objects on the same ' +
          'columns collide: set an explicit name for at least one of them.',
      );
    }
    constraintNames.set(constraintName, kind);
  };

  if (primaryKey !== undefined) {
    claim('primary key', primaryKey.name);
  }

  for (const unique of uniques) {
    claim('unique', unique.name);
  }

  for (const foreignKey of foreignKeys) {
    claim('foreign key', foreignKey.name);
  }

  for (const check of checks) {
    claim('check', check.name);
  }

  const indexNames = new Set<string>();

  for (const index of indexes) {
    if (indexNames.has(index.name)) {
      throw new Error(
        `${name}: index name "${index.name}" is used twice. ` +
          'Two indexes on the same columns get the same auto-name: set an explicit name.',
      );
    }
    // PRIMARY KEY and UNIQUE create an index under their own name, so this would conflict
    const owner = constraintNames.get(index.name);

    if (owner === 'primary key' || owner === 'unique') {
      throw new Error(
        `${name}: index "${index.name}" has the same name as the ${owner}, ` +
          'which already creates an index with that name.',
      );
    }
    indexNames.add(index.name);
  }

  const spec: TableSpec = { name, columns, primaryKey, uniques, indexes, foreignKeys, checks };

  // the brand and the constraints are not part of `Table`: the first is how
  // `isTable` recognizes the object, the second is for `extends`, neither is
  // something to write by hand, so they stay out of the public type
  const constraints: AnyConstraints = {
    primaryKey: options.primaryKey,
    uniques: options.uniques,
    indexes: options.indexes,
    foreignKeys: options.foreignKeys,
    checks: options.checks,
  };

  return {
    _: { name, columns: {}, builders },
    spec,
    [TABLE_BRAND]: true,
    [TABLE_CONSTRAINTS]: constraints,
  } as AnyTable;
}
