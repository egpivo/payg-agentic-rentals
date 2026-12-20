// Spending policy (Task 005.3). Deny by default:
// - no policy file / no policy object → every payment is denied (POLICY_MISSING)
// - empty allow-lists allow nothing
// - all amounts are integer base units compared as BigInt
// The policy file lives next to the secrets (policy.json, 0600, owner-checked) and is edited by
// the owner, never by the agent or an MCP tool.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ProtectedJsonFile, StoreError } from "../protected-file.ts";
import { canonicalJson, sha256Hex } from "./canonical.ts";
import { BaseUnits, OPTIN_PROVIDER_URL, OPTIN_PURPOSE, type PaymentIntent } from "./intent.ts";

const NonNegUnits = z.string().regex(/^(0|[1-9][0-9]{0,30})$/);

export const SpendingPolicy = z.strictObject({
  version: z.literal(1),
  maxPerTx: NonNegUnits,
  maxPerSession: NonNegUnits,
  /** UTC calendar day (00:00–24:00 UTC) of the authorization time. */
  maxPerDay: NonNegUnits,
  allowedProviders: z.array(z.string().min(1)),
  allowedRecipients: z.array(z.string().min(1)),
  allowedAssets: z.array(z.strictObject({ network: z.string().min(1), asaId: z.string().min(1) })),
  allowedNetworks: z.array(z.string().min(1)),
  /**
   * PR #10: explicit permission for ONE asset opt-in kind. Absent → every `asset_optin` intent is
   * denied (OPTIN_NOT_ALLOWED). Absent from the canonical JSON (and the hash) when not set, so
   * existing policies and their hashes are unchanged.
   */
  assetOptIn: z
    .strictObject({
      network: z.string().min(1),
      asaId: z.string().regex(/^[1-9][0-9]{0,19}$/),
      /** Highest fee (µALGO) the opted-in account may pay for the opt-in transaction. */
      maxFee: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
    })
    .optional(),
});
export type SpendingPolicy = z.infer<typeof SpendingPolicy>;

export const policyHash = (p: SpendingPolicy) => sha256Hex(canonicalJson(p));

export interface PolicySource {
  /** The current policy, or null if none is configured (→ deny). Throws on an unreadable policy. */
  load(): Promise<SpendingPolicy | null>;
}

/** Fixed policy object (tests, embedding). `null` means "no policy" and denies everything. */
export class StaticPolicySource implements PolicySource {
  constructor(private readonly policy: SpendingPolicy | null) {}
  async load() {
    return this.policy === null ? null : SpendingPolicy.parse(this.policy);
  }
}

/** policy.json in the secrets home; same permission/ownership rules as the secrets file. */
export class FilePolicySource implements PolicySource {
  private readonly f: ProtectedJsonFile<SpendingPolicy>;
  constructor(home: string) {
    this.f = new ProtectedJsonFile<SpendingPolicy>(home, "policy", {
      label: "policy file",
      create: () => {
        throw new StoreError("SECRETS_IO", "policy file is never created automatically");
      },
      encode: (p) => SpendingPolicy.parse(p),
      decode: (raw) => {
        const r = SpendingPolicy.safeParse(raw);
        if (!r.success) throw new StoreError("SECRETS_CORRUPT", "policy file has an unexpected shape");
        return r.data;
      },
    });
  }
  load() {
    return this.f.readExisting();
  }
}

export type PolicyViolation =
  | "POLICY_MISSING"
  | "OVER_PER_TX_LIMIT"
  | "OVER_SESSION_LIMIT"
  | "OVER_DAILY_LIMIT"
  | "PROVIDER_NOT_ALLOWED"
  | "RECIPIENT_NOT_ALLOWED"
  | "ASSET_NOT_ALLOWED"
  | "NETWORK_NOT_ALLOWED"
  | "OPTIN_NOT_ALLOWED"
  | "OPTIN_INVALID";

/** Rules that depend only on the policy and the intent (re-checked by the signer). */
export function staticViolations(p: SpendingPolicy, i: PaymentIntent): PolicyViolation[] {
  if (i.purpose === OPTIN_PURPOSE) return optInViolations(p, i);
  const v: PolicyViolation[] = [];
  const amount = BigInt(BaseUnits.parse(i.amount));
  if (amount > BigInt(p.maxPerTx)) v.push("OVER_PER_TX_LIMIT");
  if (!p.allowedProviders.includes(i.providerUrl)) v.push("PROVIDER_NOT_ALLOWED");
  if (!p.allowedRecipients.includes(i.recipient)) v.push("RECIPIENT_NOT_ALLOWED");
  if (!p.allowedNetworks.includes(i.network)) v.push("NETWORK_NOT_ALLOWED");
  if (!p.allowedAssets.some((a) => a.network === i.network && a.asaId === i.asset.asaId)) v.push("ASSET_NOT_ALLOWED");
  return v;
}

/**
 * PR #10: the explicit asset_optin branch. It can only ever allow a 0-amount self transfer of the
 * one asset named in `policy.assetOptIn`, on an allowed network; the payment allow-lists and
 * spend limits are not consulted (and cannot be used to widen it).
 */
function optInViolations(p: SpendingPolicy, i: PaymentIntent): PolicyViolation[] {
  const v: PolicyViolation[] = [];
  const o = p.assetOptIn;
  if (!o) return ["OPTIN_NOT_ALLOWED"];
  if (i.amount !== "0" || i.recipient !== i.payer || i.feePayer !== undefined || i.providerUrl !== OPTIN_PROVIDER_URL) {
    v.push("OPTIN_INVALID");
  }
  if (o.network !== i.network || o.asaId !== i.asset.asaId) v.push("OPTIN_NOT_ALLOWED");
  if (!p.allowedNetworks.includes(i.network)) v.push("NETWORK_NOT_ALLOWED");
  if (!p.allowedAssets.some((a) => a.network === i.network && a.asaId === i.asset.asaId)) v.push("ASSET_NOT_ALLOWED");
  return v;
}

/** Full evaluation including cumulative limits. `spent*` exclude this payment. */
export function evaluatePolicy(
  p: SpendingPolicy | null,
  i: PaymentIntent,
  spent: { session: bigint; day: bigint },
): { allowed: true } | { allowed: false; violations: PolicyViolation[] } {
  if (p === null) return { allowed: false, violations: ["POLICY_MISSING"] };
  const v = staticViolations(p, i);
  if (i.purpose === OPTIN_PURPOSE) return v.length === 0 ? { allowed: true } : { allowed: false, violations: v }; // moves no value
  const amount = BigInt(i.amount);
  if (spent.session + amount > BigInt(p.maxPerSession)) v.push("OVER_SESSION_LIMIT");
  if (spent.day + amount > BigInt(p.maxPerDay)) v.push("OVER_DAILY_LIMIT");
  return v.length === 0 ? { allowed: true } : { allowed: false, violations: v };
}

/** An immutable policy snapshot and the hash it was evaluated under. */
export interface PolicySnapshot {
  readonly policy: Readonly<SpendingPolicy> | null;
  readonly hash: string | null;
}
const deepFreeze = <T>(o: T): T => {
  if (o && typeof o === "object") {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
};
/** Load once, deep-copy, freeze, hash: every decision is made against this exact object. */
export async function loadPolicySnapshot(src: PolicySource): Promise<PolicySnapshot> {
  const p = await src.load();
  if (p === null) return Object.freeze({ policy: null, hash: null });
  const frozen = deepFreeze(SpendingPolicy.parse(structuredClone(p)));
  return Object.freeze({ policy: frozen, hash: policyHash(frozen) });
}

export const utcDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);

/** A positive authorization decision, bound to one intent hash and one policy hash. */
export const Authorization = z.strictObject({
  paymentId: z.string(),
  intentHash: z.string().regex(/^[0-9a-f]{64}$/),
  policyHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** Task 005.4: sha256 of the exact unsigned transaction group + anchor (planHash). */
  txnHash: z.string().regex(/^[0-9a-f]{64}$/),
  decidedAt: z.number().int(),
  expiresAt: z.number().int(),
  /** HMAC-SHA256 by the authority's in-memory key. Not valid across restarts (re-authorize). */
  mac: z.string().regex(/^[0-9a-f]{64}$/),
});
export type Authorization = z.infer<typeof Authorization>;

/**
 * Issues authorizations. Its key exists only in memory in the payment core; the signer receives
 * a verifier, never the key. An MCP tool handler holds neither.
 */
export class PaymentAuthority {
  private readonly key = randomBytes(32);

  private mac(a: Omit<Authorization, "mac">) {
    return createHmac("sha256", this.key).update(canonicalJson(a)).digest("hex");
  }

  issue(a: Omit<Authorization, "mac">): Authorization {
    return { ...a, mac: this.mac(a) };
  }

  /** Verification capability for the signer. */
  verifier(): (a: Authorization) => boolean {
    return (a) => {
      const parsed = Authorization.safeParse(a);
      if (!parsed.success) return false;
      const { mac, ...rest } = parsed.data;
      const want = Buffer.from(this.mac(rest), "hex");
      const got = Buffer.from(mac, "hex");
      return want.length === got.length && timingSafeEqual(want, got);
    };
  }
}
