import type { PointerRelationship } from "../../execution/models/executionTypes";
import { getStatusDash, type ConnectionRect } from "./connectorRouting";

export const ROUTE_PALETTE = [
  "var(--color-accent)",
  "var(--color-active)",
  "#a78bfa", // violet
  "#34d399", // emerald
  "#f472b6", // pink
  "#38bdf8", // sky
  "#f59e0b", // amber
  "#fb7185", // rose
  "#2dd4bf", // teal
  "#c084fc", // purple
  "#a3e635", // lime
  "#60a5fa", // blue
];

export const ADJACENT_FORWARD_OFFSET = 28;
export const ADJACENT_REVERSE_OFFSET = 44;
export const OUTER_BASE_OFFSET = 66;
export const LANE_BASE_OFFSET = 28;
export const LANE_STEP = 16;
export const SELF_LOOP_BASE_OFFSET = 32;
export const SELF_LOOP_STEP = 18;
export const INTERVAL_MARGIN = 6;
export const STROKE_ARROW_PAD = 10;

export type ConnectionCategory =
  | "self-loop"
  | "forward-horizontal"
  | "backward-horizontal"
  | "vertical-down"
  | "vertical-up"
  | "null";

export interface PointerConnectionIntent {
  id: string;
  pointerId: string;
  sourceId: string;
  targetId: string;
  sourceRect: ConnectionRect;
  targetRect: ConnectionRect | null;
  sourceAnchorX?: number;
  sourceAnchorY: number;
  status: PointerRelationship["status"];
  label: string;
}

export interface PlannedPointerRoute {
  id: string;
  pointerId: string;
  sourceId: string;
  targetId: string;
  category: ConnectionCategory;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  pathD: string;
  color: string;
  dash: string | undefined;
  label: string;
  laneIndex: number;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface GlobalRoutePlan {
  routes: PlannedPointerRoute[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

/**
 * Allocates stable, distinct colours by pointer identity.
 * Same pointerId always receives the same colour across steps/reassignments.
 */
export function allocatePointerColors(
  pointerIds: string[],
  existingMap?: Map<string, string>,
): Map<string, string> {
  const map = new Map<string, string>(existingMap);
  const used = new Set<string>(map.values());

  for (const id of pointerIds) {
    if (map.has(id)) continue;
    const unused = ROUTE_PALETTE.find((c) => !used.has(c));
    if (unused) {
      map.set(id, unused);
      used.add(unused);
    } else {
      let hash = 0;
      for (let i = 0; i < id.length; i++) {
        hash = (hash * 31 + id.charCodeAt(i)) & 0xffffffff;
      }
      map.set(id, ROUTE_PALETTE[Math.abs(hash) % ROUTE_PALETTE.length]);
    }
  }
  return map;
}

export function resolveSemanticColor(
  pointerId: string,
  status: PointerRelationship["status"],
  colorMap: Map<string, string>,
): string {
  if (status === "null") return "var(--color-fg-muted)";
  if (status === "freed" || status === "invalid") return "var(--color-danger)";
  return colorMap.get(pointerId) ?? ROUTE_PALETTE[0];
}

/** Exact analytical extrema for a 1D cubic Bézier curve P0..P3 */
function cubicBezierExtrema1D(p0: number, p1: number, p2: number, p3: number): [number, number] {
  let min = Math.min(p0, p3);
  let max = Math.max(p0, p3);

  const a = -3 * p0 + 9 * p1 - 9 * p2 + 3 * p3;
  const b = 6 * p0 - 12 * p1 + 6 * p2;
  const c = 3 * p1 - 3 * p0;

  const evalAt = (t: number) => {
    if (t <= 0 || t >= 1) return;
    const mt = 1 - t;
    const v = mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3;
    if (v < min) min = v;
    if (v > max) max = v;
  };

  if (Math.abs(a) < 1e-6) {
    if (Math.abs(b) > 1e-6) evalAt(-c / b);
  } else {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const sqrtD = Math.sqrt(disc);
      evalAt((-b + sqrtD) / (2 * a));
      evalAt((-b - sqrtD) / (2 * a));
    }
  }
  return [min, max];
}

/** Exact bounding box for a cubic Bézier segment including stroke/arrowhead padding */
export function computeCubicBounds(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
): { minX: number; minY: number; maxX: number; maxY: number } {
  const [minX, maxX] = cubicBezierExtrema1D(x0, x1, x2, x3);
  const [minY, maxY] = cubicBezierExtrema1D(y0, y1, y2, y3);
  return {
    minX: minX - STROKE_ARROW_PAD,
    minY: minY - STROKE_ARROW_PAD,
    maxX: maxX + STROKE_ARROW_PAD,
    maxY: maxY + STROKE_ARROW_PAD,
  };
}

function intervalsOverlap(aMin: number, aMax: number, bMin: number, bMax: number, margin = INTERVAL_MARGIN): boolean {
  return aMin <= bMax + margin && bMin <= aMax + margin;
}

function classifyCategory(intent: PointerConnectionIntent): ConnectionCategory {
  if (intent.status === "null" || !intent.targetRect) return "null";
  const s = intent.sourceRect;
  const t = intent.targetRect;
  if (intent.sourceId === intent.targetId || (s.x === t.x && s.y === t.y && s.w === t.w && s.h === t.h)) {
    return "self-loop";
  }
  if (t.x >= s.x + s.w) return "forward-horizontal";
  if (t.x + t.w <= s.x) return "backward-horizontal";
  return t.y >= s.y ? "vertical-down" : "vertical-up";
}

/**
 * Two-stage global route planner:
 * Stage A: Collect all connection intents + allocate stable pointer colours.
 * Stage B: Spread target anchors & allocate non-conflicting routing lanes globally
 * using interval collision detection, then compute exact Bézier bounds.
 */
export function planPointerRoutes(
  intents: PointerConnectionIntent[],
  allCards: ConnectionRect[],
  nullRect: ConnectionRect | null,
  existingColorMap?: Map<string, string>,
): GlobalRoutePlan {
  const colorMap = allocatePointerColors(
    intents.map((i) => i.pointerId),
    existingColorMap,
  );

  // Group null intents to spread their y2 arrival points along nullRect's left edge
  const nullIntents = intents.filter((i) => classifyCategory(i) === "null");
  nullIntents.sort((a, b) => a.sourceAnchorY - b.sourceAnchorY || a.id.localeCompare(b.id));
  const nullAnchorMap = new Map<string, { y2: number; idx: number }>();
  if (nullRect && nullIntents.length > 0) {
    const pad = Math.min(4, nullRect.h * 0.15);
    const usableH = Math.max(4, nullRect.h - pad * 2);
    nullIntents.forEach((intent, idx) => {
      const y2 =
        nullIntents.length === 1
          ? nullRect.y + nullRect.h / 2
          : nullRect.y + pad + ((idx + 0.5) / nullIntents.length) * usableH;
      nullAnchorMap.set(intent.id, { y2, idx });
    });
  }

  // Group non-self-loop, non-null intents by targetId to spread incoming target anchors
  const incomingGroups = new Map<string, PointerConnectionIntent[]>();
  for (const intent of intents) {
    const cat = classifyCategory(intent);
    if (cat === "null" || cat === "self-loop") continue;
    const list = incomingGroups.get(intent.targetId) ?? [];
    list.push(intent);
    incomingGroups.set(intent.targetId, list);
  }

  const targetAnchorYMap = new Map<string, number>();
  for (const [, group] of incomingGroups) {
    group.sort((a, b) => a.sourceAnchorY - b.sourceAnchorY || a.id.localeCompare(b.id));
    const tRect = group[0].targetRect!;
    const pad = Math.min(10, tRect.h * 0.2);
    const usableH = Math.max(4, tRect.h - pad * 2);
    group.forEach((intent, idx) => {
      const y =
        group.length === 1
          ? tRect.y + tRect.h / 2
          : tRect.y + pad + ((idx + 0.5) / group.length) * usableH;
      targetAnchorYMap.set(intent.id, y);
    });
  }

  // Map each card rect to its vertical index in same-column order
  const sortedCards = [...allCards].sort((a, b) => a.y - b.y || a.x - b.x);
  const cardIndexOf = (rect: ConnectionRect): number => {
    const idx = sortedCards.findIndex(
      (c) => c === rect || (c.x === rect.x && c.y === rect.y && c.w === rect.w && c.h === rect.h),
    );
    return idx;
  };

  // Occupied lane intervals:
  // outerVerticalLanes[laneIdx] = array of [minY, maxY] intervals for long-distance (|diff| > 1) connections
  const outerVerticalLanes: Array<Array<[number, number]>> = [];
  // parallelAdjacentCounts tracks multiple edges between the same adjacent pair (src->tgt)
  const parallelAdjacentCounts = new Map<string, number>();
  // horizontalBottomLanes[laneIdx] = array of [minX, maxX] intervals below cards
  const horizontalBottomLanes: Array<Array<[number, number]>> = [];
  // selfLoopLanes[laneIdx] = array of [minY, maxY] intervals
  const selfLoopLanes: Array<Array<[number, number]>> = [];

  const allocateOuterVerticalLane = (yA: number, yB: number): number => {
    const minY = Math.min(yA, yB);
    const maxY = Math.max(yA, yB);
    for (let k = 0; k < 64; k++) {
      const lane = outerVerticalLanes[k] ?? [];
      if (!lane.some(([a, b]) => intervalsOverlap(minY, maxY, a, b))) {
        lane.push([minY, maxY]);
        outerVerticalLanes[k] = lane;
        return k;
      }
    }
    return outerVerticalLanes.length;
  };

  const allocateHorizontalBottomLane = (xA: number, xB: number): number => {
    const minX = Math.min(xA, xB);
    const maxX = Math.max(xA, xB);
    for (let k = 0; k < 64; k++) {
      const lane = horizontalBottomLanes[k] ?? [];
      if (!lane.some(([a, b]) => intervalsOverlap(minX, maxX, a, b))) {
        lane.push([minX, maxX]);
        horizontalBottomLanes[k] = lane;
        return k;
      }
    }
    return horizontalBottomLanes.length;
  };

  const allocateSelfLoopLane = (yCenter: number): number => {
    const minY = yCenter - 22;
    const maxY = yCenter + 22;
    for (let k = 0; k < 64; k++) {
      const lane = selfLoopLanes[k] ?? [];
      if (!lane.some(([a, b]) => intervalsOverlap(minY, maxY, a, b))) {
        lane.push([minY, maxY]);
        selfLoopLanes[k] = lane;
        return k;
      }
    }
    return selfLoopLanes.length;
  };

  const routes: PlannedPointerRoute[] = [];
  let globalMinX = Infinity;
  let globalMinY = Infinity;
  let globalMaxX = -Infinity;
  let globalMaxY = -Infinity;

  const mergeBounds = (b: { minX: number; minY: number; maxX: number; maxY: number }) => {
    globalMinX = Math.min(globalMinX, b.minX);
    globalMinY = Math.min(globalMinY, b.minY);
    globalMaxX = Math.max(globalMaxX, b.maxX);
    globalMaxY = Math.max(globalMaxY, b.maxY);
  };

  for (const intent of intents) {
    const cat = classifyCategory(intent);
    const color = resolveSemanticColor(intent.pointerId, intent.status, colorMap);
    const dash = getStatusDash(intent.status);
    const s = intent.sourceRect;
    const x1 = intent.sourceAnchorX ?? s.x + s.w;
    const y1 = intent.sourceAnchorY;

    if (cat === "null") {
      const x2 = nullRect ? nullRect.x : x1 + 60;
      const nullInfo = nullAnchorMap.get(intent.id);
      const y2 = nullInfo ? nullInfo.y2 : nullRect ? nullRect.y + nullRect.h / 2 : y1;
      const laneIdx = nullInfo?.idx ?? 0;
      const dx1 = Math.max(32, Math.abs(x2 - x1) * (0.35 + (laneIdx % 3) * 0.1));
      const dx2 = Math.max(32, Math.abs(x2 - x1) * (0.45 - (laneIdx % 3) * 0.08));
      const pathD = `M ${x1} ${y1} C ${x1 + dx1} ${y1}, ${x2 - dx2} ${y2}, ${x2} ${y2}`;
      const bounds = computeCubicBounds(x1, y1, x1 + dx1, y1, x2 - dx2, y2, x2, y2);
      mergeBounds(bounds);
      routes.push({
        id: intent.id,
        pointerId: intent.pointerId,
        sourceId: intent.sourceId,
        targetId: "NULL",
        category: cat,
        x1,
        y1,
        x2,
        y2,
        pathD,
        color,
        dash,
        label: intent.label,
        laneIndex: laneIdx,
        bounds,
      });
      continue;
    }

    const t = intent.targetRect!;

    if (cat === "self-loop") {
      const lane = allocateSelfLoopLane(y1);
      const r = (SELF_LOOP_BASE_OFFSET + lane * SELF_LOOP_STEP) * 0.75;
      const sy1 = Math.max(s.y + 4, y1 - 6);
      const sy2 = Math.min(s.y + s.h - 4, y1 + 6);
      const cx1 = x1 + r;
      const cy1 = sy1 - 18;
      const cx2 = x1 + r;
      const cy2 = sy2 + 18;
      const pathD = `M ${x1} ${sy1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x1} ${sy2}`;
      const bounds = computeCubicBounds(x1, sy1, cx1, cy1, cx2, cy2, x1, sy2);
      mergeBounds(bounds);
      routes.push({
        id: intent.id,
        pointerId: intent.pointerId,
        sourceId: intent.sourceId,
        targetId: intent.targetId,
        category: cat,
        x1,
        y1: sy1,
        x2: x1,
        y2: sy2,
        pathD,
        color,
        dash,
        label: intent.label,
        laneIndex: lane,
        bounds,
      });
      continue;
    }

    if (cat === "forward-horizontal") {
      const x2 = t.x;
      const y2 = targetAnchorYMap.get(intent.id) ?? t.y + t.h / 2;
      const dx = Math.max(36, Math.abs(x2 - x1) * 0.4);
      const pathD =
        Math.abs(y2 - y1) < 2
          ? `M ${x1} ${y1} L ${x2} ${y2}`
          : `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      const bounds = computeCubicBounds(x1, y1, x1 + dx, y1, x2 - dx, y2, x2, y2);
      mergeBounds(bounds);
      routes.push({
        id: intent.id,
        pointerId: intent.pointerId,
        sourceId: intent.sourceId,
        targetId: intent.targetId,
        category: cat,
        x1,
        y1,
        x2,
        y2,
        pathD,
        color,
        dash,
        label: intent.label,
        laneIndex: 0,
        bounds,
      });
      continue;
    }

    if (cat === "backward-horizontal") {
      const x2 = t.x;
      const y2 = targetAnchorYMap.get(intent.id) ?? t.y + t.h / 2;
      const lane = allocateHorizontalBottomLane(x1, x2);
      const maxCardBottom = allCards.reduce(
        (m, c) =>
          intervalsOverlap(c.x, c.x + c.w, Math.min(x1, x2), Math.max(x1, x2), 0)
            ? Math.max(m, c.y + c.h)
            : m,
        Math.max(s.y + s.h, t.y + t.h),
      );
      const arcY = maxCardBottom + 36 + lane * LANE_STEP;
      const turnX1 = x1 + 16 + lane * 4;
      const turnX2 = x2 - 16 - lane * 4;
      const cpX1 = turnX1 + 18;
      const cpX2 = turnX2 - 18;
      const pathD =
        `M ${x1} ${y1} L ${turnX1} ${y1} ` +
        `C ${cpX1} ${y1}, ${cpX1} ${arcY}, ${turnX1} ${arcY} ` +
        `L ${turnX2} ${arcY} ` +
        `C ${cpX2} ${arcY}, ${cpX2} ${y2}, ${turnX2} ${y2} ` +
        `L ${x2} ${y2}`;
      const b1 = computeCubicBounds(turnX1, y1, cpX1, y1, cpX1, arcY, turnX1, arcY);
      const b2 = computeCubicBounds(turnX2, arcY, cpX2, arcY, cpX2, y2, turnX2, y2);
      const bounds = {
        minX: Math.min(b1.minX, b2.minX, x1, x2) - STROKE_ARROW_PAD,
        minY: Math.min(b1.minY, b2.minY, y1, y2) - STROKE_ARROW_PAD,
        maxX: Math.max(b1.maxX, b2.maxX, x1, x2) + STROKE_ARROW_PAD,
        maxY: Math.max(b1.maxY, b2.maxY, arcY) + STROKE_ARROW_PAD,
      };
      mergeBounds(bounds);
      routes.push({
        id: intent.id,
        pointerId: intent.pointerId,
        sourceId: intent.sourceId,
        targetId: intent.targetId,
        category: cat,
        x1,
        y1,
        x2,
        y2,
        pathD,
        color,
        dash,
        label: intent.label,
        laneIndex: lane,
        bounds,
      });
      continue;
    }

    // Same-column vertical connections (vertical-down or vertical-up):
    // Match heap-block linked-list compactness:
    // - Adjacent forward (diff === 1): compact 28px corridor
    // - Adjacent reverse (diff === -1): compact 44px corridor
    // - Long-distance / cycle-closing (|diff| > 1): outer corridor with global interval lane allocation
    const x2 = t.x + t.w;
    const y2 = targetAnchorYMap.get(intent.id) ?? t.y + t.h / 2;
    const srcIdx = cardIndexOf(s);
    const tgtIdx = cardIndexOf(t);
    const diff = srcIdx !== -1 && tgtIdx !== -1 ? tgtIdx - srcIdx : 2;
    const minY = Math.min(y1, y2);
    const maxY = Math.max(y1, y2);
    const maxCardRight = allCards.reduce(
      (m, c) => (intervalsOverlap(c.y, c.y + c.h, minY, maxY, 0) ? Math.max(m, c.x + c.w) : m),
      Math.max(x1, x2),
    );

    let lane = 0;
    let offset: number;
    if (diff === 1) {
      const pairKey = `${intent.sourceId}->${intent.targetId}`;
      const pairCount = parallelAdjacentCounts.get(pairKey) ?? 0;
      parallelAdjacentCounts.set(pairKey, pairCount + 1);
      offset = ADJACENT_FORWARD_OFFSET + pairCount * 10;
    } else if (diff === -1) {
      const pairKey = `${intent.sourceId}->${intent.targetId}`;
      const pairCount = parallelAdjacentCounts.get(pairKey) ?? 0;
      parallelAdjacentCounts.set(pairKey, pairCount + 1);
      offset = ADJACENT_REVERSE_OFFSET + pairCount * 10;
    } else {
      lane = allocateOuterVerticalLane(y1, y2);
      offset = OUTER_BASE_OFFSET + lane * LANE_STEP;
    }

    const gutterX = maxCardRight + offset;
    const cx1 = gutterX;
    const cx2 = gutterX;
    const pathD = `M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}`;
    const bounds = computeCubicBounds(x1, y1, cx1, y1, cx2, y2, x2, y2);
    mergeBounds(bounds);
    routes.push({
      id: intent.id,
      pointerId: intent.pointerId,
      sourceId: intent.sourceId,
      targetId: intent.targetId,
      category: cat,
      x1,
      y1,
      x2,
      y2,
      pathD,
      color,
      dash,
      label: intent.label,
      laneIndex: lane,
      bounds,
    });
  }

  return {
    routes,
    bounds:
      routes.length === 0
        ? { minX: 0, minY: 0, maxX: 0, maxY: 0 }
        : { minX: globalMinX, minY: globalMinY, maxX: globalMaxX, maxY: globalMaxY },
  };
}
