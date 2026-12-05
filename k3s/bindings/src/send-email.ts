/**
 * Replacement for Ops `NOTIFICATION_EMAIL` (send_email binding). Today that
 * binding relays through Cloudflare Email Service (Email Sending) from the
 * onboarded ledgetopdroneservices.com domain. Off Workers, the same provider,
 * sender, SPF and DKIM are kept through its REST API:
 * POST /accounts/{account}/email/sending/send, token scope "Email Sending Write".
 *
 * Same contract as the binding: send() resolves on acceptance and throws on
 * anything else. mailer.ts already maps a throw to NotificationMailDeliveryUncertain
 * and keeps its outbox claims, because the API has no idempotency key and a
 * timeout or 5xx can hide an accepted send. No exactly-once claim is made.
 */
export interface StructuredEmail {
  to: string | string[];
  from: string | { email: string; name?: string };
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string | { email: string; name?: string };
  cc?: string | string[];
  bcc?: string | string[];
  headers?: Record<string, string>;
}

export class EmailSendError extends Error {
  status: number; code: number | null;
  constructor(status: number, code: number | null) {
    super(`Email Sending rejected the message: HTTP ${status}${code === null ? "" : ` code ${code}`}`);
    this.name = "EmailSendError"; this.status = status; this.code = code;
  }
}

const address = (value: string | { email: string; name?: string }) =>
  typeof value === "string" ? value : { address: value.email, ...(value.name ? { name: value.name } : {}) };
const list = (value: string | string[] | undefined) => (value === undefined ? undefined : Array.isArray(value) ? value : [value]);

export class EmailServiceRestSender {
  url: string; token: string; fetcher: typeof fetch; allowedSenders: Set<string>;
  constructor(options: { accountId: string; apiToken: string; allowedSenders: string[]; fetch?: typeof fetch }) {
    this.url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(options.accountId)}/email/sending/send`;
    this.token = options.apiToken;
    this.fetcher = options.fetch ?? fetch;
    this.allowedSenders = new Set(options.allowedSenders.map((s) => s.toLowerCase()));
  }

  async send(message: StructuredEmail): Promise<{ messageId: string }> {
    if (typeof message !== "object" || !message || "raw" in message) throw new TypeError("Only the structured send() form is supported");
    const from = typeof message.from === "string" ? message.from : message.from.email;
    // Mirrors wrangler `allowed_sender_addresses`.
    if (!this.allowedSenders.has(from.toLowerCase())) throw new Error("Sender address is not allowed for this binding");
    const body = {
      from: address(message.from),
      to: list(message.to),
      cc: list(message.cc),
      bcc: list(message.bcc),
      reply_to: message.replyTo === undefined ? undefined : address(message.replyTo),
      subject: message.subject,
      text: message.text,
      html: message.html,
      headers: message.headers,
    };
    const response = await this.fetcher(this.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json: any = await response.json().catch(() => null);
    if (!response.ok || !json?.success) throw new EmailSendError(response.status, json?.errors?.[0]?.code ?? null);
    return { messageId: String(json.result?.message_id ?? "") };
  }
}
