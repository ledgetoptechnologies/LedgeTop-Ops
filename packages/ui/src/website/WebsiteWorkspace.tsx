import { useCallback, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { EmptyState, StatusPill } from "../index";
import { Background, BaseEdge, Controls, Handle, MarkerType, Position, ReactFlow,
  type Edge, type EdgeProps, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { createWebsiteReportPreview } from "./website-report-preview";
import { parseWebsiteSnapshot, projectWebsiteGraph, websiteEdgeKinds, type WebsiteEdgeKind, type WebsitePage } from "./website-workspace";
import "./WebsiteWorkspace.css";

const edgeStyle = {
  hierarchy: { label: "Path hierarchy", color: "#a0aec0", dash: "2 5" },
  hyperlink: { label: "Hyperlink", color: "#6de1d0", dash: undefined },
  redirect: { label: "HTTP redirect", color: "#ffc27a", dash: "10 5" },
  canonical: { label: "Canonical", color: "#d0b5ff", dash: "9 4 2 4" },
} satisfies Record<WebsiteEdgeKind, { label: string; color: string; dash?: string }>;
const indexLabel = { indexed: "Indexed", "not-indexed": "Not indexed", unknown: "Unknown" } as const;
const titleCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const fitOptions = { padding: 0.19, maxZoom: 1.08 };
const canvasLabels = { "controls.fitView.ariaLabel": "fit view", "controls.zoomIn.ariaLabel": "zoom in" };
const compactOverviewThreshold = 24;
const overviewColumns = 7;
const depthGroup = (page: WebsitePage) => page.kind === "external" ? 0
  : Math.min(new URL(page.url).pathname.split("/").filter(Boolean).length, 2);

type PageNode = Node<{ page: WebsitePage; active: boolean; select: (id: string, returnFocus: boolean) => void }, "websitePage">;

function PageNodeCard({ data: { page, active, select } }: NodeProps<PageNode>) {
  return <>
    {websiteEdgeKinds.map((kind, i) => <Handle key={`in-${kind}`} type="target" position={Position.Left} id={kind} style={{ top: 17 + i * 14 }} />)}
    <button type="button" className="ww-node nopan" data-website-page={page.id} aria-label={`Inspect ${page.title}`} aria-pressed={active}
      onClick={event => select(page.id, event.detail === 0 && document.activeElement === event.currentTarget)}>
      <span className="ww-node__type">{page.kind === "external" ? "External reference" : page.http ? `HTTP ${page.http.status}` : "HTTP not observed"}</span>
      <strong>{page.title}</strong>
      <small>{page.kind === "external" ? new URL(page.url).hostname : new URL(page.url).pathname}</small>
    </button>
    {websiteEdgeKinds.map((kind, i) => <Handle key={`out-${kind}`} type="source" position={Position.Right} id={kind} style={{ top: 17 + i * 14 }} />)}
  </>;
}

function SelfEdge({ sourceX, sourceY, targetX, targetY, style, markerEnd }: EdgeProps) {
  const above = Math.min(sourceY, targetY) - 86;
  const path = `M ${sourceX} ${sourceY} C ${sourceX + 34} ${sourceY}, ${sourceX + 34} ${above}, ${sourceX} ${above}
    L ${targetX} ${above} C ${targetX - 34} ${above}, ${targetX - 34} ${targetY}, ${targetX} ${targetY}`;
  return <BaseEdge path={path} style={style} markerEnd={markerEnd} />;
}

const nodeTypes = { websitePage: PageNodeCard };
const edgeTypes = { self: SelfEdge };
type ParsedSnapshot = Extract<ReturnType<typeof parseWebsiteSnapshot>, { ok: true }>["snapshot"];
type Projection = ReturnType<typeof projectWebsiteGraph>;

function SiteGraph({ graph, selectedId, select }: { graph: Projection; selectedId?: string; select: (id: string) => void }) {
  const canvas = useRef<HTMLElement>(null);
  const focusRequest = useRef<string | null>(null);
  const canvasKey = graph.pages.map(page => page.id).join(",");
  const selectNode = useCallback((id: string, returnFocus: boolean) => {
    if (id !== selectedId) focusRequest.current = returnFocus ? id : null;
    select(id);
  }, [selectedId, select]);
  useLayoutEffect(() => {
    const id = focusRequest.current;
    focusRequest.current = null;
    if (!id || id !== selectedId) return;
    // The visible-ID key refits on neighborhood changes, replacing the focused button.
    const button = Array.from(canvas.current?.querySelectorAll<HTMLButtonElement>("[data-website-page]") ?? [])
      .find(element => element.dataset.websitePage === id);
    if (button && document.activeElement !== button) button.focus({ preventScroll: true });
  }, [canvasKey, selectedId]);
  const nodes = useMemo(() => {
    const rows = [0, 0, 0];
    const compact = graph.pages.length > compactOverviewThreshold;
    const groupOffsets = [0];
    if (compact) {
      const counts = [0, 0, 0];
      for (const page of graph.pages) counts[depthGroup(page)]!++;
      for (const count of counts.slice(0, -1)) {
        groupOffsets.push(groupOffsets[groupOffsets.length - 1]! + (count ? Math.ceil(count / overviewColumns) * 110 + 24 : 0));
      }
    }
    return graph.pages.map((page): PageNode => {
      const group = depthGroup(page);
      const row = rows[group]!++;
      const position = compact
        ? { x: (row % overviewColumns) * 240, y: groupOffsets[group]! + Math.floor(row / overviewColumns) * 110 }
        : { x: group * 288, y: row * 125 + (group === 0 ? 48 : 0) };
      return { id: page.id, type: "websitePage", position,
        width: 186, height: 82, selected: page.id === selectedId, data: { page, active: page.id === selectedId, select: selectNode } };
    });
  }, [graph.pages, selectedId, selectNode]);
  const edges = useMemo(() => graph.edges.map((edge): Edge => {
    const { kind, source, target } = edge;
    const { color, dash } = edgeStyle[kind];
    const active = selectedId === source || selectedId === target;
    return { id: `${kind}:${source}:${target}`, source, target, sourceHandle: kind, targetHandle: kind,
      type: source === target ? "self" : "default", className: `ww-edge--${kind}`, animated: false,
      markerEnd: { type: MarkerType.ArrowClosed, color }, style: { stroke: color, strokeWidth: active ? 2.6 : 1.8, strokeDasharray: dash } };
  }), [graph.edges, selectedId]);
  return <section ref={canvas} className="ww-canvas" aria-label="Site graph" data-theme="dark">
    <ReactFlow key={canvasKey} nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
      fitView fitViewOptions={fitOptions} minZoom={0.08} maxZoom={2.5} ariaLabelConfig={canvasLabels}
      nodesDraggable={false} nodesConnectable={false} nodesFocusable={false} edgesFocusable={false} edgesReconnectable={false}
      elementsSelectable={false} deleteKeyCode={null} selectionKeyCode={null} multiSelectionKeyCode={null} zoomOnScroll={false}>
      <Background gap={20} size={1.4} color="#435269" />
      <Controls showInteractive={false} fitViewOptions={fitOptions} />
    </ReactFlow>
  </section>;
}

function CheckedAt({ value }: { value: string }) {
  return <time dateTime={value}>{value}</time>;
}

function PageInspector({ page, graph, inspectorRef }: { page?: WebsitePage; graph: Projection; inspectorRef: Ref<HTMLElement> }) {
  const names = new Map(graph.pages.map(item => [item.id, item.title]));
  const relationships = graph.edges.filter(edge => edge.source === page?.id || edge.target === page?.id);
  return <section ref={inspectorRef} className="ww-inspector" aria-label="Page inspector" tabIndex={-1}>
    <p className="ww-kicker">Page inspector</p>
    {!page ? <EmptyState title="Select a page" detail="Choose a graph node or a page in the list to see its evidence and recommendations." /> : <>
      <h2>{page.title}</h2>
      <p className="ww-url">{page.url}</p>
      {page.kind === "external" && <p>External reference · captured relationship only</p>}
      <dl className="ww-evidence">
        <dt>HTTP response</dt><dd>{page.http ? <>HTTP {page.http.status} <CheckedAt value={page.http.checkedAt} /></> : "Not observed"}</dd>
        {page.http?.redirectTarget && <><dt>HTTP redirect target</dt><dd>{page.http.redirectTarget}</dd></>}
        <dt>Search index</dt><dd>{page.index ? <>{indexLabel[page.index.state]} · {page.index.scope} <CheckedAt value={page.index.checkedAt} /></> : "Not observed"}</dd>
        <dt>Canonical target</dt><dd>{page.canonical ? <>{page.canonical.url} <CheckedAt value={page.canonical.checkedAt} /></> : "Not observed"}</dd>
        <dt>Incoming hyperlinks</dt><dd>{graph.links.incoming}</dd>
        <dt>Outgoing hyperlinks</dt><dd>{graph.links.outgoing}</dd>
      </dl>
      <p className="ww-muted">Counts cover unique captured hyperlinks in this snapshot, not all links on the website.</p>
      <h3>Recommendations</h3>
      {page.recommendations.length ? <ul className="ww-recommendations">{page.recommendations.map((rec, i) => <li key={i}>
        <strong>{rec.title}</strong>
        <div className="ww-badges"><StatusPill tone={rec.priority === "high" ? "warning" : "neutral"}>{titleCase(rec.priority)} priority</StatusPill>
          <StatusPill tone={rec.state === "completed" ? "success" : "neutral"}>{titleCase(rec.state)}</StatusPill></div>
        <p><strong>Owner information: </strong>{rec.ownerInput}</p>
      </li>)}</ul> : <p className="ww-muted">No recommendations supplied.</p>}
      <details className="ww-relationships" open>
        <summary>Visible relationships ({relationships.length})</summary>
        {relationships.length ? <ul aria-label="Visible relationships">{relationships.map(edge => <li key={`${edge.kind}:${edge.source}:${edge.target}`}>
          <strong>{edgeStyle[edge.kind].label}</strong> · {edge.checkedAt ? <>Observed <CheckedAt value={edge.checkedAt} /></> : "Inferred from URL paths"}
          <div>{names.get(edge.source)} → {names.get(edge.target)}{edge.kind === "hyperlink" && edge.placement === "global" ? " (global navigation)" : ""}</div>
        </li>)}</ul> : <p className="ww-muted">No captured or inferred relationships match the current filters.</p>}
      </details>
    </>}
  </section>;
}

function SnapshotExplorer({ snapshot }: { snapshot: ParsedSnapshot }) {
  const [selectedId, setSelectedId] = useState<string>();
  const [query, setQuery] = useState("");
  const largeSnapshot = snapshot.pages.length > compactOverviewThreshold;
  const [view, setView] = useState<"graph" | "list">(largeSnapshot ? "list" : "graph");
  const [focused, setFocused] = useState(false);
  const [showGlobal, setShowGlobal] = useState(false);
  const [kinds, setKinds] = useState<readonly WebsiteEdgeKind[]>(websiteEdgeKinds);
  const inspector = useRef<HTMLElement>(null);
  const listFocusRequest = useRef<string | null>(null);
  const select = useCallback((id: string) => setSelectedId(id), []);
  const revealInspector = useCallback(() => {
    const element = inspector.current;
    if (!element) return;
    element.focus({ preventScroll: true });
    element.scrollIntoView({ block: "start" });
  }, []);
  const inspectFromList = (id: string) => {
    if (largeSnapshot) {
      // Reselecting the current row does not cause a new selection commit.
      if (id === selectedId) revealInspector();
      else listFocusRequest.current = id;
    }
    select(id);
  };
  const graph = useMemo(() => projectWebsiteGraph(snapshot, { selectedId, focused, kinds, showGlobal, query }), [snapshot, selectedId, focused, kinds, showGlobal, query]);
  useLayoutEffect(() => {
    const id = listFocusRequest.current;
    listFocusRequest.current = null;
    // A focused list can expand on selection. Reveal against the committed layout.
    if (id !== null && id === selectedId) revealInspector();
  }, [selectedId, revealInspector]);
  const page = snapshot.pages.find(item => item.id === selectedId);
  return <>
    <header className="ww-site">
      <div><h2>{snapshot.site.name}</h2><p className="ww-url">{snapshot.site.origin}</p></div>
      <div><p><strong>Source revision:</strong> {snapshot.sourceRevision}</p><p><strong>Snapshot checked:</strong> <CheckedAt value={snapshot.checkedAt} /></p></div>
    </header>
    {!snapshot.pages.length ? <EmptyState title="No pages in this snapshot" detail="No page observations were supplied for this website." /> : <>
      <div className="ww-toolbar">
        <div role="group" aria-label="Workspace view" className="ww-view">
          <button type="button" aria-pressed={view === "graph"} onClick={() => setView("graph")}>Graph</button>
          <button type="button" aria-pressed={view === "list"} onClick={() => setView("list")}>Page list</button>
        </div>
        <label className="ww-search">Search pages<input type="search" placeholder="Title or URL" value={query} maxLength={200} onChange={e => setQuery(e.target.value)} /></label>
        <label><input type="checkbox" checked={focused} disabled={!page} onChange={e => setFocused(e.target.checked)} /> Focus on selected page</label>
      </div>
      <fieldset className="ww-filter">
        <legend>Relationship filters</legend>
        {websiteEdgeKinds.map(kind => <label key={kind}>
          <input type="checkbox" checked={kinds.includes(kind)} onChange={e => setKinds(e.target.checked ? [...kinds, kind] : kinds.filter(item => item !== kind))} />
          <svg className="ww-swatch" viewBox="0 0 28 6" aria-hidden="true"><path d="M0 3 H28" stroke={edgeStyle[kind].color} strokeWidth="2.5" strokeDasharray={edgeStyle[kind].dash} /></svg>
          {edgeStyle[kind].label}
        </label>)}
        <label><input type="checkbox" checked={showGlobal} onChange={e => setShowGlobal(e.target.checked)} /> Show global navigation links</label>
      </fieldset>
      {largeSnapshot && <p className="ww-muted">Large snapshot: use the page list or search for readable details. Graph Fit shows the overview.</p>}
      <p className="ww-count" role="status">{graph.pages.length} of {snapshot.pages.length} pages · {graph.edges.length} visible relationships. Path hierarchy is inferred; all other edges are captured.
        {graph.focusPaused && <> <strong>Focus paused: search excludes the selected page.</strong></>}
      </p>
      <div className="ww-layout">
        <div className="ww-results">
          {!graph.pages.length ? <EmptyState title="No matching pages" detail="Try another title or URL." /> : view === "graph" ?
            <SiteGraph graph={graph} selectedId={selectedId} select={select} /> : <section className="ww-list" aria-label="Page list">
              <ul>{graph.pages.map(item => <li key={item.id}>
                <button type="button" aria-label={`Inspect ${item.title}`} aria-pressed={item.id === selectedId} onClick={() => inspectFromList(item.id)}>
                  <strong>{item.title}</strong><span>{item.url}</span><small>{item.kind === "external" ? "External reference" : item.index ? indexLabel[item.index.state] : "Index not observed"}</small>
                </button>
              </li>)}</ul>
            </section>}
        </div>
        <PageInspector page={page} graph={graph} inspectorRef={inspector} />
      </div>
    </>}
  </>;
}

/** Staff-only view of supplied observations. The caller must not mount this in a client-facing context. */
export function WebsiteWorkspace({ snapshot }: { snapshot: unknown }) {
  const parsed = useMemo(() => parseWebsiteSnapshot(snapshot), [snapshot]);
  return <section className="ww-workspace" aria-label="Website workspace">
    <header className="ww-header"><p className="ww-kicker">Operations / Website &amp; SEO</p><h1>Website workspace</h1>
      <p>Read-only staff preview · not approval to publish to a client.</p></header>
    {parsed.ok ? <SnapshotExplorer key={`${parsed.snapshot.site.origin}:${parsed.snapshot.sourceRevision}`} snapshot={parsed.snapshot} /> :
      <div className="ww-invalid" role="alert"><strong>Website snapshot unavailable</strong><p>{parsed.error}</p></div>}
  </section>;
}

/** Separate client-safe presentation; never receives the staff graph or its recommendations. */
export function WebsiteMonthlyReportPreview({ publication, portalUrl }: { publication: unknown; portalUrl?: unknown }) {
  const report = useMemo(() => createWebsiteReportPreview(publication, portalUrl), [publication, portalUrl]);
  return <section className="ww-report" aria-label="Monthly website report preview">
    <header><p className="ww-kicker">Calendar month report</p><h2>Monthly website report preview</h2></header>
    {!report ? <p className="ww-muted">No client report preview available</p> : <>
      <p><strong>{report.calendarMonth}</strong> · {report.timezone}</p>
      {report.narrative && <p className="ww-narrative">{report.narrative}</p>}
      {report.metrics.length ? <table>
        <caption>Reported metrics</caption>
        <thead><tr><th scope="col">Metric</th><th scope="col">Value</th><th scope="col">Collected</th></tr></thead>
        <tbody>{report.metrics.map(metric => <tr key={metric.label}><th scope="row">{metric.label}</th><td>{metric.displayValue}</td><td><CheckedAt value={metric.collectedAt} /></td></tr>)}</tbody>
      </table> : <p>Metrics unavailable.</p>}
      <div className="ww-capture">
        <StatusPill>Sending disabled · capture only</StatusPill>
        <p className="ww-muted">No delivery, schedule or recipient activation. This preview does not establish report access.</p>
        <details><summary>Email capture details</summary>
          <p><strong>Subject:</strong> {report.email.subject}</p>
          <h3>Plain text</h3><pre>{report.email.text}</pre>
          <h3>HTML source (escaped)</h3><pre>{report.email.html}</pre>
        </details>
      </div>
    </>}
  </section>;
}
