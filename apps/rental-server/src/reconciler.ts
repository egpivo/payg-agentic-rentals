// Provider-side reconciler. Resolves unresolved payments (settling/unknown) by exact txid
// lookup on the verified network. It NEVER calls facilitator settle and never signs or
// resends anything.
import { isDefinitivelyAbsent } from "@payg/rental-domain";
import { type ChainClient, matchesPayment } from "./chain.ts";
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
  /** Facilitator reported success but the chain shows nothing after lastValid: kept unresolved. */
  discrepancies: string[];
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
    const report: ReconcileReport = {
      checked: 0,
      confirmed: [],
      failed: [],
      stillUnknown: [],
      mismatched: [],
      verified: [],
      discrepancies: [],
    };
    const rows = this.db
      .prepare("SELECT * FROM payment_events WHERE status = 'unknown' OR (status = 'settling' AND updated_at <= ?) ORDER BY created_at")
      .all(this.now() - this.settleStaleSec) as Row[];

    for (const p of rows) {
      if (this.service.inflight.has(p.tx_id)) continue; // a settle call in this process owns it
      report.checked++;
      const res = await this.chain.lookup(p.tx_id);
      if (res.status === "found") {
        if (!matchesPayment(res.tx, p)) {
          // Never activate on a mismatch; keep unresolved and surface it.
          report.mismatched.push(p.tx_id);
          this.log.warn("reconcile.mismatch", { txId: p.tx_id });
          if (p.status === "settling") immediate(this.db, () => this.service.markUnresolved(p.tx_id, "chain_mismatch"));
          continue;
        }
        immediate(this.db, () => this.service.confirmFromChain(p.tx_id, res.tx));
        report.confirmed.push(p.tx_id);
        continue;
      }
      const absent =
        res.status === "not_found" &&
        isDefinitivelyAbsent({ lastValid: p.last_valid, lookup: "not_found", nodeRound: res.nodeRound, indexerRound: res.indexerRound });
      if (absent && p.facilitator_settled_at !== null) {
        // The facilitator said it settled; verified chain evidence says absent. Do not fail it,
        // do not release the resource: surface the discrepancy for manual review.
        report.discrepancies.push(p.tx_id);
        this.log.warn("evidence.discrepancy", { txId: p.tx_id, reason: "facilitator_success_but_absent_after_last_valid" });
        if (p.status === "settling") immediate(this.db, () => this.service.markUnresolved(p.tx_id, "facilitator_success_unverified"));
        continue;
      }
      if (absent) {
        immediate(this.db, () => this.service.markFailed(p.tx_id, "absent_after_last_valid"));
        report.failed.push(p.tx_id);
        continue;
      }
      // pending / not yet past lastValid / lookup or identity error: not proof of anything.
      if (p.status === "settling") immediate(this.db, () => this.service.markUnresolved(p.tx_id, "orphaned_settle"));
      report.stillUnknown.push(p.tx_id);
    }

    // Evidence backfill for confirmed payments not yet checked on-chain (e.g. rows from
    // before Task 004.1). Same full identity check; never changes payment outcome.
    const unverified = this.db
      .prepare("SELECT * FROM payment_events WHERE status IN ('confirmed','refund_due') AND chain_verified_at IS NULL")
      .all() as Row[];
    for (const p of unverified) {
      const res = await this.chain.lookup(p.tx_id);
      if (res.status === "found") {
        if (!matchesPayment(res.tx, p)) {
          report.mismatched.push(p.tx_id);
          this.log.warn("evidence.mismatch", { txId: p.tx_id });
          continue;
        }
        this.db
          .prepare("UPDATE payment_events SET confirmed_round = ?, chain_verified_at = ? WHERE tx_id = ?")
          .run(this.service.recordableRound(res.tx.confirmedRound), this.now(), p.tx_id);
        report.verified.push(p.tx_id);
        continue;
      }
      if (
        res.status === "not_found" &&
        isDefinitivelyAbsent({ lastValid: p.last_valid, lookup: "not_found", nodeRound: res.nodeRound, indexerRound: res.indexerRound })
      ) {
        report.discrepancies.push(p.tx_id);
        this.log.warn("evidence.discrepancy", { txId: p.tx_id, reason: "confirmed_payment_not_on_chain_after_last_valid" });
      }
    }
    if (report.checked || report.verified.length || report.discrepancies.length) this.log.info("reconcile.run", { ...report });
    return report;
  }
}
