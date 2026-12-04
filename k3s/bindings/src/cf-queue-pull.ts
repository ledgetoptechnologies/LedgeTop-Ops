import type { LeasedMessage, QueueSource } from "./queue.ts";

/**
 * Phase 1 source for `ltds-file-events`: R2 event notifications stay on the
 * Cloudflare Queue, and K3s consumes it through the HTTP pull API. Cloudflare
 * keeps max_retries and the DLQ; we ack only after the handler finishes.
 * Enabling a pull consumer replaces the Worker push consumer (cutover step).
 * Gate: confirm the pull/ack response shapes against a staging queue.
 */
export class CloudflarePullSource implements QueueSource {
  base: string; token: string; fetcher: typeof fetch;
  constructor(options: { accountId: string; queueId: string; apiToken: string; fetch?: typeof fetch }) {
    this.base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(options.accountId)}/queues/${encodeURIComponent(options.queueId)}/messages`;
    this.token = options.apiToken;
    this.fetcher = options.fetch ?? fetch;
  }

  async call(path: string, body: unknown): Promise<any> {
    const response = await this.fetcher(`${this.base}/${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json: any = await response.json().catch(() => null);
    if (!response.ok || !json?.success) throw new Error(`queue ${path} failed: HTTP ${response.status}`);
    return json.result;
  }

  async pull(max: number, visibilityMs: number): Promise<LeasedMessage[]> {
    const result = await this.call("pull", { batch_size: max, visibility_timeout_ms: visibilityMs });
    return (result?.messages ?? []).map((m: any) => ({
      id: String(m.id),
      body: decodeBody(m),
      attempts: Number(m.attempts),
      timestamp: new Date(Number(m.timestamp_ms)),
      lease: String(m.lease_id),
    }));
  }

  async settle(acks: LeasedMessage[], retries: Array<{ message: LeasedMessage; delaySeconds: number }>): Promise<void> {
    if (!acks.length && !retries.length) return;
    // An expired lease_id is ignored by Cloudflare, so a stale consumer cannot ack a redelivered message.
    await this.call("ack", {
      acks: acks.map((m) => ({ lease_id: m.lease })),
      retries: retries.map((r) => ({ lease_id: r.message.lease, delay_seconds: r.delaySeconds })),
    });
  }
}

function decodeBody(message: any): unknown {
  const type = message.metadata?.["CF-Content-Type"];
  if (type === "json") return JSON.parse(message.body);
  if (type === "text") return message.body;
  if (type === "bytes") return Uint8Array.from(atob(message.body), (c) => c.charCodeAt(0)).buffer;
  throw new Error(`Unsupported queue content type: ${type}`);
}
