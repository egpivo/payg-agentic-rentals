// Path rules shared by the router and the role scripts (Task 015 CF-2, design §2.2): introspection is
// RPC only, so no `/internal/...` path is ever served over HTTP. The check decodes percent-escapes
// first, because Hono matches on the decoded path (`/%69nternal/introspect` would reach the route).

export function isInternalPath(rest: string): boolean {
  let p = rest;
  for (let i = 0; i < 3 && p.includes("%"); i++) {
    try {
      p = decodeURIComponent(p);
    } catch {
      return true; // undecodable: refuse
    }
  }
  return /^\/+internal(\/|$)/i.test(p);
}

export const notFound = () => Response.json({ error: "NOT_FOUND" }, { status: 404 });
