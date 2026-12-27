// Task 015 CF-6a (B-2): a local stand-in for the cloudflared ingress rule of the CF-6 plan (§3.2),
// to check the dashboard's Host and Origin rules under the planned ingress WITHOUT Cloudflare.
//
// It listens on 127.0.0.1 (ephemeral port) and forwards each request to the dashboard origin the
// way the planned ingress does: the browser's Host (payg.egpivo.dev) is replaced by
// `httpHostHeader` (127.0.0.1:8790 in the plan; `null` = no rewrite, to show why it is needed),
// and the headers Cloudflare adds are attached (Cf-Connecting-Ip, X-Forwarded-For/Proto, Cf-Ray,
// Cf-Access-Jwt-Assertion and the CF_Authorization cookie, with dummy values). The method, path,
// query and every other header are passed unchanged. Loopback only; no network, no Cloudflare.
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";

export interface TunnelEmulator {
  url: string;
  close(): Promise<void>;
}

export async function startTunnelEmulator(opts: { originPort: number; httpHostHeader: string | null }): Promise<TunnelEmulator> {
  const server = createServer((req, res) => {
    const headers = { ...req.headers };
    if (opts.httpHostHeader !== null) headers.host = opts.httpHostHeader;
    Object.assign(headers, {
      "cf-connecting-ip": "203.0.113.7",
      "x-forwarded-for": "203.0.113.7",
      "x-forwarded-proto": "https",
      "cf-ray": "0000000000000000-EMU",
      "cf-access-jwt-assertion": "emulated.not-a-real.jwt",
      cookie: [req.headers.cookie, "CF_Authorization=emulated"].filter(Boolean).join("; "),
    });
    const up = request({ host: "127.0.0.1", port: opts.originPort, method: req.method, path: req.url, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("error", () => {
      res.writeHead(502);
      res.end("origin unreachable");
    });
    req.pipe(up);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** A raw request with explicit Host / Origin (fetch cannot set Host). */
export function rawRequest(
  url: string,
  opts: { method?: string; path: string; headers?: Record<string, string> },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const r = request(
      { host: u.hostname, port: Number(u.port), method: opts.method ?? "GET", path: opts.path, headers: opts.headers ?? {} },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    r.on("error", reject);
    r.end();
  });
}
