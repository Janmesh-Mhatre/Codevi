import { describe, expect, it } from "vitest";
import {
  planPointerRoutes,
  allocatePointerColors,
  LANE_STEP,
  type PointerConnectionIntent,
} from "../../../src/visualization/connectors/pointerRoutePlanner";
import type { ConnectionRect } from "../../../src/visualization/connectors/connectorRouting";

function sampleCubicFromPath(pathD: string, steps = 20): Array<{ x: number; y: number }> {
  const tokens = pathD.match(/[MLC]|-?\d+(?:\.\d+)?/g) ?? [];
  const pts: Array<{ x: number; y: number }> = [];
  let cx = 0;
  let cy = 0;
  let i = 0;
  while (i < tokens.length) {
    const cmd = tokens[i++];
    if (cmd === "M" || cmd === "L") {
      const nx = Number(tokens[i++]);
      const ny = Number(tokens[i++]);
      if (cmd === "L") {
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          pts.push({ x: cx + (nx - cx) * t, y: cy + (ny - cy) * t });
        }
      } else {
        pts.push({ x: nx, y: ny });
      }
      cx = nx;
      cy = ny;
    } else if (cmd === "C") {
      const x1 = Number(tokens[i++]);
      const y1 = Number(tokens[i++]);
      const x2 = Number(tokens[i++]);
      const y2 = Number(tokens[i++]);
      const x3 = Number(tokens[i++]);
      const y3 = Number(tokens[i++]);
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const mt = 1 - t;
        pts.push({
          x: mt * mt * mt * cx + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x3,
          y: mt * mt * mt * cy + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y3,
        });
      }
      cx = x3;
      cy = y3;
    }
  }
  return pts;
}

function assertNoCardCollisions(
  pathD: string,
  cards: ConnectionRect[],
) {
  const pts = sampleCubicFromPath(pathD, 24);
  // Check interior points (excluding endpoints right on card edges)
  for (let i = 2; i < pts.length - 2; i++) {
    const { x, y } = pts[i];
    for (const c of cards) {
      const inside = x > c.x + 2 && x < c.x + c.w - 2 && y > c.y + 2 && y < c.y + c.h - 2;
      expect(inside, `Route point (${x.toFixed(1)}, ${y.toFixed(1)}) collided with card (${c.x},${c.y},${c.w},${c.h})`).toBe(false);
    }
  }
}

function assertInsideBounds(
  pathD: string,
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
) {
  const pts = sampleCubicFromPath(pathD, 24);
  for (const { x, y } of pts) {
    expect(x).toBeGreaterThanOrEqual(bounds.minX);
    expect(x).toBeLessThanOrEqual(bounds.maxX);
    expect(y).toBeGreaterThanOrEqual(bounds.minY);
    expect(y).toBeLessThanOrEqual(bounds.maxY);
  }
}

describe("P0.5Vi Definitive Global Pointer Route Planner", () => {
  it("1. Doubly linked list: non-overlapping lanes, zero card collisions, distinct colours, complete bounds", () => {
    const n1: ConnectionRect = { x: 24, y: 60, w: 220, h: 70 };
    const n2: ConnectionRect = { x: 24, y: 150, w: 220, h: 70 };
    const n3: ConnectionRect = { x: 24, y: 240, w: 220, h: 70 };
    const cards = [n1, n2, n3];

    const intents: PointerConnectionIntent[] = [
      { id: "m:n2.next", pointerId: "n2.next", sourceId: "n2", targetId: "n1", sourceRect: n2, targetRect: n1, sourceAnchorY: 184, status: "valid", label: "n2.next" },
      { id: "m:n3.next", pointerId: "n3.next", sourceId: "n3", targetId: "n2", sourceRect: n3, targetRect: n2, sourceAnchorY: 274, status: "valid", label: "n3.next" },
      { id: "m:n3.prev", pointerId: "n3.prev", sourceId: "n3", targetId: "n1", sourceRect: n3, targetRect: n1, sourceAnchorY: 294, status: "valid", label: "n3.prev" },
    ];

    const plan = planPointerRoutes(intents, cards, null);
    expect(plan.routes).toHaveLength(3);
    expect(new Set(plan.routes.map((r) => r.color)).size).toBe(3);

    // n2.next (diff=-1) and n3.next (diff=-1) stay in compact reverse corridor (~44px),
    // while n3.prev (diff=-2, long-distance) uses the outer corridor (~66px).
    const rN2Next = plan.routes.find((r) => r.id === "m:n2.next")!;
    const rN3Next = plan.routes.find((r) => r.id === "m:n3.next")!;
    const rN3Prev = plan.routes.find((r) => r.id === "m:n3.prev")!;
    expect(rN2Next.bounds.maxX).toBeLessThan(rN3Prev.bounds.maxX);
    expect(rN3Next.bounds.maxX).toBeLessThan(rN3Prev.bounds.maxX);
    expect(Math.abs(rN2Next.y2 - rN3Prev.y2)).toBeGreaterThanOrEqual(8);

    for (const r of plan.routes) {
      assertNoCardCollisions(r.pathD, cards);
      assertInsideBounds(r.pathD, plan.bounds);
    }
  });

  it("2. Multiple pointers targeting the same structure: distinct lanes, spread target anchors, distinct colours", () => {
    const n1: ConnectionRect = { x: 24, y: 60, w: 220, h: 60 };
    const p1: ConnectionRect = { x: 24, y: 140, w: 220, h: 44 };
    const p2: ConnectionRect = { x: 24, y: 204, w: 220, h: 44 };
    const p3: ConnectionRect = { x: 24, y: 268, w: 220, h: 44 };
    const cards = [n1, p1, p2, p3];

    const intents: PointerConnectionIntent[] = [
      { id: "s:p1", pointerId: "p1", sourceId: "p1", targetId: "n1", sourceRect: p1, targetRect: n1, sourceAnchorY: 162, status: "valid", label: "p1" },
      { id: "s:p2", pointerId: "p2", sourceId: "p2", targetId: "n1", sourceRect: p2, targetRect: n1, sourceAnchorY: 226, status: "valid", label: "p2" },
      { id: "s:p3", pointerId: "p3", sourceId: "p3", targetId: "n1", sourceRect: p3, targetRect: n1, sourceAnchorY: 290, status: "valid", label: "p3" },
    ];

    const plan = planPointerRoutes(intents, cards, null);
    expect(plan.routes).toHaveLength(3);
    expect(new Set(plan.routes.map((r) => r.color)).size).toBe(3);
    // p1 (diff=-1) uses compact reverse corridor, p2 (diff=-2) and p3 (diff=-3) use distinct outer lanes
    const maxXs = new Set(plan.routes.map((r) => Math.round(r.bounds.maxX)));
    expect(maxXs.size).toBe(3);

    // Endpoints spread evenly along n1's right edge
    const y2s = plan.routes.map((r) => r.y2).sort((a, b) => a - b);
    expect(y2s[1] - y2s[0]).toBeGreaterThanOrEqual(8);
    expect(y2s[2] - y2s[1]).toBeGreaterThanOrEqual(8);

    // Minimum outer lane separation >= LANE_STEP
    const outerLanes = plan.routes.slice(1).map((r) => r.laneIndex).sort((a, b) => a - b);
    expect((outerLanes[1] - outerLanes[0]) * LANE_STEP).toBeGreaterThanOrEqual(LANE_STEP);

    for (const r of plan.routes) {
      assertNoCardCollisions(r.pathD, cards);
      assertInsideBounds(r.pathD, plan.bounds);
    }
  });

  it("3. Circular linked list & self-reference: no card collisions, distinct lanes, complete bounds", () => {
    const n1: ConnectionRect = { x: 24, y: 60, w: 220, h: 70 };
    const n2: ConnectionRect = { x: 24, y: 150, w: 220, h: 70 };
    const n3: ConnectionRect = { x: 24, y: 240, w: 220, h: 70 };
    const cards = [n1, n2, n3];

    const intents: PointerConnectionIntent[] = [
      { id: "m:n1.next", pointerId: "n1.next", sourceId: "n1", targetId: "n2", sourceRect: n1, targetRect: n2, sourceAnchorY: 94, status: "valid", label: "n1.next" },
      { id: "m:n2.next", pointerId: "n2.next", sourceId: "n2", targetId: "n3", sourceRect: n2, targetRect: n3, sourceAnchorY: 184, status: "valid", label: "n2.next" },
      { id: "m:n3.next", pointerId: "n3.next", sourceId: "n3", targetId: "n1", sourceRect: n3, targetRect: n1, sourceAnchorY: 274, status: "valid", label: "n3.next" },
      { id: "m:n1.self", pointerId: "n1.self", sourceId: "n1", targetId: "n1", sourceRect: n1, targetRect: n1, sourceAnchorY: 114, status: "valid", label: "n1.self" },
    ];

    const plan = planPointerRoutes(intents, cards, null);
    expect(plan.routes).toHaveLength(4);
    expect(new Set(plan.routes.map((r) => r.color)).size).toBe(4);
    // Compact adjacent forward routes (n1->n2, n2->n3) stay closer to cards than closing edge n3->n1
    const r12 = plan.routes.find((r) => r.id === "m:n1.next")!;
    const r23 = plan.routes.find((r) => r.id === "m:n2.next")!;
    const closing = plan.routes.find((r) => r.id === "m:n3.next")!;
    expect(r12.bounds.maxX).toBeLessThan(closing.bounds.maxX);
    expect(r23.bounds.maxX).toBeLessThan(closing.bounds.maxX);

    for (const r of plan.routes) {
      assertNoCardCollisions(r.pathD, cards);
      assertInsideBounds(r.pathD, plan.bounds);
    }
  });

  it("4. Horizontal forward & backward connections follow linkedListLayout rules with zero collisions", () => {
    const c1: ConnectionRect = { x: 24, y: 60, w: 160, h: 80 };
    const c2: ConnectionRect = { x: 248, y: 60, w: 160, h: 80 };
    const c3: ConnectionRect = { x: 472, y: 60, w: 160, h: 80 };
    const cards = [c1, c2, c3];

    const intents: PointerConnectionIntent[] = [
      { id: "f1", pointerId: "c1.next", sourceId: "c1", targetId: "c2", sourceRect: c1, targetRect: c2, sourceAnchorY: 110, status: "valid", label: "c1.next" },
      { id: "b1", pointerId: "c2.prev", sourceId: "c2", targetId: "c1", sourceRect: c2, targetRect: c1, sourceAnchorY: 110, status: "valid", label: "c2.prev" },
      { id: "b2", pointerId: "c3.next", sourceId: "c3", targetId: "c1", sourceRect: c3, targetRect: c1, sourceAnchorY: 110, status: "valid", label: "c3.next" },
    ];

    const plan = planPointerRoutes(intents, cards, null);
    expect(plan.routes[0].category).toBe("forward-horizontal");
    expect(plan.routes[1].category).toBe("backward-horizontal");
    expect(plan.routes[2].category).toBe("backward-horizontal");
    expect(plan.routes[1].laneIndex).not.toBe(plan.routes[2].laneIndex);

    for (const r of plan.routes) {
      assertNoCardCollisions(r.pathD, cards);
      assertInsideBounds(r.pathD, plan.bounds);
    }
  });

  it("5. Allocates 12 distinct colours for 12 simultaneous pointers and preserves colour on reassignment", () => {
    const ids = Array.from({ length: 12 }, (_, i) => `p${i}`);
    const map1 = allocatePointerColors(ids);
    expect(new Set(map1.values()).size).toBe(12);

    // Preserves colour when pointer is reassigned
    const map2 = allocatePointerColors(ids, map1);
    for (const id of ids) {
      expect(map2.get(id)).toBe(map1.get(id));
    }
  });

  it("6. Uses supplied sourceAnchorX when provided and falls back to sourceRect.x + sourceRect.w when omitted", () => {
    const src: ConnectionRect = { x: 24, y: 60, w: 220, h: 70 };
    const tgt: ConnectionRect = { x: 24, y: 150, w: 220, h: 70 };

    const plan = planPointerRoutes(
      [
        {
          id: "custom-x",
          pointerId: "s.ptr",
          sourceId: "s",
          targetId: "t",
          sourceRect: src,
          targetRect: tgt,
          sourceAnchorX: 210,
          sourceAnchorY: 100,
          status: "valid",
          label: "s.ptr",
        },
        {
          id: "default-x",
          pointerId: "p",
          sourceId: "s",
          targetId: "t",
          sourceRect: src,
          targetRect: tgt,
          sourceAnchorY: 115,
          status: "valid",
          label: "p",
        },
      ],
      [src, tgt],
      null,
    );

    expect(plan.routes[0].x1).toBe(210);
    expect(plan.routes[0].y1).toBe(100);
    expect(plan.routes[1].x1).toBe(244);
    expect(plan.routes[1].y1).toBe(115);
  });
});
