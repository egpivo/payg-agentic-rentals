// PAYG Rental Operations Console (Task 014; builds on the Phase 1B dashboard). Read-only.
// Renders the read model exactly as the local API (= the MCP read tools) returns it; the wording and
// counting live in present.js. All text goes through textContent (no HTML from data). Polls every
// 5 s, never overlapping; on a failed refresh it keeps the last data but marks it OUTDATED.
import {
  formatAmount,
  freshnessView,
  metrics,
  NOT_RECORDED,
  nodeState,
  obligationFor,
  PAYMENT_STATE,
  paymentSteps,
  providerLabel,
  refundView,
  releaseView,
  settlementView,
  systemStatus,
  timeline,
  evidenceView,
  explorerLink,
  modeCopy,
  walk,
} from "/present.js";

const POLL_MS = 5000;
const REQUEST_TIMEOUT_MS = 4500;
const CATEGORIES = ["active", "pending", "ended", "refund", "refused", "unknown"];
const TABS = [
  ["overview", "Overview"],
  ["rentals", "Rentals"],
  ["payments", "Payments"],
  ["activity", "Activity"],
];

const S = {
  data: null,
  mode: null,
  rentalKey: null,
  focus: null, // the rental the console is about (last opened, else the newest active one)
  lastOkAt: null,
  failingSince: null,
  error: null,
  inFlight: false,
  again: false,
  expanded: new Set(),
  collapsedOnce: false,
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
  for (const c of kids.flat(Infinity)) if (c !== null && c !== undefined && c !== false) e.append(c instanceof Node ? c : String(c));
  return e;
}
const badge = (text, tone, testid, title) => el("span", { class: `badge t-${tone}`, testid, title }, text);
const time = (sec) => (typeof sec === "number" ? new Date(sec * 1000).toLocaleTimeString([], { hour12: false }) : "—");
const dateTime = (sec) => (typeof sec === "number" ? new Date(sec * 1000).toLocaleString([], { hour12: false }) : "—");
const outdated = () => S.failingSince !== null && S.data !== null;
const mono = (t, testid) => el("span", { class: "mono", testid }, t ?? "—");

function route() {
  const m = /^#\/rental\/([A-Za-z0-9_.:-]{1,128})(?:\/(payments|activity))?$/.exec(location.hash);
  if (m) return { name: m[2] ?? "rentals", id: m[1] };
  const c = /^#\/\?category=([a-z]+)$/.exec(location.hash);
  return { name: "overview", category: c && CATEGORIES.includes(c[1]) ? c[1] : null };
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
  if (r.id) S.focus = r.id;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), REQUEST_TIMEOUT_MS);
  try {
    const [list, policy] = await Promise.all([getJSON("/api/rentals", ac.signal), getJSON("/api/policy", ac.signal)]);
    if (!S.focus && list.ok) {
      const items = list.data.items.filter((x) => x.rentalId);
      S.focus = (items.find((x) => x.category === "active") ?? items[0])?.rentalId ?? null;
    }
    let comp = null;
    let pay = null;
    if (S.focus) {
      const id = encodeURIComponent(S.focus);
      [comp, pay] = await Promise.all([getJSON(`/api/rentals/${id}/composition`, ac.signal), getJSON(`/api/rentals/${id}/payments`, ac.signal)]);
    }
    if (S.rentalKey !== S.focus) {
      S.rentalKey = S.focus;
      S.selected = "";
      S.expanded = new Set();
      S.collapsedOnce = false;
    }
    S.data = { list, policy, comp, pay };
    S.mode = list.mode ?? policy.mode ?? null;
    S.lastOkAt = Date.now();
    S.failingSince = null;
    S.error = null;
  } catch (e) {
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

// ------------------------------------------------------------------ chrome
const ok = (env) => (env?.ok ? env.data : null);
const focusItem = () => ok(S.data?.list)?.items.find((x) => x.rentalId === S.focus) ?? null;

function renderChrome(r) {
  const nav = document.querySelector("[data-testid=nav]");
  nav.replaceChildren(
    ...TABS.map(([key, label]) => {
      const href = key === "overview" ? "#/" : S.focus ? `#/rental/${S.focus}${key === "rentals" ? "" : `/${key}`}` : null;
      return el(
        "a",
        { class: `tab ${r.name === key ? "on" : ""}`, href: href ?? "#/", "aria-current": r.name === key ? "page" : null, "aria-disabled": href ? null : "true", testid: `tab-${key}` },
        label,
      );
    }),
  );
  // Task 016: say where this console runs, so a recording never passes a local runtime off as the public site.
  const envPill = document.querySelector("[data-testid=runtime-env]");
  if (envPill && envPill.hidden) {
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
    envPill.textContent = local ? "LOCAL DEMO" : "PUBLIC DEMO";
    envPill.className = `pill env ${local ? "t-local" : "t-public"}`;
    envPill.hidden = false;
  }
  const mode = document.querySelector("[data-testid=runtime-mode]");
  mode.textContent = S.mode ? `${S.mode} mode` : "mode …";
  mode.className = `pill ${S.mode === "MOCK" ? "t-mock" : S.mode === "TESTNET" ? "t-ok" : "t-warn"}`;
  // The disclosure banner follows the runtime mode (MOCK wording until the mode is known).
  const mb = document.querySelector("[data-testid=mock-banner]");
  const [strong, rest] = modeCopy(S.mode).banner;
  if (mb.dataset.mode !== (S.mode ?? "")) {
    mb.replaceChildren(el("strong", {}, strong), rest);
    mb.dataset.mode = S.mode ?? "";
    document.title = `PAYG — Rental Operations Console (${S.mode ?? "MOCK"})`;
  }
  const st = systemStatus({ outdated: outdated(), comp: ok(S.data?.comp), list: ok(S.data?.list) });
  const ss = document.querySelector("[data-testid=system-status]");
  ss.replaceChildren(el("span", { class: `dot t-${st.tone}` }), st.label);
  ss.className = `status t-${st.tone}`;
  const state = document.querySelector("[data-testid=refresh-state]");
  const ob = document.querySelector("[data-testid=outdated-banner]");
  if (outdated()) {
    const at = new Date(S.lastOkAt).toLocaleTimeString([], { hour12: false });
    state.textContent = `refresh failed (${S.error}) · data from ${at}`;
    ob.hidden = false;
    ob.textContent = `OUTDATED: the last refresh failed (${S.error}). Everything below is from ${at} and is NOT live. Retrying every 5 s.`;
  } else {
    state.textContent = S.lastOkAt ? `Last refresh ${new Date(S.lastOkAt).toLocaleTimeString([], { hour12: false })}` : S.error ? `error: ${S.error}` : "loading…";
    ob.hidden = true;
    ob.textContent = "";
  }
}

function render() {
  const r = route();
  renderChrome(r);
  const view = document.getElementById("view");
  view.replaceChildren();
  view.dataset.view = r.name;
  if (!S.data) {
    view.append(el("div", { class: "panel empty" }, S.error ? el("span", { class: "err" }, `Could not load: ${S.error}`) : "Loading…"));
    return;
  }
  const parts = r.name === "overview" ? renderOverview(r.category) : renderRental(r);
  view.append(...parts.filter((x) => x !== null && x !== undefined));
}

// ------------------------------------------------------------------ shared blocks
function kpiStrip() {
  const ms = metrics({ list: ok(S.data.list), comp: ok(S.data.comp), pay: ok(S.data.pay) });
  return el(
    "section",
    { class: "kpis", testid: "kpis" },
    ms.map((m) =>
      el(
        "div",
        {
          class: `kpi t-${outdated() && m.tone === "ok" ? "outdated" : m.tone} scope-${m.scope}`,
          testid: `kpi-${m.key}`,
          "data-value": m.value,
          "data-scope": m.scope,
          title: `Source: ${m.source}`,
        },
        el("div", { class: "kpi-scope", testid: "kpi-scope" }, m.scope === "global" ? "Global · all agent rentals" : "Selected rental"),
        el("div", { class: "kpi-label" }, m.label),
        el("div", { class: "kpi-value" }, m.value),
        el("div", { class: "kpi-sub" }, m.sub),
      ),
    ),
  );
}

function rentalHeader(r) {
  const c = ok(S.data.comp);
  const it = focusItem();
  const root = c?.root;
  return el(
    "section",
    { class: "rental-head", testid: "rental-head" },
    el(
      "div",
      { class: "rh-main" },
      el("div", { class: "rh-title" }, root?.resourceId ?? it?.resourceId ?? "rental"),
      el("div", { class: "rh-meta" }, "Rental ", mono(S.focus, "rental-id"), it ? ` · reserved ${new Date(it.createdAt).toLocaleString([], { hour12: false })}` : ""),
    ),
    root
      ? el(
          "div",
          { class: "rh-badges" },
          badge(nodeState(root, outdated()).label, nodeState(root, outdated()).tone, "root-state"),
          badge(root.completeness, root.completeness === "COMPLETE" ? (outdated() ? "outdated" : "ok") : "warn", "root-completeness", "COMPLETE: every node read now. PARTIAL: some node could not be confirmed."),
          c.summary.providers
            ? badge(
                `${c.summary.providers.total} providers · ${c.summary.providers.composite} composite · ${c.summary.providers.primitive} independent`,
                "neutral",
                "summary-providers",
              )
            : null,
          badge(`${c.summary.activeLive}/${c.summary.leaves} resources active now`, "neutral", "summary-active"),
        )
      : null,
  );
}

function partialBanner(root) {
  if (!root || root.completeness !== "PARTIAL") return null;
  const bad = walk(root).filter((x) => x.node.freshness !== "LIVE");
  return el(
    "div",
    { class: "partial", testid: "partial-banner" },
    el("strong", {}, "PARTIAL"),
    ` — ${bad.length} node${bad.length === 1 ? "" : "s"} could not be confirmed now: `,
    bad.map((x, i) => [i ? ", " : "", el("span", { class: "mono" }, x.node.path || x.node.resourceId), x.node.reason ? ` (${x.node.reason})` : ""]),
    ". They are shown as UNKNOWN / STALE, never as ACTIVE.",
  );
}

// ------------------------------------------------------------------ Overview
function renderOverview(category) {
  const list = S.data.list;
  const items = list.ok ? list.data.items.filter((x) => !category || x.category === category) : [];
  const chips = el(
    "div",
    { class: "chips" },
    el("a", { href: "#/", class: `chip ${category ? "" : "on"}` }, "all"),
    CATEGORIES.map((c) => el("a", { href: `#/?category=${c}`, class: `chip ${category === c ? "on" : ""}`, testid: `chip-${c}` }, c)),
  );
  const rows = list.ok
    ? items.map((x) => {
        const tone = x.category === "active" ? (outdated() ? "outdated" : "ok") : x.category === "unknown" ? "warn" : x.category === "ended" ? "ended" : "neutral";
        return el(
          "tr",
          { testid: "rental-row", class: x.rentalId === S.focus ? "focus" : "" },
          el("td", {}, x.rentalId ? el("a", { href: `#/rental/${x.rentalId}`, testid: "rental-link" }, x.resourceId) : x.resourceId),
          el("td", {}, badge(x.category, tone, "rental-category")),
          el("td", {}, x.state ?? "—", x.compositeState && x.compositeState !== x.state ? el("span", { class: "muted" }, ` · ${x.compositeState}`) : ""),
          el("td", {}, badge(x.freshness === "LIVE" && outdated() ? "OUTDATED" : x.freshness, x.freshness === "LIVE" ? (outdated() ? "outdated" : "ok") : "warn"), x.reason ? el("span", { class: "muted" }, ` ${x.reason}`) : ""),
          el("td", {}, x.refund ? badge(x.refund, x.refund === "none" ? "neutral" : "warn") : el("span", { class: "muted" }, "—")),
          el("td", {}, mono(x.rentalId)),
          el("td", { class: "muted num" }, new Date(x.createdAt).toLocaleString([], { hour12: false })),
        );
      })
    : [el("tr", {}, el("td", { colspan: 7, class: "err" }, `${list.code}: ${list.message}`))];
  const table = el(
    "table",
    { class: "grid", testid: "rentals-table" },
    el("thead", {}, el("tr", {}, ["Resource", "Category", "State", "Freshness", "Refund", "Rental ID", "Reserved"].map((h) => el("th", {}, h)))),
    el("tbody", {}, rows.length ? rows : el("tr", {}, el("td", { colspan: 7, class: "muted" }, "No rentals."))),
  );
  const focus = ok(S.data.comp);
  return [
    el(
      "div",
      { class: "context" },
      focus
        ? [
            "Agent active rentals counts every rental this agent holds. All other metrics are for the selected rental ",
            mono(S.focus),
            ` (${focus.root.resourceId}). `,
            el("a", { href: `#/rental/${S.focus}`, testid: "open-focus" }, "Open in Rentals →"),
          ]
        : "No rental yet. Reserve one through the agent (MCP tools); it appears here.",
    ),
    kpiStrip(),
    partialBanner(focus?.root),
    el(
      "div",
      { class: "cols-2" },
      el("section", { class: "panel" }, el("div", { class: "panel-h" }, el("h2", {}, "Rentals held by this agent"), chips), table),
      el("div", { class: "stack" }, legend(), renderPolicy(S.data.policy)),
    ),
  ];
}

function legend() {
  const row = (b, t) => el("div", { class: "lg-row" }, b, el("span", {}, t));
  return el(
    "section",
    { class: "panel", testid: "legend" },
    el("div", { class: "panel-h" }, el("h2", {}, "How to read this console")),
    el(
      "div",
      { class: "lg" },
      row(badge("ACTIVE", "ok"), "Read from the provider now and in use."),
      row(badge("ENDED", "ended"), "Released; the provider reports it ended."),
      row(badge("UNKNOWN", "warn"), "The provider did not answer now. Not known to be active."),
      row(badge("STALE", "warn"), "Last stored observation; not confirmed now."),
      row(badge("PARTIAL", "warn"), "Part of a rental tree could not be confirmed."),
      row(badge(modeCopy(S.mode).legend[0], modeCopy(S.mode).legend[1]), modeCopy(S.mode).legend[2]),
    ),
  );
}

function renderPolicy(p) {
  const card = el("section", { class: "panel", testid: "policy" }, el("div", { class: "panel-h" }, el("h2", {}, "Spending policy")));
  if (!p.ok) return card.appendChild(el("span", { class: "err" }, p.code)) && card;
  const x = p.data;
  card.append(
    el(
      "dl",
      { class: "kv" },
      el("dt", {}, "Policy"),
      el("dd", {}, x.policy),
      el("dt", {}, "Payments allowed"),
      el("dd", {}, badge(x.paymentsAllowed ? "yes" : "no", x.paymentsAllowed ? "ok" : "warn", "policy-allowed"), x.reasons.length ? el("span", { class: "muted" }, ` ${x.reasons.join(", ")}`) : ""),
      el("dt", {}, "Limits"),
      el("dd", {}, x.limits ? `per tx ${x.limits.maxPerTx} · session ${x.limits.maxPerSession} · day ${x.limits.maxPerDay} (base units)` : "—"),
      el("dt", {}, "Allow-lists"),
      el("dd", {}, x.allows ? `this provider ${x.allows.thisProvider ? "allowed" : "NOT allowed"} · ${x.allows.providers} provider(s) · ${x.allows.recipients} recipient(s) · ${x.allows.assets} asset(s)` : "—"),
    ),
    el("p", { class: "muted small" }, x.note),
  );
  return card;
}

// ------------------------------------------------------------------ Rental workspace
function renderRental(r) {
  const comp = S.data.comp;
  if (!comp || !comp.ok)
    return [rentalHeader(r), el("section", { class: "panel err", testid: "rental-error" }, comp ? `${comp.code}: ${comp.message}` : "No rental.")];
  const root = comp.data.root;
  const body =
    r.name === "payments" ? renderPaymentsView() : r.name === "activity" ? renderActivityView() : renderExplorer(root);
  return [rentalHeader(r), kpiStrip(), partialBanner(root), body];
}

function renderExplorer(root) {
  const all = walk(root);
  if (!S.collapsedOnce && S.expanded.size === 0) for (const { node } of all) S.expanded.add(node.path);
  const sel = all.find((x) => x.node.path === S.selected)?.node ?? root;
  const parentOf = new Map();
  for (const { node } of all) for (const c of node.children) parentOf.set(c, node);
  const rows = [];
  const visit = (n, depth) => {
    rows.push(treeRow(n, depth, parentOf.get(n)));
    if (S.expanded.has(n.path)) for (const c of n.children) visit(c, depth + 1);
  };
  visit(root, 0);
  const tree = el(
    "section",
    { class: "panel tree", testid: "tree" },
    el("div", { class: "panel-h" }, el("h2", {}, "Rental tree"), el("span", { class: "muted small" }, "Each composite rents the nodes below it through the same protocol. Select a node for details.")),
    el(
      "div",
      { class: "tree-grid", role: "tree" },
      el("div", { class: "tr th" }, ["Node", "Type", "Provider", "State", "Freshness", "Releases"].map((h) => el("div", {}, h))),
      rows,
    ),
  );
  return el("div", { class: "cols-tree" }, tree, el("div", { class: "stack" }, renderDetail(sel, parentOf.get(sel)), paymentSummary(), renderRefund()));
}

/** Indentation through the CSSOM (the CSP forbids inline style attributes). */
function indent(depth) {
  const s = el("span", { class: "indent" });
  s.style.width = `${depth * 22}px`;
  return s;
}

function treeRow(n, depth, parent) {
  const open = S.expanded.has(n.path);
  const st = nodeState(n, outdated());
  const fr = freshnessView(n, outdated());
  const rel = releaseView(n);
  const o = obligationFor(parent, n);
  const toggle = n.children.length
    ? el(
        "button",
        {
          type: "button",
          class: "toggle",
          "aria-expanded": open ? "true" : "false",
          "aria-label": open ? "collapse" : "expand",
          testid: "node-toggle",
          onclick: (e) => {
            e.stopPropagation();
            if (open) S.expanded.delete(n.path);
            else S.expanded.add(n.path);
            S.collapsedOnce = true;
            render();
          },
        },
        open ? "▾" : "▸",
      )
    : el("span", { class: "toggle leaf" }, "");
  return el(
    "div",
    {
      class: `tr node ${S.selected === n.path || (!S.selected && n.path === "") ? "sel" : ""} ${n.freshness !== "LIVE" ? "bad" : ""}`,
      role: "treeitem",
      "aria-selected": S.selected === n.path ? "true" : "false",
      tabindex: "0",
      testid: "node",
      "data-path": n.path,
      "data-freshness": n.freshness,
      "data-state": n.rentalStatus ?? "",
      "data-completeness": n.completeness,
      onclick: () => {
        S.selected = n.path;
        render();
      },
      onkeydown: (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          S.selected = n.path;
          render();
        }
      },
    },
    el(
      "div",
      { class: "name", "data-depth": depth },
      indent(depth),
      toggle,
      el("span", { class: "role" }, n.role ?? "my rental"),
      el("span", { class: "rid muted" }, n.resourceId),
    ),
    el("div", {}, badge(n.kind === "composite" ? "composite" : "provider", n.kind === "composite" ? "accent" : "neutral", "node-kind")),
    el("div", { class: "mono muted ellip", title: n.providerId ?? "", testid: "node-provider" }, providerLabel(n.providerId)),
    el("div", {}, badge(st.label, st.tone, "node-state", st.hint ?? undefined), n.completeness === "PARTIAL" && n.children.length ? badge("PARTIAL", "warn", "node-partial") : null),
    el("div", {}, badge(fr.label, fr.tone, "node-freshness"), n.freshness === "STALE" && n.lastObservedStatus ? el("span", { class: "muted small" }, ` last ${n.lastObservedStatus} ${time(n.observedAt)}`) : ""),
    el(
      "div",
      {},
      rel ? badge(rel.label, rel.tone, "node-releases") : null,
      !rel && o && o.state !== "none" ? badge(o.state === "done" ? "released" : `release ${o.state}`, o.state === "done" ? "ok" : "pending", "node-released") : null,
      !rel && (!o || o.state === "none") ? el("span", { class: "muted" }, "—") : null,
    ),
  );
}

function renderDetail(n, parent) {
  const f = (k, v, testid) => [el("dt", {}, k), el("dd", { testid }, v ?? "—")];
  const st = nodeState(n, outdated());
  const o = obligationFor(parent, n);
  const why =
    n.freshness !== "LIVE"
      ? el(
          "div",
          { class: "callout warn", testid: "detail-why" },
          `Not confirmed now: the provider did not answer${n.reason ? ` (${n.reason})` : ""}. `,
          n.lastObservedStatus ? `Last observed ${n.lastObservedStatus} at ${dateTime(n.observedAt)}. ` : "Nothing was observed. ",
          "This is a stored observation, not current state.",
        )
      : null;
  return el(
    "section",
    { class: "panel", testid: "node-detail" },
    el("div", { class: "panel-h" }, el("h2", {}, `Node: ${n.path || "my rental"}`), badge(st.label, st.tone)),
    why,
    el(
      "dl",
      { class: "kv" },
      f("Resource", n.resourceId),
      f("Provider", n.providerId ? mono(n.providerId) : "—"),
      f("Type", n.kind === "composite" ? "Composite provider (rents other providers)" : "Independent provider"),
      f("Rental status now", n.rentalStatus, "detail-status"),
      f("Freshness", n.reason ? `${n.freshness} (${n.reason})` : freshnessView(n, outdated()).label),
      f("Last observed", n.lastObservedStatus ? `${n.lastObservedStatus} at ${dateTime(n.observedAt)}` : "—"),
      f("Acquisition", `${n.acquisition}${n.declared ? " · declared in manifest" : ""}`),
      n.compositeState ? f("Composite state", n.compositeState) : null,
      f("Payment (category)", n.paymentStatus),
      f("Active since", dateTime(n.activatedAt)),
      f("Exclusive until", dateTime(n.exclusiveUntil)),
      f("Ended", dateTime(n.endedAt)),
      o ? f("Release (by parent)", `${o.state}${o.evidenceRecorded ? " · evidence recorded" : ""}`, "detail-release") : null,
      n.manifestHash ? f("Manifest hash", mono(n.manifestHash)) : null,
    ),
    n.releaseObligations.length
      ? el(
          "table",
          { class: "grid compact", testid: "release-obligations" },
          el("thead", {}, el("tr", {}, ["Release of", "State", "Evidence"].map((h) => el("th", {}, h)))),
          el(
            "tbody",
            {},
            n.releaseObligations.map((x) =>
              el("tr", {}, el("td", {}, x.role ?? "—"), el("td", {}, badge(x.state, x.state === "done" ? "ok" : x.state === "none" ? "neutral" : "pending")), el("td", { class: "muted" }, x.evidenceRecorded ? "recorded" : "not yet")),
            ),
          ),
        )
      : null,
    n.path ? el("p", { class: "muted small" }, "Amounts and transaction ids of nested rentals are not disclosed to the renter.") : null,
  );
}

function paymentSummary() {
  const p = S.data.pay;
  const card = el("section", { class: "panel", testid: "payment-summary" }, el("div", { class: "panel-h" }, el("h2", {}, "Payment"), el("a", { href: `#/rental/${S.focus}/payments`, testid: "open-payments" }, "Evidence →")));
  if (!p?.ok) return card.appendChild(el("span", { class: "err" }, p ? `${p.code}: ${p.message}` : "—")) && card;
  if (!p.data.customer.length) return card.appendChild(el("p", { class: "muted" }, "No payment recorded by this agent for this rental.")) && card;
  for (const c of p.data.customer) {
    const sv = settlementView(c.settlement);
    card.append(el("div", { class: "pay-line" }, badge(sv.label, sv.tone, "settlement"), el("span", { class: "amt" }, formatAmount(c.amount, c.asaId)), el("span", { class: "muted" }, PAYMENT_STATE[c.state] ?? c.state)));
  }
  return card;
}

function renderRefund() {
  const p = S.data.pay;
  const comp = ok(S.data.comp);
  const stage = p?.ok ? p.data.refund.stage : null;
  const rv = refundView(stage, comp?.refund);
  return el(
    "section",
    { class: "panel", testid: "refund" },
    el("div", { class: "panel-h" }, el("h2", {}, "Refund")),
    el("div", {}, badge(rv.label, rv.tone, "refund-stage")),
    stage && comp?.refund?.amount ? el("p", {}, `Owed to this agent: ${comp.refund.amount} base units`) : null,
    el("p", { class: "muted small" }, modeCopy(S.mode).refundNote),
  );
}

// ------------------------------------------------------------------ Payments view
function renderPaymentsView() {
  const p = S.data.pay;
  const comp = ok(S.data.comp);
  const card = el("section", { class: "panel", testid: "payments" }, el("div", { class: "panel-h" }, el("h2", {}, "Payment evidence"), badge(...modeCopy(S.mode).paymentsBadge)));
  if (!p.ok) {
    card.append(el("span", { class: "err" }, `${p.code}: ${p.message}`));
    return card;
  }
  const x = p.data;
  card.append(el("h3", {}, "Payer side — this agent's payment journal"));
  if (!x.customer.length) card.append(el("p", { class: "muted" }, "No payment recorded by this agent for this rental."));
  for (const c of x.customer) card.append(paymentBlock(c, comp, x.provider.payments ?? []));
  card.append(
    el("h3", {}, "Payee side — the provider's record"),
    x.provider.freshness !== "LIVE"
      ? el("p", {}, badge(`UNKNOWN (${x.provider.reason ?? "unavailable"})`, "warn"), " The provider did not answer; its record is not shown.")
      : x.provider.payments.length
        ? el(
            "table",
            { class: "grid" },
            el("thead", {}, el("tr", {}, ["Kind", "Status", "Amount", "Evidence", "Confirmation", "Recorded", "Transaction id"].map((h) => el("th", {}, h)))),
            el(
              "tbody",
              {},
              x.provider.payments.map((q) => {
                const ev = evidenceView(q.evidenceSource);
                return el(
                  "tr",
                  { testid: "provider-payment" },
                  el("td", {}, q.kind),
                  el("td", {}, q.status),
                  el("td", { class: "num" }, formatAmount(q.amount, q.asaId)),
                  el("td", {}, badge(ev.label, ev.tone)),
                  el("td", { class: "muted" }, q.confirmation ?? (q.confirmedRound ? `round ${q.confirmedRound}` : "—")),
                  el("td", { class: "muted num" }, dateTime(q.settledAt)),
                  el("td", {}, explorerLink(q.explorerUrl) && q.evidenceSource === "chain" ? el("a", { href: explorerLink(q.explorerUrl), target: "_blank", rel: "noopener noreferrer", testid: "explorer-link" }, mono(q.txId)) : mono(q.txId)),
                );
              }),
            ),
          )
        : el("p", { class: "muted" }, "No payment on the provider's record."),
    el("p", { class: "muted small", testid: "payments-note" }, x.note),
  );
  return el("div", { class: "cols-2" }, card, el("div", { class: "stack" }, renderRefundDetail(x, comp), renderPolicy(S.data.policy)));
}

function paymentBlock(c, comp, providerPayments = []) {
  const chainRec = providerPayments.find((q) => q.txId === c.txId && q.evidenceSource === "chain") ?? null;
  const link = c.settlement === "testnet" && chainRec ? explorerLink(chainRec.explorerUrl) : null;
  const sv = settlementView(c.settlement);
  const ps = paymentSteps(c);
  const kv = (k, v, testid) => [el("dt", {}, k), el("dd", { testid }, v ?? "—")];
  return el(
    "div",
    { class: "payment", testid: "customer-payment", "data-payment-id": c.paymentId, "data-state": c.state, "data-settlement": c.settlement },
    el("div", { class: "pay-head" }, badge(sv.label, sv.tone, "settlement"), el("span", { class: "amt" }, formatAmount(c.amount, c.asaId)), el("span", { class: "muted" }, c.purpose)),
    el(
      "ol",
      { class: "steps", testid: "payment-steps" },
      ps.steps.map((s) => el("li", { class: s.done ? "done" : "", "data-step": s.key }, el("span", { class: "st-l" }, s.label), el("span", { class: "st-t" }, s.done ? time(s.at) : "—"))),
      ps.terminal ? el("li", { class: `term t-${ps.terminal.tone}`, "data-step": ps.terminal.key }, el("span", { class: "st-l" }, ps.terminal.label), el("span", { class: "st-t" }, time(ps.terminal.at))) : null,
    ),
    el(
      "dl",
      { class: "kv two" },
      kv("Payment ID", mono(c.paymentId, "payment-id")),
      kv("Amount", `${formatAmount(c.amount, c.asaId)} · ${c.amount} base units · ASA ${c.asaId}`, "payment-amount"),
      kv("Payer", "this agent (customer MCP journal)"),
      kv("Payee", `provider of ${comp?.root.resourceId ?? "this rental"} (record below)`),
      kv("Payment mode", S.mode ?? "—"),
      kv("Network", c.network),
      kv("Journal state", PAYMENT_STATE[c.state] ?? c.state, "payment-state"),
      kv("Settlement", sv.detail),
      kv(
        "Evidence source",
        c.settlement === "mock"
          ? "provider confirmed this settlement id on its mock ledger"
          : c.settlement === "testnet"
            ? `provider confirmed on chain${chainRec?.confirmedRound ? ` (round ${chainRec.confirmedRound})` : ""}; txId found on the TestNet indexer by this console`
            : c.settlement === "mock_pending" || c.settlement === "testnet_pending"
              ? "none yet (outcome open or not verified on chain)"
              : "none",
      ),
      kv(
        "Transaction reference",
        c.txId
          ? [
              link ? el("a", { href: link, target: "_blank", rel: "noopener noreferrer", testid: "explorer-link" }, mono(c.txId)) : mono(c.txId),
              el("span", { class: "muted small" }, c.settlement === "testnet" || c.settlement === "testnet_pending" ? modeCopy("TESTNET").txNote : modeCopy("MOCK").txNote),
            ]
          : "—",
      ),
      kv("Submission attempts", String(c.submissionAttempts)),
      c.reason && (c.state === "rejected" || c.state === "unknown") ? kv("Reason", c.reason) : null,
    ),
  );
}

function renderRefundDetail(x, comp) {
  const rv = refundView(x.refund.stage, comp?.refund);
  const stages = [
    ["REFUND_DUE", "Owed — recorded, not sent"],
    ["REFUND_PENDING", "Submitted — not verified"],
    ["REFUNDED", "Refunded — evidence recorded"],
  ];
  return el(
    "section",
    { class: "panel", testid: "refund" },
    el("div", { class: "panel-h" }, el("h2", {}, "Refund")),
    el("div", {}, badge(rv.label, rv.tone, "refund-stage")),
    el(
      "ol",
      { class: "steps refund-steps" },
      stages.map(([k, label]) => el("li", { class: x.refund.stage === k ? "cur" : "", "data-step": k }, el("span", { class: "st-l" }, label))),
    ),
    comp?.refund?.amount ? el("p", {}, `Owed to this agent: ${comp.refund.amount} base units`) : null,
    el("p", { class: "muted small" }, S.mode === "TESTNET" ? modeCopy("TESTNET").refundNote : "The MOCK runtime records refund obligations. It never sends a refund, so REFUNDED cannot occur in this mode."),
  );
}

// ------------------------------------------------------------------ Activity view
function renderActivityView() {
  const ev = timeline({ item: focusItem(), comp: ok(S.data.comp), pay: ok(S.data.pay) });
  return el(
    "section",
    { class: "panel", testid: "timeline" },
    el("div", { class: "panel-h" }, el("h2", {}, "Lifecycle timeline"), el("span", { class: "muted small" }, "Only events with a recorded timestamp. Oldest first.")),
    el(
      "table",
      { class: "grid timeline" },
      el("thead", {}, el("tr", {}, ["Time", "Event", "Subject", "Result", "Source"].map((h) => el("th", {}, h)))),
      el(
        "tbody",
        {},
        ev.length
          ? ev.map((e) =>
              el(
                "tr",
                { testid: "timeline-event", "data-type": e.type, class: `t-row-${e.tone}` },
                el("td", { class: "num muted" }, dateTime(e.at)),
                el("td", {}, el("span", { class: `dot t-${e.tone}` }), e.type),
                el("td", {}, mono(e.subject)),
                el("td", {}, e.result),
                el("td", { class: "muted" }, e.source),
              ),
            )
          : el("tr", {}, el("td", { colspan: 5, class: "muted" }, "No recorded events yet.")),
      ),
    ),
    el("p", { class: "muted small", testid: "timeline-not-recorded" }, `Not recorded by the runtime, so not shown: ${NOT_RECORDED.join("; ")}.`),
  );
}

// ------------------------------------------------------------------ start
document.getElementById("refresh").addEventListener("click", () => refresh());
window.addEventListener("hashchange", () => {
  const r = route();
  if (r.id && r.id !== S.focus) {
    S.focus = r.id; // another rental: never show the previous rental's data under its id
    S.data = null;
  }
  render();
  refresh();
});
setInterval(() => refresh(), POLL_MS);
refresh();
