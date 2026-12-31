/**
 * ForceGraph — shared, dependency-free force-directed SVG graph.
 *
 * Extracted from KnowledgeGraph (KgGraph) and CodeExplorer (CircleGraph),
 * which carried near-identical engines. One fixed-iteration force sim
 * (pairwise repulsion + edge springs + centering) followed by wheel-zoom /
 * drag-pan on a viewBox <g> transform. Callers describe nodes/edges
 * declaratively; click-to-pivot goes through onNode (suppressed while
 * dragging so a pan never triggers a pivot).
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';

export interface ForceGraphNode {
  id: string;
  label: string;
  /** Circle radius in SVG units. */
  r: number;
  fill: string;
  /** Circle fill opacity (default 0.85). */
  opacity?: number;
  stroke?: string;
  /** Base stroke width — divided by the zoom factor like edge widths. */
  strokeWidth?: number;
  /** Base label font size (divided by zoom, floored at 7). Default 10. */
  labelSize?: number;
  labelColor?: string;
  /** Gap between circle edge and label baseline. Default 5. */
  labelGap?: number;
  /** When false the node ignores onNode (e.g. the already-focused center). */
  clickable?: boolean;
  /** Hover tooltip (<title>). Defaults to the id. */
  title?: string;
}

export interface ForceGraphEdge {
  from: string;
  to: string;
  /** Optional midpoint label (e.g. KG predicate). */
  label?: string;
  color?: string;
  dashed?: boolean;
  opacity?: number;
  /** Base stroke width — divided by the zoom factor. Default 1. */
  width?: number;
}

/** Tuning knobs for the layout sim — both former engines differed slightly. */
export interface ForceLayoutParams {
  /** Repulsion strength factor (× W·H / n). */
  kRepFactor: number;
  kSpring: number;
  /** Spring rest length factor (× min(W,H) / √n). */
  springLenFactor: number;
  /** Pull-to-center strength. */
  center: number;
  /** Initial ring radius factor (× min(W,H)). */
  initialRadius: number;
}

export const DEFAULT_LAYOUT: ForceLayoutParams = {
  kRepFactor: 0.9,
  kSpring: 0.025,
  springLenFactor: 1.25,
  center: 0.0025,
  initialRadius: 0.32,
};

export function forceLayout(
  nodes: Array<{ id: string }>,
  edges: Array<{ from: string; to: string }>,
  W: number,
  H: number,
  params: ForceLayoutParams = DEFAULT_LAYOUT,
): Array<{ x: number; y: number }> {
  const n = nodes.length;
  const idx = new Map(nodes.map((nd, i) => [nd.id, i]));
  const pos = nodes.map((_, i) => {
    const a = (i / Math.max(1, n)) * Math.PI * 2;
    return {
      x: W / 2 + Math.cos(a) * Math.min(W, H) * params.initialRadius,
      y: H / 2 + Math.sin(a) * Math.min(W, H) * params.initialRadius,
      vx: 0,
      vy: 0,
    };
  });
  const E = edges
    .map((e) => [idx.get(e.from), idx.get(e.to)] as [number | undefined, number | undefined])
    .filter(([a, b]) => a != null && b != null) as Array<[number, number]>;
  const ITER = 160;
  const kRep = ((W * H) / Math.max(1, n)) * params.kRepFactor;
  const springLen = (Math.min(W, H) / Math.sqrt(Math.max(2, n))) * params.springLenFactor;
  const damp = 0.85;
  for (let it = 0; it < ITER; it++) {
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const dx = pos[i].x - pos[j].x, dy = pos[i].y - pos[j].y;
        const d2 = dx * dx + dy * dy + 0.01;
        const d = Math.sqrt(d2);
        const f = kRep / d2;
        const fx = (f * dx) / d, fy = (f * dy) / d;
        pos[i].vx += fx; pos[i].vy += fy; pos[j].vx -= fx; pos[j].vy -= fy;
      }
    }
    for (const [a, b] of E) {
      const dx = pos[b].x - pos[a].x, dy = pos[b].y - pos[a].y;
      const d = Math.sqrt(dx * dx + dy * dy) + 0.01;
      const f = params.kSpring * (d - springLen);
      const fx = (f * dx) / d, fy = (f * dy) / d;
      pos[a].vx += fx; pos[a].vy += fy; pos[b].vx -= fx; pos[b].vy -= fy;
    }
    for (let i = 0; i < n; i++) {
      pos[i].vx += (W / 2 - pos[i].x) * params.center;
      pos[i].vy += (H / 2 - pos[i].y) * params.center;
      pos[i].vx *= damp; pos[i].vy *= damp;
      pos[i].x += pos[i].vx; pos[i].y += pos[i].vy;
    }
  }
  return pos.map((p) => ({ x: p.x, y: p.y }));
}

/** Scale the layout so that every node and its label stay inside the frame. */
function fit(points: Array<{ x: number; y: number }>, W: number, H: number): Array<{ x: number; y: number }> {
  if (points.length === 0) return points;
  const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
  const x0 = Math.min(...xs), y0 = Math.min(...ys);
  const w = Math.max(...xs) - x0, h = Math.max(...ys) - y0;
  const padX = Math.min(60, W * 0.14), padTop = 44, padBottom = 28;
  return points.map((p) => ({
    x: w < 1 ? W / 2 : padX + ((p.x - x0) / w) * (W - 2 * padX),
    y: h < 1 ? H / 2 : padTop + ((p.y - y0) / h) * (H - padTop - padBottom),
  }));
}

/** Movement (in CSS px) before a press counts as a pan rather than a click.
 *  Below this the pointer is never captured, so the click still reaches the
 *  node handler. */
const DRAG_SLOP = 4;

export default function ForceGraph({
  nodes,
  edges,
  onNode,
  resetKey,
  layout = DEFAULT_LAYOUT,
  width = 760,
  height = 520,
}: {
  nodes: ForceGraphNode[];
  edges: ForceGraphEdge[];
  onNode?: (id: string) => void;
  /** View (zoom/pan) resets whenever this changes. */
  resetKey?: unknown;
  layout?: ForceLayoutParams;
  width?: number;
  height?: number;
}) {
  // The frame has the width of its panel, so a label keeps its size on a phone.
  const box = useRef<HTMLDivElement | null>(null);
  const [W, setW] = useState(width);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const watch = new ResizeObserver(([entry]) => { const w = Math.round(entry.contentRect.width); if (w > 0) setW(w); });
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const H = Math.min(height, Math.max(320, Math.round(W * 0.8)));
  const pos = useMemo(() => fit(forceLayout(nodes, edges, W, H, layout), W, H), [nodes, edges, W, H, layout]);
  const idx = useMemo(() => new Map(nodes.map((n, i) => [n.id, i])), [nodes]);
  const [view, setView] = useState({ k: 1, x: 0, y: 0 });
  const svgRef = useRef<SVGSVGElement | null>(null);
  const drag = useRef<{ mx: number; my: number; vx: number; vy: number; moved: boolean; id: number } | null>(null);
  const [grabbing, setGrabbing] = useState(false);
  useEffect(() => { setView({ k: 1, x: 0, y: 0 }); }, [resetKey]);

  const toSvg = (cx: number, cy: number) => {
    const r = svgRef.current!.getBoundingClientRect();
    return { x: (cx - r.left) * (W / r.width), y: (cy - r.top) * (H / r.height) };
  };
  const onWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const m = toSvg(e.clientX, e.clientY);
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    setView((v) => {
      const k = Math.min(9, Math.max(0.4, v.k * factor));
      return { k, x: m.x - (m.x - v.x) * (k / v.k), y: m.y - (m.y - v.y) * (k / v.k) };
    });
  };
  // Pointer, not mouse, events: the same handlers then drive finger drag on a
  // phone. Paired with `touch-action: pan-y` below, a horizontal drag pans the
  // graph while a vertical swipe still scrolls the page.
  const onDown = (e: React.PointerEvent) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return; // left button only
    // Capture is NOT taken here. Capturing on pointerdown retargets the
    // following `click` to the capture element, so it never reaches the per-node
    // <g onClick>, and clicking a node silently did nothing in both the
    // knowledge graph and the code map. Capture is taken on the first move past
    // DRAG_SLOP instead, so a plain click never captures at all.
    drag.current = { mx: e.clientX, my: e.clientY, vx: view.x, vy: view.y, moved: false, id: e.pointerId };
    setGrabbing(true);
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const r = svgRef.current!.getBoundingClientRect();
    if (!d.moved) {
      if (Math.hypot(e.clientX - d.mx, e.clientY - d.my) < DRAG_SLOP) return;
      d.moved = true;
      // Now it is genuinely a drag: capture so it survives leaving the element,
      // and so the browser suppresses the click that would otherwise land on
      // whatever node happens to be under the finger at the end.
      try { e.currentTarget.setPointerCapture(d.id); } catch { /* not fatal */ }
    }
    const dx = (e.clientX - d.mx) * (W / r.width);
    const dy = (e.clientY - d.my) * (H / r.height);
    setView((v) => ({ ...v, x: d.vx + dx, y: d.vy + dy }));
  };
  const onUp = () => { drag.current = null; setGrabbing(false); };
  // The browser claims a vertical swipe mid-gesture (touch-action: pan-y) after
  // one move has already panned the graph. Put the view back so scrolling past
  // the graph does not leave it nudged.
  const onCancel = () => {
    const d = drag.current;
    if (d?.moved) setView((v) => ({ ...v, x: d.vx, y: d.vy }));
    onUp();
  };

  return (
    <div ref={box} className="cr-graph">
      <div className="cr-graph-ctl">
        <button type="button" aria-label="Zoom in" onClick={() => setView((v) => ({ ...v, k: Math.min(9, v.k * 1.3) }))}>+</button>
        <button type="button" aria-label="Zoom out" onClick={() => setView((v) => ({ ...v, k: Math.max(0.4, v.k / 1.3) }))}>−</button>
        <button type="button" onClick={() => setView({ k: 1, x: 0, y: 0 })}>Reset</button>
      </div>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        width="100%"
        preserveAspectRatio="xMidYMid meet"
        /* aspectRatio + height:auto, NOT a fixed height: with a fixed 520px box
         * the viewBox scales to the narrow width and letterboxes ~283px of dead
         * space on a phone. maxHeight keeps the desktop size unchanged. */
        style={{ maxWidth: '100%', width: '100%', height: 'auto', aspectRatio: `${W} / ${H}`, maxHeight: H, background: 'var(--cr-ink-1)', borderRadius: 'var(--cr-radius-sm)', cursor: grabbing ? 'grabbing' : 'grab', touchAction: 'pan-y', userSelect: 'none' }}
        onWheel={onWheel} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onCancel} onPointerLeave={onUp}
      >
        <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
          {edges.map((e, i) => {
            const a = idx.get(e.from), b = idx.get(e.to);
            if (a == null || b == null) return null;
            const mx = (pos[a].x + pos[b].x) / 2, my = (pos[a].y + pos[b].y) / 2;
            return (
              <g key={i}>
                <line
                  x1={pos[a].x} y1={pos[a].y} x2={pos[b].x} y2={pos[b].y}
                  stroke={e.color || 'var(--cr-fg-3)'}
                  strokeWidth={(e.width ?? 1) / view.k}
                  opacity={e.opacity ?? 0.4}
                  strokeDasharray={e.dashed ? '4 3' : undefined}
                />
                {e.label && (
                  <text x={mx} y={my} textAnchor="middle" fontSize={12 / view.k} fill="var(--cr-fg-3)" style={{ pointerEvents: 'none' }}>
                    {e.label}
                  </text>
                )}
              </g>
            );
          })}
          {nodes.map((n, i) => {
            const clickable = !!onNode && n.clickable !== false;
            return (
              <g key={n.id} style={{ cursor: clickable ? 'pointer' : 'default' }} onClick={() => { if (!drag.current && clickable) onNode!(n.id); }}>
                <circle
                  cx={pos[i].x} cy={pos[i].y} r={n.r}
                  fill={n.fill}
                  stroke={n.stroke}
                  strokeWidth={n.stroke ? (n.strokeWidth ?? 1.2) / view.k : undefined}
                  opacity={n.opacity ?? 0.85}
                >
                  <title>{n.title ?? n.id}</title>
                </circle>
                <text
                  x={pos[i].x}
                  y={pos[i].y - n.r - (n.labelGap ?? 5)}
                  textAnchor="middle"
                  fontSize={(n.labelSize ?? 13) / view.k}
                  fill={n.labelColor || 'var(--cr-fg-2)'}
                  style={{ fontWeight: 550, pointerEvents: 'none' }}
                >
                  {n.label}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
}
