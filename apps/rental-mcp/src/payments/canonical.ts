import { createHash } from "node:crypto";

/** Deterministic JSON: object keys sorted recursively. Only plain JSON values are accepted. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error("canonicalJson: only safe integers are allowed");
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  throw new Error(`canonicalJson: unsupported value of type ${typeof v}`);
}

export const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");
