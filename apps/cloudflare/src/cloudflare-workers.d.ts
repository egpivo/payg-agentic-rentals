// Minimal type declarations for the parts of the Workers runtime that the CF-2/CF-3/CF-4 scripts use
// (Task 015). A hand-written subset instead of `@cloudflare/workers-types`, so CF-2 adds no type
// package; every name below exists in workerd (`cloudflare:workers` module, DO storage API).
// The bundler keeps `cloudflare:workers` external; workerd provides it at runtime.

declare module "cloudflare:workers" {
  export interface SqlCursor<T = Record<string, unknown>> {
    toArray(): T[];
    one(): T;
    readonly rowsWritten: number;
    readonly rowsRead: number;
  }

  export interface SqlStorage {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T>;
  }

  export interface DurableObjectStorage {
    readonly sql: SqlStorage;
    transactionSync<T>(fn: () => T): T;
    deleteAll(): Promise<void>;
    /** The DO's single alarm slot (CF-3, design §1.6). */
    getAlarm(): Promise<number | null>;
    setAlarm(scheduledTime: number | Date): Promise<void>;
    deleteAlarm(): Promise<void>;
  }

  export interface DurableObjectId {
    toString(): string;
    readonly name?: string;
  }

  export interface DurableObjectState {
    readonly id: DurableObjectId;
    readonly storage: DurableObjectStorage;
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
    /** Reset this DO instance (in-memory state is dropped; storage is kept). Used by test drills. */
    abort(reason?: string): void;
  }

  export interface ExecutionContext {
    waitUntil(p: Promise<unknown>): void;
  }

  /** A service binding or DO stub: HTTP fetch plus (for RPC targets) the target's public methods. */
  export interface Fetcher {
    fetch(input: string | Request | URL, init?: RequestInit): Promise<Response>;
  }

  export type Stub<T> = Fetcher & {
    [K in keyof T]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : never;
  };

  export interface DurableObjectNamespace<T = unknown> {
    idFromName(name: string): DurableObjectId;
    /** CF-4: a random, unguessable id (MCP session ids). */
    newUniqueId(): DurableObjectId;
    /** CF-4: parse an id from newUniqueId().toString(); throws on a malformed id. */
    idFromString(id: string): DurableObjectId;
    get(id: DurableObjectId): Stub<T>;
  }

  export abstract class DurableObject<Env = unknown> {
    protected readonly ctx: DurableObjectState;
    protected readonly env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }

  export abstract class WorkerEntrypoint<Env = unknown> {
    protected readonly ctx: ExecutionContext;
    protected readonly env: Env;
    constructor(ctx: ExecutionContext, env: Env);
  }
}
