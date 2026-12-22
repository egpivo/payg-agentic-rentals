// PAYG local dashboard (Task 011 Phase 1B). Read-only. Renders the read model exactly as the API
// (= the MCP read tools) returns it; it never derives ACTIVE, settled or refund states itself.
// All text goes through textContent (no HTML from data). Polls every 5 s, never overlapping; on a
// failed refresh it keeps the last data but marks it OUTDATED (never shown as live).
"use strict";

const POLL_MS = 5000;
const REQUEST_TIMEOUT_MS = 4500;
const CATEGORIES = ["active", "pending", "ended", "refund", "refused", "unknown"];

const S = {
  data: null,
  routeKey: null,
  lastOkAt: null,
  failingSince: null,
  error: null,
  inFlight: false,
  again: false,
  expanded: new Set(),
  selected: "",
};

// ------------------------------------------------------------------ helpers
function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "testid") e.setAttribute("data-testid", v);
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, String(v));
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) e.append(c instanceof Node ? c : String(c));
  return e;
}
const badge = (text, kind, testid) => el("span", { class: `badge b-${kind}`, testid }, text);
const time = (sec) => (typeof sec === "number" ? new Date(sec * 1000).toLocaleTimeString() : "—");
const dateTime = (sec) => (typeof sec === "number" ? new Date(sec * 1000).toLocaleString() : "—");
const outdated = () => S.failingSince !== null && S.data !== null;

function route() {
  const m = /^#\/rental\/([A-Za-z0-9_.:-]{1,128})$/.exec(location.hash);
  if (m) return { name: "rental", id: m[1], key: `rental:${m[1]}` };
  const c = /^#\/\?category=([a-z]+)$/.exec(location.hash);
  const category = c && CATEGORIES.includes(c[1]) ? c[1] : null;
  return { name: "list", category, key: `list:${category ?? ""}` };
}

async function getJSON(path, signal) {
  const res = await fetch(path, { signal, headers: { accept: "application/json" } });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!body || typeof body.ok !== "boolean") throw new Error(`HTTP_${res.status}`);
  // A retryable failure (provider unreachable, timeout…) is a failed refresh: keep the last data.
  if (!body.ok && body.retryable) throw new Error(body.code || "UNAVAILABLE");
  return body;
}

// ------------------------------------------------------------------ polling
async function refresh() {
  if (S.inFlight) {
    S.again = true; // a refresh is running: run once more afterwards instead of overlapping
    return;
  }
  S.inFlight = true;
  const r = route();
  if (r.key !== S.routeKey) {
    S.data = null;
    S.failingSince = null;
    S.selected = "";
    S.expanded = new Set();
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), REQUEST_TIMEOUT_MS);
  try {
    let data;
    if (r.name === "rental") {
      const id = encodeURIComponent(r.id);
      const [comp, pay, policy] = await Promise.all([
        getJSON(`/api/rentals/${id}/composition`, ac.signal),
        getJSON(`/api/rentals/${id}/payments`, ac.signal),
        getJSON("/api/policy", ac.signal),
      ]);
      data = { comp, pay, policy };
    } else {
      const q = r.category ? `?category=${r.category}` : "";
      const [list, policy] = await Promise.all([getJSON(`/api/rentals${q}`, ac.signal), getJSON("/api/policy", ac.signal)]);
      data = { list, policy };
    }
    S.data = data;
    S.routeKey = r.key;
    S.lastOkAt = Date.now();
    S.failingSince = null;
    S.error = null;
  } catch (e) {
    if (S.routeKey !== r.key) S.routeKey = r.key;
    if (S.failingSince === null) S.failingSince = Date.now();
    S.error = e && e.name === "AbortError" ? "TIMEOUT" : String((e && e.message) || "ERROR");
  } finally {
    clearTimeout(timer);
    S.inFlight = false;
    render();
    if (S.again) {
      S.again = false;
      refresh();
    }
  }
}

// ------------------------------------------------------------------ rendering
function render() {
  const state = document.querySelector("[data-testid=refresh-state]");
  const ob = document.querySelector("[data-testid=outdated-banner]");
  if (outdated()) {
    state.textContent = `refresh failed (${S.error}) — showing data from ${new Date(S.lastOkAt).toLocaleTimeString()}`;
    ob.hidden = false;
    ob.textContent = `OUTDATED: the last refresh failed (${S.error}). The data below is from ${new Date(S.lastOkAt).toLocaleTimeString()} and is NOT live. Retrying every 5 s.`;
  } else {
    state.textContent = S.lastOkAt ? `updated ${new Date(S.lastOkAt).toLocaleTimeString()}` : S.error ? `error: ${S.error}` : "loading…";
    ob.hidden = true;
    ob.textContent = "";
  }
  const view = document.getElementById("view");
  view.replaceChildren();
  if (!S.data) {
    view.append(el("div", { class: "card" }, S.error ? el("span", { class: "err" }, `Could not load: ${S.error}`) : "Loading…"));
    return;
  }
  const r = route();
  if (r.name === "rental") view.append(...renderRental(r.id, S.data));
  else view.append(...renderList(r.category, S.data));
}

function freshnessBadge(f, testid) {
  if (f === "LIVE") return outdated() ? badge("LIVE (as of last refresh) · OUTDATED", "outdated", testid) : badge("LIVE", "live", testid);
  if (f === "STALE") return badge("STALE", "stale", testid);
  return badge("UNKNOWN", "unknown", testid);
}

/** The node's state exactly as the read model reports it. */
function stateBadge(n) {
  if (n.acquisition === "NOT_ACQUIRED") return badge("NOT ACQUIRED (declared only)", "neutral", "node-state");
  if (n.freshness === "STALE")
    return badge(`UNKNOWN — last seen ${n.lastObservedStatus ?? "?"} at ${time(n.observedAt)}`, "stale", "node-state");
  if (n.freshness === "UNKNOWN") return badge(`UNKNOWN${n.reason ? ` (${n.reason})` : ""}`, "unknown", "node-state");
  const kind = outdated() ? "outdated" : n.rentalStatus === "ACTIVE" ? "live" : "neutral";
  return badge(n.rentalStatus ?? "—", kind, "node-state");
}

const SETTLEMENT = {
  mock: ["Settled (MOCK, simulated)", "mock"],
  mock_pending: ["Pending — not confirmed", "stale"],
  none: ["Not settled", "neutral"],
  unlabeled: ["Unlabeled — not verified", "unknown"],
};
const EVIDENCE = { mock: ["mock settlement record", "mock"], legacy_unlabeled: ["legacy, unlabeled", "unknown"] };
const REFUND = {
  REFUND_DUE: ["Refund owed — not sent", "unknown"],
  REFUND_PENDING: ["Refund submitted — not verified", "stale"],
  REFUNDED: ["Refunded (MOCK, verified)", "mock"],
};

function renderList(category, d) {
  const chips = el(
    "div",
    { class: "chips" },
    el("a", { href: "#/" }, el("button", { type: "button", class: `chip ${category ? "" : "on"}` }, "all")),
    CATEGORIES.map((c) =>
      el("a", { href: `#/?category=${c}` }, el("button", { type: "button", class: `chip ${category === c ? "on" : ""}`, testid: `chip-${c}` }, c)),
    ),
  );
  const rows = d.list.ok
    ? d.list.data.items.map((x) =>
        el(
          "tr",
          { testid: "rental-row" },
          el("td", {}, x.rentalId ? el("a", { href: `#/rental/${x.rentalId}`, testid: "rental-link" }, x.resourceId) : x.resourceId),
          el("td", {}, badge(x.category, x.category === "active" && !outdated() ? "live" : x.category === "unknown" ? "unknown" : "neutral", "rental-category")),
          el("td", {}, x.state ?? "—", x.compositeState && x.compositeState !== x.state ? el("span", { class: "muted" }, ` (${x.compositeState})`) : ""),
          el("td", {}, freshnessBadge(x.freshness), x.reason ? el("span", { class: "muted" }, ` ${x.reason}`) : ""),
          el("td", { class: "muted" }, x.rentalId ?? "—"),
          el("td", { class: "muted" }, new Date(x.createdAt).toLocaleString()),
        ),
      )
    : [el("tr", {}, el("td", { colspan: 6, class: "err" }, `${d.list.code}: ${d.list.message}`))];
  const table = el(
    "table",
    { testid: "rentals-table" },
    el("thead", {}, el("tr", {}, ["Resource", "Category", "State", "Freshness", "Rental", "Reserved"].map((h) => el("th", {}, h)))),
    el("tbody", {}, rows.length ? rows : el("tr", {}, el("td", { colspan: 6, class: "muted" }, "No rentals."))),
  );
  return [el("section", { class: "card" }, el("h2", {}, "My rentals"), chips, table), renderPolicy(d.policy)];
}

function renderPolicy(p) {
  if (!p.ok) return el("section", { class: "card", testid: "policy" }, el("h2", {}, "Spending policy"), el("span", { class: "err" }, p.code));
  const x = p.data;
  return el(
    "section",
    { class: "card", testid: "policy" },
    el("h2", {}, "Spending policy"),
    el(
      "dl",
      {},
      el("dt", {}, "Policy"),
      el("dd", {}, x.policy),
      el("dt", {}, "Payments allowed"),
      el("dd", {}, badge(x.paymentsAllowed ? "yes" : "no", x.paymentsAllowed ? "live" : "unknown", "policy-allowed")),
      el("dt", {}, "Reasons"),
      el("dd", {}, x.reasons.length ? x.reasons.join(", ") : "—"),
      el("dt", {}, "Limits (base units)"),
      el("dd", {}, x.limits ? `per tx ${x.limits.maxPerTx} · per session ${x.limits.maxPerSession} · per day ${x.limits.maxPerDay}` : "—"),
      el("dt", {}, "Allow-lists"),
      el("dd", {}, x.allows ? `this provider: ${x.allows.thisProvider ? "allowed" : "NOT allowed"} · ${x.allows.providers} provider(s), ${x.allows.recipients} recipient(s), ${x.allows.assets} asset(s)` : "—"),
    ),
    el("p", { class: "muted" }, x.note),
  );
}

function renderRental(id, d) {
  const back = el("p", {}, el("a", { href: "#/" }, "← all rentals"));
  if (!d.comp.ok) return [back, el("section", { class: "card err", testid: "rental-error" }, `${d.comp.code}: ${d.comp.message}`)];
  const c = d.comp.data;
  const root = c.root;
  if (S.expanded.size === 0) for (const n of walk(root)) S.expanded.add(n.path);
  const sel = walk(root).find((n) => n.path === S.selected) ?? root;
  const head = el(
    "section",
    { class: "card", testid: "rental-head" },
    el("h2", {}, `${root.resourceId} `, el("span", { class: "muted" }, id)),
    el(
      "div",
      { class: "chips" },
      stateBadge(root),
      freshnessBadge(root.freshness, "root-freshness"),
      badge(`${c.summary.activeLive}/${c.summary.leaves} resources active now`, "neutral", "summary-active"),
      c.summary.providers
        ? badge(
            `${c.summary.providers.total} providers · ${c.summary.providers.composite} composite · ${c.summary.providers.primitive} independent`,
            "neutral",
            "summary-providers",
          )
        : null,
      c.summary.notConfirmed ? badge(`${c.summary.notConfirmed} not confirmed`, "unknown", "summary-unconfirmed") : null,
    ),
    root.completeness === "PARTIAL"
      ? el(
          "div",
          { class: "partial", testid: "partial-banner" },
          "PARTIAL: part of this rental could not be confirmed right now. Nodes marked UNKNOWN or STALE are not known to be active.",
        )
      : null,
  );
  const tree = el("section", { class: "card tree", testid: "tree" }, el("h2", {}, "Rental tree"), el("ul", {}, renderNode(root)));
  return [back, head, el("div", { class: "layout" }, el("div", {}, tree), el("div", {}, renderDetail(sel), renderPayments(d.pay), renderRefund(d.pay, c.refund), renderPolicy(d.policy)))];
}

function walk(n, out = []) {
  out.push(n);
  for (const k of n.children) walk(k, out);
  return out;
}

function renderNode(n) {
  const open = S.expanded.has(n.path);
  const toggle = n.children.length
    ? el(
        "button",
        {
          type: "button",
          class: "toggle",
          "aria-expanded": open ? "true" : "false",
          testid: "node-toggle",
          onclick: (e) => {
            e.stopPropagation();
            if (open) S.expanded.delete(n.path);
            else S.expanded.add(n.path);
            render();
          },
        },
        open ? "▾" : "▸",
      )
    : el("span", { class: "toggle" }, "·");
  const row = el(
    "div",
    {
      class: `node-row ${S.selected === n.path ? "sel" : ""}`,
      testid: "node",
      "data-path": n.path,
      "data-freshness": n.freshness,
      "data-state": n.rentalStatus ?? "",
      onclick: () => {
        S.selected = n.path;
        render();
      },
    },
    toggle,
    el("span", { class: "role" }, n.role ?? "my rental"),
    el("span", { class: "muted" }, n.resourceId),
    badge(n.kind, "neutral"),
    stateBadge(n),
    freshnessBadge(n.freshness),
    // Shown once a release is under way (state "none" = no release requested yet).
    n.releaseObligations.some((o) => o.state !== "none")
      ? badge(`releases ${n.releaseObligations.filter((o) => o.state === "done").length}/${n.releaseObligations.length} done`, "neutral", "node-releases")
      : null,
  );
  return el("li", { class: "node" }, row, open && n.children.length ? el("ul", {}, n.children.map(renderNode)) : null);
}

function renderDetail(n) {
  const f = (k, v) => [el("dt", {}, k), el("dd", {}, v ?? "—")];
  return el(
    "section",
    { class: "card", testid: "node-detail" },
    el("h2", {}, `Node: ${n.path || "my rental"}`),
    el(
      "dl",
      {},
      f("Role", n.role ?? "(my rental)"),
      f("Resource", n.resourceId),
      f("Provider", n.providerId),
      f("Kind", n.kind),
      f("Manifest hash", n.manifestHash),
      f("Declared / acquired", `${n.declared ? "declared" : "—"} / ${n.acquisition}`),
      f("State now", n.rentalStatus),
      f("Last observed", n.lastObservedStatus ? `${n.lastObservedStatus} at ${dateTime(n.observedAt)}` : "—"),
      f("Composite state", n.compositeState),
      f("Freshness", n.reason ? `${n.freshness} (${n.reason})` : n.freshness === "LIVE" && outdated() ? "LIVE (as of last refresh) · OUTDATED" : n.freshness),
      f("Payment", n.paymentStatus),
      f("Hold until", dateTime(n.holdUntil)),
      f("Active since", dateTime(n.activatedAt)),
      f("Exclusive until", dateTime(n.exclusiveUntil)),
      f("Ended", dateTime(n.endedAt)),
      f("Completeness", n.completeness),
    ),
    n.releaseObligations.length
      ? [
          el("h3", {}, "Release obligations"),
          el(
            "table",
            { testid: "release-obligations" },
            el("tbody", {}, n.releaseObligations.map((o) => el("tr", {}, el("td", {}, o.role ?? "—"), el("td", {}, o.state), el("td", { class: "muted" }, o.evidenceRecorded ? "evidence recorded" : "no evidence yet")))),
          ),
        ]
      : null,
  );
}

function renderPayments(p) {
  const card = el("section", { class: "card", testid: "payments" }, el("h2", {}, "Payment evidence"));
  if (!p.ok) return card.appendChild(el("span", { class: "err" }, `${p.code}: ${p.message}`)) && card;
  const x = p.data;
  card.append(
    el("h3", {}, "My payments (this MCP's journal)"),
    x.customer.length
      ? el(
          "table",
          {},
          el("thead", {}, el("tr", {}, ["Settlement", "State", "Amount", "Mock txId", "History"].map((h) => el("th", {}, h)))),
          el(
            "tbody",
            {},
            x.customer.map((c) => {
              const [label, kind] = SETTLEMENT[c.settlement] ?? [c.settlement, "unknown"];
              return el(
                "tr",
                { testid: "customer-payment" },
                el("td", {}, badge(label, kind, "settlement")),
                el("td", {}, c.state),
                el("td", {}, `${c.amount} (asset ${c.asaId})`),
                el("td", { class: "muted mono" }, c.txId ?? "—"),
                el("td", { class: "muted" }, c.history.map((h) => h.state).join(" → ")),
              );
            }),
          ),
        )
      : el("p", { class: "muted" }, "No payment recorded by this MCP for this rental."),
    el("h3", {}, "Provider's record"),
    x.provider.freshness !== "LIVE"
      ? el("p", {}, badge(`UNKNOWN (${x.provider.reason ?? "unavailable"})`, "unknown"))
      : x.provider.payments.length
        ? el(
            "table",
            {},
            el("tbody", {}, x.provider.payments.map((q) => {
              const [label, kind] = EVIDENCE[q.evidenceSource] ?? ["none", "neutral"];
              return el("tr", { testid: "provider-payment" }, el("td", {}, q.kind), el("td", {}, q.status), el("td", {}, badge(label, kind)), el("td", { class: "muted" }, q.confirmation ?? "—"));
            })),
          )
        : el("p", { class: "muted" }, "No payment on the provider's record."),
    el("p", { class: "muted" }, x.note),
  );
  return card;
}

function renderRefund(p, refund) {
  const card = el("section", { class: "card", testid: "refund" }, el("h2", {}, "Refund"));
  const stage = p.ok ? p.data.refund.stage : null;
  if (!stage) card.append(el("p", { class: "muted" }, "No refund on this rental."));
  else {
    const [label, kind] = REFUND[stage] ?? [stage, "unknown"];
    card.append(badge(label, kind, "refund-stage"));
    if (refund && refund.amount) card.append(el("p", {}, `Amount owed to me: ${refund.amount}`));
  }
  return card;
}

// ------------------------------------------------------------------ start
document.getElementById("refresh").addEventListener("click", () => refresh());
window.addEventListener("hashchange", () => refresh());
setInterval(() => refresh(), POLL_MS);
refresh();
