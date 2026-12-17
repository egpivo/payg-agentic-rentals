// Provider-side reconciler. Resolves unresolved payments (settling/unknown) by exact txid
// lookup on Algorand. It NEVER calls facilitator settle and never signs or resends anything.
import { isDefinitivelyAbsent } from "@payg/rental-domain";
import type { ChainClient } from "./chain.ts";
import { type Db, immediate } from "./db.ts";
import type { RentalService } from "./service.ts";
import type { Clock, Logger } from "./util.ts";

export interface ReconcileReport {
  checked: number;
  confirmed: string[];
  failed: string[];
  stillUnknown: string[];
  mismatched: string[];
  verified: string[];
}

type Row = Record<string, any>;

export class Reconciler {
  constructor(
    private readonly db: Db,
    private readonly service: RentalService,
    private readonly chain: ChainClient,
    private readonly now: Clock,
    private readonly log: Logger,
    /** A `settling` row older than this with no in-process settle call is treated as orphaned. */
    private readonly settleStaleSec = 30,
  ) {}

  async runOnce(): Promise<ReconcileReport> {
    const report: ReconcileReport = { checked: 0, confirmed: [], failed: [], stillUnknown: [], mismatched: [], verified: [] };
    const rows = this.db
      .prepare("SELECT * FROM payment_events WHERE status = 'unknown' OR (status = 'settling' AND updated_at <= ?) ORDER BY created_at")
      .all(this.now() - this.settleStaleSec) as Row[];

    for (const p of rows) {
      if (this.service.inflight.has(p.tx_id)) continue; // a settle call in this process owns it
      report.checked++;
      const res = await this.chain.lookup(p.tx_id);
      if (res.status === "found") {
        const t = res.tx;
        const matches =
          t.txId === p.tx_id && t.sender === p.payer && t.receiver === p.pay_to && t.assetId === p.asa_id && t.amount === BigInt(p.amount);
        if (!matches) {
          // Never activate on a mismatch; keep unresolved and surface it.
          report.mismatched.push(p.tx_id);
          this.log.warn("reconcile.mismatch", { txId: p.tx_id });
          continue;
        }
        immediate(this.db, () => {
          if (p.status === "settling") this.service.markUnresolved(p.tx_id, "orphaned_settle");
          this.service.confirm(p.tx_id, t.roundTime, "chain", t.confirmedRound);
          this.db.prepare("UPDATE payment_events SET chain_verified_at = ? WHERE tx_id = ?").run(this.now(), p.tx_id);
        });
        report.confirmed.push(p.tx_id);
        continue;
      }
      const absent =
        res.status === "not_found" &&
        isDefinitivelyAbsent({ lastValid: p.last_valid, lookup: "not_found", nodeRound: res.nodeRound, indexerRound: res.indexerRound });
      if (absent) {
        immediate(this.db, () => this.service.markFailed(p.tx_id, "absent_after_last_valid"));
        report.failed.push(p.tx_id);
        continue;
      }
      // pending / not yet past lastValid / lookup error: not proof of anything.
      if (p.status === "settling") immediate(this.db, () => this.service.markUnresolved(p.tx_id, "orphaned_settle"));
      report.stillUnknown.push(p.tx_id);
    }

    // Evidence backfill: confirmed via facilitator but not yet checked on-chain.
    const unverified = this.db
      .prepare("SELECT * FROM payment_events WHERE status IN ('confirmed','refund_due') AND chain_verified_at IS NULL")
      .all() as Row[];
    for (const p of unverified) {
      const res = await this.chain.lookup(p.tx_id);
      if (res.status !== "found") continue;
      const t = res.tx;
      if (t.sender !== p.payer || t.receiver !== p.pay_to || t.assetId !== p.asa_id || t.amount !== BigInt(p.amount)) {
        report.mismatched.push(p.tx_id);
        this.log.warn("evidence.mismatch", { txId: p.tx_id });
        continue;
      }
      this.db
        .prepare("UPDATE payment_events SET confirmed_round = ?, chain_verified_at = ? WHERE tx_id = ?")
        .run(t.confirmedRound, this.now(), p.tx_id);
      report.verified.push(p.tx_id);
    }
    if (report.checked || report.verified.length) this.log.info("reconcile.run", { ...report });
    return report;
  }
}
