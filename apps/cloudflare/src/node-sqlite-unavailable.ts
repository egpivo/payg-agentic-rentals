// Bundle-time replacement for `node:sqlite` in every Workers build (Task 015 CF-2). `rental-server`'s
// `db.ts` imports the Node storage port for `openDb()`; Workers code never calls it (ProviderDO uses
// DoSqlPort), but the static import would make workerd fail to load the module. This stub keeps the
// import resolvable and fails loudly if anything ever tries to open a file database on Workers.

export class DatabaseSync {
  constructor() {
    throw new Error("NODE_SQLITE_UNAVAILABLE: node:sqlite is not available in a Workers build; use DoSqlPort");
  }
}
