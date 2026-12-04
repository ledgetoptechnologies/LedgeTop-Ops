/**
 * `STREAM` binding replacement. Ops and Client call only
 * `env.STREAM.video(uid).generateToken()`; uploads, polling and TUS already go
 * through the Stream REST API with STREAM_API_TOKEN. Stream itself stays on
 * Cloudflare; this only changes how the token is minted.
 */
export function streamBinding(options: { accountId: string; apiToken: string; fetch?: typeof fetch }) {
  const fetcher = options.fetch ?? fetch;
  return {
    video(uid: string) {
      return {
        async generateToken(): Promise<string> {
          const response = await fetcher(
            `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(options.accountId)}/stream/${encodeURIComponent(uid)}/token`,
            { method: "POST", headers: { Authorization: `Bearer ${options.apiToken}`, "Content-Type": "application/json" }, body: "{}" },
          );
          const json: any = await response.json().catch(() => null);
          if (!response.ok || !json?.success || typeof json.result?.token !== "string") throw new Error(`Stream token request failed: HTTP ${response.status}`);
          return json.result.token;
        },
      };
    },
  };
}
