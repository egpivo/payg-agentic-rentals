// payg-stub-idp (Task 015 CF-4, design §3.2, D-6(a)): the LOCAL stand-in for the upstream identity
// provider (Auth0 after deploy is authorized). Fixed test users, no network, no account. Never a
// deployable script: it is not in the role layout and has no wrangler file.
//
// - GET /authorize?client_id=payg-mcp&redirect_uri=...&state=...&user=<name>: "signs in" one of the
//   fixed users and redirects back with a one-time code. Without `user`, it shows the user list.
// - RPC `exchange(code, redirectUri)` (payg-mcp's IDP service binding, no URL): returns the
//   validated identity `{ iss, sub }`. Codes are HMAC-signed with STUB_IDP_SECRET (random per run),
//   expire after 120 s, are bound to the redirect URI and are single use within the isolate.

import { WorkerEntrypoint } from "cloudflare:workers";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { installFetchGuard } from "../fetch-guard.ts";
import { requireMaster } from "../secrets.ts";
import { STUB_IDP_ISSUER, STUB_USERS } from "./stub-idp-constants.ts";

installFetchGuard();

const CODE_TTL_SEC = 120;

export interface StubIdpRpc {
  exchange(code: string, redirectUri: string): Promise<{ iss: string; sub: string } | { error: string }>;
}

interface StubIdpEnv {
  STUB_IDP_SECRET: string;
}

const used = new Set<string>();

const htmlEscape = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const mac = (secret: string, payload: string) =>
  createHmac("sha256", requireMaster(secret, "STUB_IDP_SECRET")).update(payload).digest("base64url");

export default class StubIdp extends WorkerEntrypoint<StubIdpEnv> implements StubIdpRpc {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname !== "/authorize" || req.method !== "GET") return new Response("not found", { status: 404 });
    const q = (k: string) => url.searchParams.get(k) ?? "";
    const redirectUri = q("redirect_uri");
    const state = q("state");
    if (q("client_id") !== "payg-mcp" || !/^https:\/\/[^/]+\/callback$/.test(redirectUri) || !state)
      return new Response("invalid sign-in request", { status: 400 });
    const user = q("user");
    if (!(STUB_USERS as readonly string[]).includes(user)) {
      const links = STUB_USERS.map((u) => {
        const next = new URL(url);
        next.searchParams.set("user", u);
        return `<li><a href="${htmlEscape(next.pathname + next.search)}">${htmlEscape(u)}</a></li>`;
      }).join("");
      return new Response(`<!doctype html><meta charset="utf-8"><title>Stub IdP</title><h1>Stub IdP (local only)</h1><ul>${links}</ul>`, {
        headers: { "Content-Type": "text/html; charset=utf-8", "X-Frame-Options": "DENY" },
      });
    }
    const payload = Buffer.from(
      JSON.stringify({
        sub: user,
        aud: redirectUri,
        exp: Math.floor(Date.now() / 1000) + CODE_TTL_SEC,
        n: randomBytes(12).toString("hex"),
      }),
    ).toString("base64url");
    const code = `${payload}.${mac(this.env.STUB_IDP_SECRET, payload)}`;
    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    back.searchParams.set("state", state);
    return new Response(null, { status: 302, headers: { Location: back.toString() } });
  }

  async exchange(code: string, redirectUri: string): Promise<{ iss: string; sub: string } | { error: string }> {
    const [payload, sig] = String(code).split(".");
    if (!payload || !sig) return { error: "invalid_grant" };
    const want = Buffer.from(mac(this.env.STUB_IDP_SECRET, payload));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return { error: "invalid_grant" };
    let c: { sub?: string; aud?: string; exp?: number; n?: string };
    try {
      c = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      return { error: "invalid_grant" };
    }
    if (c.aud !== redirectUri || typeof c.exp !== "number" || c.exp < Math.floor(Date.now() / 1000) || !c.n || used.has(c.n))
      return { error: "invalid_grant" };
    if (!(STUB_USERS as readonly string[]).includes(String(c.sub))) return { error: "invalid_grant" };
    used.add(c.n);
    return { iss: STUB_IDP_ISSUER, sub: String(c.sub) };
  }
}
