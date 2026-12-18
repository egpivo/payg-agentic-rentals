// stderr-only logger (stdout carries the MCP protocol). Every line passes through redact(), which
// removes any registered secret value. Callers must still never pass secrets on purpose.
export class Redactor {
  private readonly secrets = new Set<string>();
  add(secret: string) {
    if (secret.length >= 8) this.secrets.add(secret);
  }
  redact(text: string): string {
    let out = text;
    for (const s of this.secrets) if (out.includes(s)) out = out.split(s).join("[redacted]");
    return out;
  }
}

export interface Logger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
}

export function stderrLogger(redactor: Redactor, write: (line: string) => void = (l) => process.stderr.write(l)): Logger {
  const emit = (level: string, event: string, fields?: Record<string, unknown>) =>
    write(`${redactor.redact(JSON.stringify({ at: new Date().toISOString(), level, event, ...fields }))}\n`);
  return { info: (e, f) => emit("info", e, f), warn: (e, f) => emit("warn", e, f) };
}
