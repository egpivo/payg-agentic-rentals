// Test-build-only egress probe (Task 015 CF-2, design §5.1 "Network isolation test"): every Workers
// entry answers GET /__test/egress by attempting an outbound fetch to a public URL and reporting the
// refusal. When __PAYG_TEST_BUILD__ is false the probe is a constant `null` and the probing code is
// tree-shaken out of the bundle (the bundle scan test checks that the route string is absent).

async function probe(req: Request): Promise<Response | null> {
  if (new URL(req.url).pathname !== "/__test/egress") return null;
  try {
    const r = await fetch("https://example.com/");
    return Response.json({ refused: false, status: r.status });
  } catch (e) {
    return Response.json({ refused: true, code: (e as { code?: string }).code ?? null, message: String((e as Error).message) });
  }
}

export const egressProbe: (req: Request) => Promise<Response | null> = __PAYG_TEST_BUILD__ ? probe : async () => null;
