import { useLayoutEffect, useRef, useState } from "react";
import { Card } from "@ltds/ui";
import { WebsiteMonthlyReportPreview, WebsiteWorkspace } from "@ltds/ui/website-workspace";
import { parseWebsiteSnapshot } from "@ltds/ui/website-workspace/model";
import { createWebsiteReportPreview } from "@ltds/ui/website-workspace/report-preview";
import type { ClientRootNamespace, ClientSummary } from "./ClientDirectory";
import "./ClientWebsitePreview.css";

type WebsiteRoute = { sourceId?: string; rootNamespace?: ClientRootNamespace; kind: ClientSummary["route_kind"]; publicId: string };
type LoadedRoot = Pick<ClientSummary, "source_id" | "root_namespace" | "kind" | "route_kind" | "public_id">;

export function websitePreviewScope(route: WebsiteRoute, client: LoadedRoot, contextVersion: unknown) {
  if (!route.sourceId?.trim() || !route.rootNamespace || !route.publicId.trim() || typeof contextVersion !== "string" || !contextVersion.trim()
    || client.source_id !== route.sourceId || client.root_namespace !== route.rootNamespace || client.public_id !== route.publicId
    || client.route_kind !== route.kind || client.kind !== (route.kind === "organizations" ? "organization" : "standalone_client")) return null;
  return JSON.stringify([client.source_id, client.root_namespace, client.kind, client.public_id, contextVersion]);
}

const maxBytes = 1024 * 1024;
const descriptions = { snapshot: "dated website snapshot", report: "monthly report" } as const;
type Kind = keyof typeof descriptions;
type Result = { status: "ready"; value: unknown } | { status: "error"; message: string };
type FileState = Result | { status: "idle" } | { status: "loading" };

export async function readWebsitePreviewFile(kind: Kind, file: Pick<File, "size" | "text">, live: () => boolean): Promise<Result | null> {
  if (!live()) return null;
  if (file.size > maxBytes) return { status: "error", message: "Choose a JSON file no larger than 1 MiB." };
  let text: string;
  try { text = await file.text(); } catch {
    return live() ? { status: "error", message: "Could not read the selected file." } : null;
  }
  if (!live()) return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch {
    return { status: "error", message: "The selected file is not valid JSON." };
  }
  if (kind === "snapshot") {
    const parsed = parseWebsiteSnapshot(value);
    if (!parsed.ok) return { status: "error", message: parsed.error };
  } else if (!createWebsiteReportPreview(value)) {
    return { status: "error", message: "Choose a valid client-published report for a full calendar month." };
  }
  return { status: "ready", value };
}

function useLocalWebsiteFile(kind: Kind, signal: AbortSignal) {
  const [state, setState] = useState<FileState>({ status: "idle" });
  const sequence = useRef(0);
  useLayoutEffect(() => {
    const clear = () => { sequence.current++; setState({ status: "idle" }); };
    signal.addEventListener("abort", clear);
    if (signal.aborted) clear();
    return () => { signal.removeEventListener("abort", clear); sequence.current++; };
  }, [signal]);
  const select = async (file?: File) => {
    const current = ++sequence.current;
    const live = () => current === sequence.current && !signal.aborted;
    if (!live()) return;
    if (!file) { setState({ status: "idle" }); return; }
    setState({ status: "loading" });
    const result = await readWebsitePreviewFile(kind, file, live);
    if (result && live()) setState(result);
  };
  return { state, select };
}

function FileStatus({ kind, state }: { kind: Kind; state: FileState }) {
  if (state.status === "loading") return <p role="status">Reading {descriptions[kind]}…</p>;
  if (state.status === "error") return <p role="alert">{state.message}</p>;
  return null;
}

export function ClientWebsitePreview({ contextSignal, onRefresh }: { contextSignal: AbortSignal; onRefresh: () => void }) {
  const snapshot = useLocalWebsiteFile("snapshot", contextSignal);
  const report = useLocalWebsiteFile("report", contextSignal);
  if (contextSignal.aborted) return null;
  return <section className="client-website-preview" aria-label="Local website preview">
    <Card title="Local website preview" action={<button type="button" className="button-ghost" onClick={onRefresh}>Refresh client workspace</button>}>
      <p><strong>Staff only.</strong> Files stay in this browser view. The website is unverified against the selected client. Choose only reviewed public observations, not a live scan or a grant of access.</p>
      <p>The optional report is checked for shape only, not editorial approval, publication currency or recipient rights.</p>
      <div className="client-website-preview__files">
        <div><label>Dated snapshot JSON<input type="file" accept=".json,application/json" onChange={event => void snapshot.select(event.currentTarget.files?.[0])} /></label>
          <FileStatus kind="snapshot" state={snapshot.state} /></div>
        <div><label>Monthly report JSON <small>(optional)</small><input type="file" accept=".json,application/json" onChange={event => void report.select(event.currentTarget.files?.[0])} /></label>
          <FileStatus kind="report" state={report.state} /></div>
      </div>
      {snapshot.state.status === "ready" && <WebsiteWorkspace snapshot={snapshot.state.value} />}
      {report.state.status === "ready" && <WebsiteMonthlyReportPreview publication={report.state.value} />}
    </Card>
  </section>;
}
