import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";

import { encryptCloudSecret } from "../src/worker/cloud-transfer/grants";
import { requestCloudCancellation } from "../src/worker/cloud-transfer/repository";
import type { CloudTransferEnv } from "../src/worker/cloud-transfer/types";
import { runCloudTransferJob } from "../src/worker/cloud-transfer/workflow";

vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: class {} }));
vi.mock("../src/worker/workflow", () => ({ snapshot: vi.fn() }));

it.each(["job cancellation", "share version change", "in-flight finish"])(
  "settles a cloud copy after %s",
  async (change) => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, active INTEGER);
        CREATE TABLE shares (id TEXT PRIMARY KEY, project_id TEXT, share_version INTEGER, revoked_at TEXT, expires_at TEXT);
        INSERT INTO projects VALUES ('project', 1);
        INSERT INTO shares VALUES ('share', 'project', 7, NULL, NULL);`);
      db.exec(readFileSync(new URL("../migrations/0094_cloud_transfers.sql", import.meta.url), "utf8"));
      const secret = "synthetic-cloud-transfer-token-secret-at-least-32";
      const credential = await encryptCloudSecret({ accessToken: "synthetic" }, secret, "authorization:auth:dropbox");
      db.prepare(`INSERT INTO cloud_transfer_authorizations
        (id,share_id,share_version,provider,credential_ciphertext,credential_iv,key_id,expires_at)
        VALUES ('auth','share',7,'dropbox',?,?,'v1','2099-01-01')`).run(credential.ciphertext, credential.iv);
      db.exec(`INSERT INTO cloud_transfer_jobs
        (id,share_id,share_version,authorization_id,provider,selection_json,destination_json,status,file_count,total_bytes,expires_at)
        VALUES ('job','share',7,'auth','dropbox','{}','{"path":"/Delivery"}','running',1,4,'2099-01-01');
        INSERT INTO cloud_transfer_items
        (id,job_id,ordinal,source_key,relative_path,source_etag,source_size,destination_path,status,source_grant_hash)
        VALUES ('item','job',0,'source','file.bin','etag',4,'file.bin','queued','synthetic-grant');`);
      const session = {
        prepare: (sql: string) => ({
          bind: (...values: Array<string | number | null>) => ({
            first: async () => db.prepare(sql).get(...values) ?? null,
            all: async () => ({ results: db.prepare(sql).all(...values) }),
            run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...values).changes) } }),
          }),
        }),
      };
      const env = {
        DELIVERY_DB: {
          withSession: () => session,
          batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
            for (const statement of statements) await statement.run();
          },
        },
        CLOUD_TRANSFER_TOKEN_SECRET: secret,
        DATA_BUCKET: { get: async () => {
          if (change === "job cancellation") {
            expect(await requestCloudCancellation(env, "job", "share", 7)).toBe(true);
          }
          if (change === "share version change") db.exec("UPDATE shares SET share_version=8 WHERE id='share'");
          return { body: new ReadableStream(), arrayBuffer: async () => new Uint8Array(4).buffer };
        } },
      } as unknown as CloudTransferEnv;
      const requests: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const operation = String(input).split("/").at(-1)!;
        requests.push(operation);
        if (operation === "start") return Response.json({ session_id: "synthetic-session" });
        if (operation === "append_v2") return new Response(null);
        if (operation === "finish") {
          expect(await requestCloudCancellation(env, "job", "share", 7)).toBe(true);
          return Response.json({ id: "synthetic-file" });
        }
        throw new Error("Unexpected synthetic provider operation");
      }));
      const sleep = vi.fn();
      const step = { do: async (_name: string, run: () => Promise<unknown>) => run(), sleep };
      await runCloudTransferJob(env, "job", step as unknown as Parameters<typeof runCloudTransferJob>[2]);

      const completed = change === "in-flight finish";
      expect(requests).toEqual(completed ? ["start", "append_v2", "finish"] : ["start"]);
      expect(sleep).not.toHaveBeenCalled();
      expect(db.prepare("SELECT * FROM cloud_transfer_jobs WHERE id='job'").get()).toMatchObject({
        status: "cancelled", failed_files: 0, succeeded_files: completed ? 1 : 0, processed_files: 1,
      });
      expect(db.prepare("SELECT * FROM cloud_transfer_items WHERE id='item'").get()).toMatchObject({
        status: completed ? "completed" : "cancelled", attempts: 1, upload_state_ciphertext: null,
        source_grant_hash: null, provider_file_id: completed ? "synthetic-file" : null,
      });
      expect(db.prepare("SELECT credential_ciphertext FROM cloud_transfer_authorizations WHERE id='auth'").get())
        .toMatchObject({ credential_ciphertext: "" });
    } finally {
      vi.unstubAllGlobals();
      db.close();
    }
  },
);
