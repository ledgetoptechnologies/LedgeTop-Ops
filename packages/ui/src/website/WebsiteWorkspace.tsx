import { useCallback, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { EmptyState, StatusPill } from "../index";
import { Background, BaseEdge, Controls, Handle, MarkerType, Position, ReactFlow,
  type Edge, type EdgeProps, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { createWebsiteReportPreview } from "./website-report-preview";
import { parseWebsiteSnapshot, projectWebsiteGraph, websiteEdgeKinds, websitePageName, websiteSections, type WebsiteEdgeKind, type WebsitePage } from "./website-workspace";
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
const connectionKinds = ["hyperlink", "redirect", "canonical"] as const;
const inspectName = (page: WebsitePage) => `Inspect ${page.title}`;
const cardWidth = 178, cardHeight = 90, columnPitch = 218, rowPitch = 110;
const hierarchyPortY = 17;
type Sections = ReturnType<typeof websiteSections>;
type OpenSection = (id?: string) => void;

type PageNode = Node<{ page: WebsitePage; active: boolean; outside: boolean; count: number;
  select: (id: string, returnFocus: boolean) => void; openSection: OpenSection }, "websitePage">;

function SectionButton({ page, count, openSection, containing = false }: {
  page: WebsitePage; count: number; openSection: OpenSection; containing?: boolean;
}) {
  return <button type="button" className="ww-section-action nopan"
    aria-label={`${containing ? "Open containing section" : "Open section"}: ${websitePageName(page)}`}
    aria-description={containing ? undefined : `${count} immediate ${count === 1 ? "child" : "children"}`}
    title={page.url} onClick={() => openSection(page.id)}>
    {containing ? "Open containing section" : <>Open section <span>· {count} {count === 1 ? "child" : "children"}</span></>}
  </button>;
}

function PageNodeCard({ data: { page, active, outside, count, select, openSection } }: NodeProps<PageNode>) {
  const label = websitePageName(page);
  const name = page.title.toLowerCase().includes(label.toLowerCase()) ? inspectName(page) : `${inspectName(page)} (${label})`;
  return <>
    {websiteEdgeKinds.map((kind, i) => <Handle key={`in-${kind}`} type="target" position={Position.Left} id={kind} style={{ top: hierarchyPortY + i * 14 }} />)}
    <div className="ww-card" data-selected={active}>
      <button type="button" className="ww-node nopan" data-website-page={page.id} aria-label={name} aria-pressed={active}
        aria-description={`${outside ? "Outside section. " : ""}${page.url}`}
        title={`${page.title}\n${page.url}`} onClick={event => select(page.id, event.detail === 0 && document.activeElement === event.currentTarget)}>
        <strong>{label}</strong>
        <span className="ww-node__type">{outside && "Outside section · "}{page.kind === "external" ? "External" : page.http ? `HTTP ${page.http.status}` : "HTTP not observed"}</span>
        {page.kind === "external" && <small>{new URL(page.url).hostname}</small>}
      </button>
      {count > 0 && <SectionButton page={page} count={count} openSection={openSection} />}
    </div>
    {websiteEdgeKinds.map((kind, i) => <Handle key={`out-${kind}`} type="source" position={Position.Right} id={kind} style={{ top: hierarchyPortY + i * 14 }} />)}
  </>;
}

function SelfEdge({ sourceX, sourceY, targetX, targetY, style, markerEnd }: EdgeProps) {
  const above = Math.min(sourceY, targetY) - 86;
  const path = `M ${sourceX} ${sourceY} C ${sourceX + 34} ${sourceY}, ${sourceX + 34} ${above}, ${sourceX} ${above}
    L ${targetX} ${above} C ${targetX - 34} ${above}, ${targetX - 34} ${targetY}, ${targetX} ${targetY}`;
  return <BaseEdge path={path} style={style} markerEnd={markerEnd} />;
}

function WrappedHierarchyEdge({ sourceX, sourceY, targetX, targetY, style }: EdgeProps) {
  // Inferred edges are a star from the scope anchor. Branch from its shared
  // spine; farther columns use the lane above the row and the target's gutter.
  const gutter = (columnPitch - cardWidth) / 2;
  const spine = sourceX + gutter;
  const lane = targetY - hierarchyPortY - (rowPitch - cardHeight) / 2;
  const path = targetX - sourceX < columnPitch
    ? `M ${sourceX} ${sourceY} H ${spine} V ${targetY} H ${targetX}`
    : `M ${sourceX} ${sourceY} H ${spine} V ${lane} H ${targetX - gutter} V ${targetY} H ${targetX}`;
  return <BaseEdge path={path} style={style} />;
}

const nodeTypes = { websitePage: PageNodeCard };
const edgeTypes = { self: SelfEdge, wrappedHierarchy: WrappedHierarchyEdge };
type ParsedSnapshot = Extract<ReturnType<typeof parseWebsiteSnapshot>, { ok: true }>["snapshot"];
type Projection = ReturnType<typeof projectWebsiteGraph>;

function SiteGraph({ graph, sections, selectedId, select, openSection }: {
  graph: Projection; sections: Sections; selectedId?: string; select: (id: string) => void; openSection: OpenSection;
}) {
  const canvas = useRef<HTMLElement>(null);
  const focusRequest = useRef<string | null>(null);
  const wrappedHierarchy = graph.pages.length > 6;
  const canvasKey = `${graph.anchor ?? ""}:${graph.pages.map(page => page.id).join(",")}`;
  const selectNode = useCallback((id: string, returnFocus: boolean) => {
    if (id !== selectedId) focusRequest.current = returnFocus ? id : null;
    select(id);
  }, [selectedId, select]);
  useLayoutEffect(() => {
    const id = focusRequest.current;
    focusRequest.current = null;
    if (!id || id !== selectedId) return;
    // Refitting after a projection change can replace the focused button.
    const button = Array.from(canvas.current?.querySelectorAll<HTMLButtonElement>("[data-website-page]") ?? [])
      .find(element => element.dataset.websitePage === id);
    if (button && document.activeElement !== button) button.focus({ preventScroll: true });
  }, [canvasKey, selectedId]);
  const nodes = useMemo(() => {
    const local = graph.pages.filter(page => graph.scope.has(page.id));
    const outside = graph.pages.filter(page => !graph.scope.has(page.id));
    const anchor = local.find(page => page.id === graph.anchor);
    const peers = local.filter(page => page !== anchor);
    const columns = graph.pages.length > compactOverviewThreshold ? 7 : graph.pages.length > 12 ? 3 : !anchor || wrappedHierarchy ? 2 : 1;
    const grid = (i: number, left: number, top = 0) => ({ x: left + (i % columns) * columnPitch, y: top + Math.floor(i / columns) * rowPitch });
    const left = anchor ? 238 : 0;
    const makeNode = (page: WebsitePage, position: { x: number; y: number }, outside: boolean): PageNode => {
      const count = page.id === graph.anchor || page.id === sections.home ? 0 : sections.children.get(page.id)?.length ?? 0;
      return { id: page.id, type: "websitePage", position,
        width: cardWidth, height: cardHeight, selected: page.id === selectedId,
        data: { page, active: page.id === selectedId, outside, count, select: selectNode, openSection } };
    };
    const peerRows = Math.ceil(peers.length / columns);
    return [
      ...(anchor ? [makeNode(anchor, { x: 0, y: Math.max(0, peerRows - 1) * rowPitch / 2 }, false)] : []),
      ...peers.map((page, i) => makeNode(page, grid(i, left), false)),
      ...outside.map((page, i) => makeNode(page, grid(i, left, Math.max(anchor ? 1 : 0, peerRows) * rowPitch + (local.length ? 22 : 0)), true)),
    ];
  }, [graph, sections, selectedId, selectNode, openSection, wrappedHierarchy]);
  const edges = useMemo(() => graph.edges.map((edge): Edge => {
    const { kind, source, target } = edge;
    const { color, dash } = edgeStyle[kind];
    const active = selectedId === source || selectedId === target;
    return { id: `${kind}:${source}:${target}`, source, target, sourceHandle: kind, targetHandle: kind,
      type: source === target ? "self" : kind === "hierarchy" && wrappedHierarchy ? "wrappedHierarchy" : "default",
      className: `ww-edge--${kind}`, animated: false,
      markerEnd: kind === "hierarchy" ? undefined : { type: MarkerType.ArrowClosed, color },
      style: { stroke: color, strokeWidth: active ? 2.6 : 1.8, strokeDasharray: dash } };
  }), [graph.edges, selectedId, wrappedHierarchy]);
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

function PageInspector({ page, graph, sections, inspectorRef, inspect }: {
  page?: WebsitePage; graph: Projection; sections: Sections; inspectorRef: Ref<HTMLElement>; inspect: (id: string) => void;
}) {
  const { relationships } = graph;
  const inspectTarget = (url: string) => {
    const target = sections.byUrl.get(url);
    return target && target.id !== page?.id ? <button type="button" className="ww-section-action"
      onClick={() => inspect(target.id)}>{inspectName(target)}</button> : null;
  };
  return <section ref={inspectorRef} className="ww-inspector" aria-label="Page inspector" tabIndex={-1}>
    <p className="ww-kicker">Page inspector</p>
    {!page ? <EmptyState title="Select a page" detail="Choose a graph node or a page in the list to see its evidence and recommendations." /> : <>
      <h2>{page.title}</h2>
      <p className="ww-url">{page.url}</p>
      {page.kind === "external" && <p>External reference · captured relationship only</p>}
      <h3>Recommendations</h3>
      {page.recommendations.length ? <ul className="ww-recommendations">{page.recommendations.map((rec, i) => <li key={i}>
        <strong>{rec.title}</strong>
        <div className="ww-badges"><StatusPill tone={rec.priority === "high" ? "warning" : "neutral"}>{titleCase(rec.priority)} priority</StatusPill>
          <StatusPill tone={rec.state === "completed" ? "success" : "neutral"}>{titleCase(rec.state)}</StatusPill></div>
        <p><strong>Owner information: </strong>{rec.ownerInput}</p>
      </li>)}</ul> : <p className="ww-muted">No recommendations supplied.</p>}
      <p className="ww-status-summary">{page.http ? `HTTP ${page.http.status}` : "HTTP not observed"} · {page.index ? indexLabel[page.index.state] : "Index not observed"}</p>
      <div key={page.id}>
        <details className="ww-relationships">
          <summary>Technical evidence</summary>
          <dl className="ww-evidence">
            <dt>HTTP response</dt><dd>{page.http ? <>HTTP {page.http.status} <CheckedAt value={page.http.checkedAt} /></> : "Not observed"}</dd>
            {page.http?.redirectTarget && <><dt>HTTP redirect target</dt><dd>{page.http.redirectTarget}{inspectTarget(page.http.redirectTarget)}</dd></>}
            <dt>Search index</dt><dd>{page.index ? <>{indexLabel[page.index.state]} · {page.index.scope} <CheckedAt value={page.index.checkedAt} /></> : "Not observed"}</dd>
            <dt>Canonical target</dt><dd>{page.canonical ? <>{page.canonical.url}{page.canonical.url === page.url && " (self)"} <CheckedAt value={page.canonical.checkedAt} />{inspectTarget(page.canonical.url)}</> : "Not observed"}</dd>
            <dt>Incoming hyperlinks</dt><dd>{graph.links.incoming}</dd>
            <dt>Outgoing hyperlinks</dt><dd>{graph.links.outgoing}</dd>
          </dl>
          <p className="ww-muted">Counts cover unique captured hyperlinks in this snapshot, not all links on the website.</p>
        </details>
        <details className="ww-relationships">
          <summary>Relationships ({relationships.length})</summary>
          {relationships.length ? <ul aria-label="Page relationships">{relationships.map(edge => {
            const source = sections.byId.get(edge.source)!;
            const target = sections.byId.get(edge.target)!;
            const other = edge.source === page.id ? target : source;
            return <li key={`${edge.kind}:${edge.source}:${edge.target}`}>
              <strong>{edgeStyle[edge.kind].label}</strong> · {edge.checkedAt ? <>Observed <CheckedAt value={edge.checkedAt} /></> : "Inferred from URL paths"}
              <div>{source.title} → {target.title}{edge.kind === "hyperlink" && edge.placement === "global" ? " (global navigation)" : ""}</div>
              {other !== page && <><span className="ww-muted">{other.url}</span>{inspectTarget(other.url)}</>}
            </li>;
          })}</ul> : <p className="ww-muted">No captured or inferred relationships for this page.</p>}
        </details>
      </div>
    </>}
  </section>;
}

function SnapshotExplorer({ snapshot }: { snapshot: ParsedSnapshot }) {
  const sections = useMemo(() => websiteSections(snapshot), [snapshot]);
  const [sectionId, setSectionId] = useState<string>();
  const [selectedId, setSelectedId] = useState<string>();
  const [query, setQuery] = useState("");
  const largeSnapshot = snapshot.pages.length > compactOverviewThreshold;
  const [view, setView] = useState<"graph" | "list">(largeSnapshot ? "list" : "graph");
  const [focused, setFocused] = useState(false);
  const [showGlobal, setShowGlobal] = useState(false);
  const [kinds, setKinds] = useState<readonly WebsiteEdgeKind[]>([]);
  const focusActive = focused && kinds.length > 0;
  const inspector = useRef<HTMLElement>(null);
  const currentCrumb = useRef<HTMLSpanElement>(null);
  const sectionFocusRequest = useRef(false);
  const listFocusRequest = useRef<string | null>(null);
  const select = useCallback((id: string) => setSelectedId(id), []);
  const revealInspector = useCallback(() => {
    const element = inspector.current;
    if (!element) return;
    element.scrollTop = 0;
    element.focus({ preventScroll: true });
    element.scrollIntoView({ block: "start", behavior: "instant" });
  }, []);
  const inspectFromList = (id: string) => {
    // Reselecting the current row does not cause a new selection commit.
    if (id === selectedId) revealInspector();
    else listFocusRequest.current = id;
    select(id);
  };
  const openSection = useCallback<OpenSection>((id) => {
    sectionFocusRequest.current = true;
    setSectionId(id);
    setSelectedId(undefined);
    setFocused(false);
    setQuery("");
  }, []);
  const graph = useMemo(() => projectWebsiteGraph(snapshot, { sectionId, selectedId, focused: focusActive, kinds, showGlobal, query }, sections),
    [snapshot, sectionId, selectedId, focusActive, kinds, showGlobal, query, sections]);
  useLayoutEffect(() => {
    const id = listFocusRequest.current;
    listFocusRequest.current = null;
    // A focused list can expand on selection. Reveal against the committed layout.
    if (id !== null && id === selectedId) revealInspector();
  }, [selectedId, revealInspector]);
  useLayoutEffect(() => {
    if (!sectionFocusRequest.current) return;
    sectionFocusRequest.current = false;
    currentCrumb.current?.focus();
  }, [sectionId, query]);
  const page = selectedId ? sections.byId.get(selectedId) : undefined;
  const crumbs = [];
  for (let id = sectionId; id; id = sections.containingSection(id)) crumbs.unshift(sections.byId.get(id)!);
  const activeSearch = !!query.trim();
  const listView = activeSearch || view === "list";
  const selectionOutsideResults = activeSearch && page && !graph.pages.includes(page);
  return <>
    <header className="ww-site">
      <div><h2>{snapshot.site.name}</h2><p className="ww-url">{snapshot.site.origin}</p></div>
      <div><p><strong>Source revision:</strong> {snapshot.sourceRevision}</p><p><strong>Snapshot checked:</strong> <CheckedAt value={snapshot.checkedAt} /></p></div>
    </header>
    {!snapshot.pages.length ? <EmptyState title="No pages in this snapshot" detail="No page observations were supplied for this website." /> : <>
      <nav className="ww-breadcrumbs" aria-label="Website breadcrumbs">
        {sectionId ? <button type="button" onClick={() => openSection()}>Website overview</button>
          : <span ref={currentCrumb} tabIndex={-1} aria-current="location">Website overview</span>}
        {crumbs.map(item => <div key={item.id}><span aria-hidden="true">/</span>{item.id === sectionId
          ? <span ref={currentCrumb} tabIndex={-1} aria-current="location" title={item.url}>{websitePageName(item)}</span>
          : <button type="button" title={item.url} onClick={() => openSection(item.id)}>{websitePageName(item)}</button>}</div>)}
      </nav>
      <div className="ww-toolbar">
        <div role="group" aria-label="Workspace view" className="ww-view">
          <button type="button" disabled={activeSearch} aria-pressed={!listView} onClick={() => setView("graph")}>Graph</button>
          <button type="button" aria-pressed={listView} onClick={() => setView("list")}>Page list</button>
        </div>
        <label className="ww-search">Search pages<input type="search" placeholder="Search entire snapshot" value={query} maxLength={200} onChange={e => setQuery(e.target.value)} /></label>
      </div>
      <details className="ww-connections">
        <summary>Connections</summary>
        <fieldset className="ww-filter" disabled={activeSearch}>
          <legend>Captured overlays for the selected page</legend>
          {connectionKinds.map(kind => <label key={kind}>
            <input type="checkbox" checked={kinds.includes(kind)} onChange={e => {
              const next = e.target.checked ? [...kinds, kind] : kinds.filter(item => item !== kind);
              setKinds(next);
              if (!next.length) setFocused(false);
            }} />
            <svg className="ww-swatch" viewBox="0 0 28 6" aria-hidden="true"><path d="M0 3 H28" stroke={edgeStyle[kind].color} strokeWidth="2.5" strokeDasharray={edgeStyle[kind].dash} /></svg>
            {edgeStyle[kind].label}
          </label>)}
          <label><input type="checkbox" checked={showGlobal} disabled={!kinds.includes("hyperlink")} onChange={e => setShowGlobal(e.target.checked)} /> Show global navigation links</label>
          <label><input type="checkbox" checked={focused} disabled={!page || !kinds.length} onChange={e => setFocused(e.target.checked)} /> Focus on selected page</label>
        </fieldset>
        <p className="ww-muted">{activeSearch ? "Overlays are paused during search." : !page ? "Select a page to see its captured connections."
          : !kinds.length ? "Captured overlays are off." : graph.overlayCount ? `${graph.overlayCount} selected-page connections; additional endpoints are marked Outside section.`
            : "No captured edges match these overlays. Self-canonical targets stay in the inspector."}</p>
      </details>
      {largeSnapshot && <p className="ww-muted">Large snapshot: use the page list or search for readable details. Graph Fit shows the overview.</p>}
      <p className="ww-count" role="status">{graph.pages.length} of {snapshot.pages.length} pages · {activeSearch ? "Search across the snapshot." : `${graph.edges.length} visible relationships.`} Path hierarchy is inferred, not navigation evidence.
        {graph.focusPaused && <> <strong>Focus paused while searching the snapshot.</strong></>}
        {selectionOutsideResults && <> The inspector retains the previous selection, which is outside these search results.</>}
      </p>
      <div className="ww-layout">
        <div className="ww-results">
          {!graph.pages.length ? <EmptyState title="No matching pages" detail="Try another title or URL." /> : !listView ?
            <SiteGraph graph={graph} sections={sections} selectedId={selectedId} select={select} openSection={openSection} /> : <section className="ww-list" aria-label="Page list">
              <ul>{graph.pages.map(item => {
                const count = item.id === graph.anchor || item.id === sections.home ? 0 : sections.children.get(item.id)?.length ?? 0;
                const parentId = sections.containingSection(item.id);
                const parent = parentId ? sections.byId.get(parentId) : undefined;
                return <li key={item.id}>
                  <button type="button" className="ww-list-inspect" aria-label={inspectName(item)} aria-pressed={item.id === selectedId} onClick={() => inspectFromList(item.id)}>
                    <strong>{item.title}</strong><span>{item.url}</span>
                    <small>{!activeSearch && !graph.scope.has(item.id) && "Outside section · "}
                      {item.kind === "external" ? "External reference" : parent ? `Section: ${websitePageName(parent)}` : "Website overview"}</small>
                  </button>
                  {count > 0 && <SectionButton page={item} count={count} openSection={openSection} />}
                  {activeSearch && parent && <SectionButton page={parent} count={0} openSection={openSection} containing />}
                  {activeSearch && !parent && item.kind === "page" && sectionId && <button type="button" className="ww-section-action" onClick={() => openSection()}>Open website overview</button>}
                </li>;
              })}</ul>
            </section>}
        </div>
        <PageInspector page={page} graph={graph} sections={sections} inspectorRef={inspector} inspect={inspectFromList} />
      </div>
    </>}
  </>;
}

/** Staff-only view of supplied observations. The caller must not mount this in a client-facing context. */
export function WebsiteWorkspace({ snapshot }: { snapshot: unknown }) {
  const parsed = useMemo(() => parseWebsiteSnapshot(snapshot), [snapshot]);
  return <section className="ww-workspace" aria-label="Website workspace">
    <header className="ww-header"><p className="ww-kicker">Operations / Website &amp; SEO</p><h1>Website workspace</h1>
      <p>Recorded observations · read-only staff preview · not approval to publish to a client.</p></header>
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
