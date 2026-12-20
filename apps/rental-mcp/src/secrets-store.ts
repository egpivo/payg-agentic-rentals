// Local secrets store: ~/.payg-rental/secrets.json (Tasks 005.2, 005.2.1).
// - bound to ONE normalized provider URL; a store for another provider, or an unbound store from
//   an earlier format, is refused before any request (no silent migration)
// - directory 0700 and file 0600, both owned by the current user; anything looser is refused
// - atomic writes: temp file (0600) → fsync → rename → fsync(dir); durability errors are errors
// - cross-process lock file created with O_EXCL. A lock is only ever removed by its owner.
//   A lock whose owner is gone is NOT taken over automatically: the store fails closed
//   (SECRETS_LOCK_STALE) and the lock file must be removed manually (see README).
// The file is permission-restricted, not encrypted.
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { ProtectedJsonFile, StoreError } from "./protected-file.ts";

export { DIR_FSYNC_UNSUPPORTED, fsyncDirectory, StoreError, type StoreErrorCode } from "./protected-file.ts";

export const ReservationRequest = z.strictObject({
  resourceId: z.string().min(1).max(128),
  durationSec: z.number().int().positive(),
  payer: z.string().min(1).max(64),
});
export type ReservationRequest = z.infer<typeof ReservationRequest>;

export const ReservationSummary = z.strictObject({
  rentalId: z.string(),
  state: z.string(),
  amount: z.string(),
  payTo: z.string(),
  asset: z.strictObject({ network: z.string(), asaId: z.string(), decimals: z.number().int() }),
  holdUntil: z.number().int(),
});
export type ReservationSummary = z.infer<typeof ReservationSummary>;

/**
 * Task 005.6: local activation state of a reserved rental. The access token is a SECRET: it is
 * kept only here (0600 store), registered with the redactor on load, and never returned by a tool.
 * - paymentId: deterministic per rental (one activation payment per rental, ever)
 * - accepted:  the provider's x402 requirement the payment was quoted against (needed to resend
 *              the same signed bytes after a restart)
 * - state:     quoted → active (token stored) → released (token dropped)
 */
export const ActivationRecord = z.strictObject({
  paymentId: z.string(),
  accepted: z.record(z.string(), z.unknown()),
  state: z.enum(["quoted", "active", "released"]),
  accessToken: z.string().optional(),
  updatedAt: z.string(),
});
export type ActivationRecord = z.infer<typeof ActivationRecord>;

/**
 * One record per caller-supplied requestId.
 * - pending:  credentials + request persisted; outcome unknown (never sent, lost, or uncertain)
 * - reserved: provider confirmed; terminal (never regresses)
 * - rejected: provider definitively refused this exact request with a known code; nothing created
 * - conflict: provider says the idempotencyKey is bound to other credentials/arguments; needs a human
 */
export const ReservationRecord = z.strictObject({
  requestId: z.string(),
  providerUrl: z.string(),
  agentRef: z.string(),
  idempotencyKey: z.string(),
  renterKey: z.string(),
  request: ReservationRequest,
  status: z.enum(["pending", "reserved", "rejected", "conflict"]),
  result: ReservationSummary.nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  activation: ActivationRecord.optional(),
});
export type ReservationRecord = z.infer<typeof ReservationRecord>;

export const StoreData = z.strictObject({
  version: z.literal(2),
  providerUrl: z.string().min(1),
  agentRef: z.string().min(1).max(64),
  reservations: z.array(ReservationRecord),
});
export type StoreData = z.infer<typeof StoreData>;

export interface StoreOptions {
  lockTimeoutMs?: number;
  /** Called with every record set read from disk (e.g. to register secrets with a redactor). */
  onLoad?: (data: StoreData) => void;
  /** Directory fsync implementation; injectable for tests. */
  syncDir?: (dir: string) => Promise<void>;
}

const newAgentRef = () => `mcp-${randomBytes(16).toString("base64url")}`;

export class SecretsStore {
  private readonly f: ProtectedJsonFile<StoreData>;

  constructor(
    home: string,
    /** Normalized provider URL this store is bound to. */
    readonly providerUrl: string,
    opts: StoreOptions = {},
  ) {
    this.f = new ProtectedJsonFile<StoreData>(
      home,
      "secrets",
      {
        label: "secrets file",
        create: () => ({ version: 2, providerUrl, agentRef: newAgentRef(), reservations: [] }),
        encode: (d) => StoreData.parse(d),
        decode: (parsed: any) => {
          if (parsed && typeof parsed === "object" && parsed.version !== 2) {
            throw new StoreError(
              "SECRETS_UNBOUND",
              "secrets file predates provider binding; it is not migrated automatically (move it aside manually)",
            );
          }
          const r = StoreData.safeParse(parsed);
          if (!r.success) throw new StoreError("SECRETS_CORRUPT", "secrets file has an unexpected shape");
          // Register secrets first: even a mismatched store must never leak its keys.
          opts.onLoad?.(r.data);
          if (r.data.providerUrl !== providerUrl) {
            throw new StoreError("SECRETS_PROVIDER_MISMATCH", "secrets store is bound to a different provider URL");
          }
          if (r.data.reservations.some((x) => x.providerUrl !== providerUrl)) {
            throw new StoreError("SECRETS_PROVIDER_MISMATCH", "a reservation record is bound to a different provider URL");
          }
          // Task 010.1: every reservation belongs to this store's renter identity. A record with
          // another agentRef (tampering or a foreign record) makes the whole store unusable: fail closed.
          if (r.data.reservations.some((x) => x.agentRef !== r.data.agentRef)) {
            throw new StoreError("SECRETS_CORRUPT", "a reservation record is bound to a different renter identity");
          }
          return r.data;
        },
      },
      { lockTimeoutMs: opts.lockTimeoutMs, syncDir: opts.syncDir },
    );
  }

  get dir() {
    return this.f.dir;
  }
  get file() {
    return this.f.file;
  }
  get lockFile() {
    return this.f.lockFile;
  }

  /** Serialized read-modify-write. `fn` mutates `data`; the result is written atomically. */
  update<T>(fn: (data: StoreData) => T): Promise<T> {
    return this.f.update(fn);
  }

  /** Consistent snapshot (writes are atomic renames). Creates the bound store if absent. */
  read(): Promise<StoreData> {
    return this.f.read();
  }
}
