// Audit trail for injected input. Cueing a session is the privileged, dangerous
// operation, so every attempt — success or failure — is recorded.

export interface AuditEntry {
  at: string;
  surfaceID: string;
  text: string;
  submit: boolean;
  ok: boolean;
  error?: string;
}

export interface AuditSink {
  record(entry: AuditEntry): void;
}

/** Default sink: keep entries in memory (inspectable) and echo to stderr. */
export class MemoryAuditLog implements AuditSink {
  readonly entries: AuditEntry[] = [];

  constructor(private readonly echo = true) {}

  record(entry: AuditEntry): void {
    this.entries.push(entry);
    if (this.echo) {
      const status = entry.ok ? "ok" : `FAIL(${entry.error ?? "?"})`;
      console.error(
        `[audit] ${entry.at} input→${entry.surfaceID} submit=${entry.submit} ${status}: ${JSON.stringify(entry.text)}`,
      );
    }
  }
}
