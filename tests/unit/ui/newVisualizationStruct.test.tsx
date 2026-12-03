import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  INITIAL_EXECUTION_STATE,
  type ExecutionState,
  type ExecutionStep,
} from "../../../src/execution/models/executionTypes";
import { routeStructureConnection } from "../../../src/visualization/connectors/connectorRouting";
import { getStructMemberAnchor } from "../../../src/components/panels/vizStructHelpers";
import { getParser, cleanupParsedTrees } from "../helpers/interpreterTestHelpers";

let mockTree: import("web-tree-sitter").Tree | null = null;
vi.mock("../../../src/parser/parserService", () => ({
  getCurrentTree: () => mockTree,
  getLastDiagnostics: () => [],
}));

let mockState: ExecutionState = INITIAL_EXECUTION_STATE;
vi.mock("../../../src/state/executionStore", () => ({
  useExecutionStore: (selector?: (s: ExecutionState) => any) =>
    selector ? selector(mockState) : mockState,
}));

const { ExecutionEngine } = await import("../../../src/execution/engine/ExecutionEngine");
const { NewVisualizationPanel } = await import("../../../src/components/panels/NewVisualizationPanel");

async function runSteps(code: string): Promise<ExecutionStep[]> {
  const parser = await getParser();
  mockTree = parser.parse(code);
  const engine = new ExecutionEngine();
  const steps: ExecutionStep[] = [];
  for (let i = 0; i < 400; i++) {
    engine.step();
    const st = engine.getState();
    if (st.currentStep) steps.push(st.currentStep);
    if (st.status === "completed" || st.status === "error") break;
  }
  const finalState = engine.getState();
  expect(finalState.status).toBe("completed");
  return steps;
}

function renderStep(step: ExecutionStep): string {
  mockState = {
    ...INITIAL_EXECUTION_STATE,
    status: "paused",
    currentStep: step,
  };
  return renderToStaticMarkup(<NewVisualizationPanel />);
}

describe("P0.5Vi: Structure Visualization in NewVisualizationPanel", () => {
  beforeEach(() => {
    mockState = { ...INITIAL_EXECUTION_STATE };
  });

  afterEach(() => {
    mockTree?.delete();
    mockTree = null;
    cleanupParsedTrees();
  });

  it("1. renders ordinary structure instances with members and independent addresses", async () => {
    const steps = await runSteps(`
      struct Student { int roll_no; int marks; };
      int main() {
        struct Student s1 = {12, 90};
        struct Student s2 = {15, 85};
        return 0;
      }
    `);
    const step = [...steps].reverse().find((s) => s.callStack.length > 0)!;
    const html = renderStep(step);

    expect(html).toContain("struct-object-card");
    expect(html).toContain("s1");
    expect(html).toContain("s2");
    expect(html).toContain("struct Student · @S001");
    expect(html).toContain("struct Student · @S003");
    expect(html).toContain(".roll_no (int)");
    expect(html).toContain("12");
    expect(html).toContain("90");
    expect(html).toContain("15");
    expect(html).toContain("85");
  });

  it("2. renders structure pointers and pointer-to-pointer without duplicating struct cards", async () => {
    const steps = await runSteps(`
      struct Student { int roll_no; int marks; };
      int main() {
        struct Student s1 = {12, 90};
        struct Student *ptr = &s1;
        struct Student **pptr = &ptr;
        return 0;
      }
    `);
    const step = [...steps].reverse().find((s) => s.callStack.length > 0)!;
    const html = renderStep(step);

    expect(html.match(/class="struct-object-card"/g)?.length).toBe(1);
    expect(html).toContain("ptr");
    expect(html).toContain("pptr");
    expect(html).toContain("→ s1");
    expect(html).toContain("→ ptr");
  });

  it("3. renders structures with multiple pointer members, self-references, and cycles", async () => {
    const steps = await runSteps(`
      struct Node { int data; struct Node *next; struct Node *prev; };
      int main() {
        struct Node n1 = {10, NULL, NULL};
        struct Node n2 = {20, &n1, NULL};
        struct Node n3 = {30, &n2, &n1};
        n1.next = &n3;
        n1.prev = &n1;
        return 0;
      }
    `);
    const step = [...steps].reverse().find((s) => s.callStack.length > 0)!;
    const html = renderStep(step);

    expect(html.match(/class="struct-object-card"/g)?.length).toBe(3);
    expect(html).toContain(".next");
    expect(html).toContain(".prev");
    expect(html).toContain("→ n1");
    expect(html).toContain("→ n2");
    expect(html).toContain("→ n3");
  });

  it("4. renders nested structures inside parent structure card", async () => {
    const steps = await runSteps(`
      struct Address { int pin; int city_code; };
      struct Student { int roll_no; struct Address address; };
      int main() {
        struct Student s1 = {12, {401303, 101}};
        return 0;
      }
    `);
    const step = [...steps].reverse().find((s) => s.callStack.length > 0)!;
    const html = renderStep(step);

    expect(html).toContain("▼ .address");
    expect(html).toContain("struct Address");
    expect(html).toContain(".pin (int)");
    expect(html).toContain("401303");
    expect(html).toContain(".city_code (int)");
    expect(html).toContain("101");
  });

  it("5. reuses ArrayDSCard for arrays of structures (1D & 2D) and arrays of structure pointers", async () => {
    const steps = await runSteps(`
      struct Student { int roll_no; int marks; };
      struct Node { int data; };
      int main() {
        struct Student students[2] = {{12, 90}, {15, 85}};
        struct Node n1 = {10};
        struct Node n2 = {20};
        struct Node *ptr[3] = {&n1, NULL, &n2};
        return 0;
      }
    `);
    const step = [...steps].reverse().find((s) => s.callStack.length > 0)!;
    const html = renderStep(step);

    expect(html).toContain("Arrays (1D &amp; 2D)");
    expect(html).toContain("students");
    expect(html).toContain("struct Student[2]");
    expect(html).toContain("[0]");
    expect(html).toContain("[1]");
    expect(html).toContain("ptr");
    expect(html).toContain("→ n1 (@S002)");
    expect(html).toContain("NULL");
    expect(html).toContain("→ n2 (@S004)");
  });

  it("6. renders embedded arrays inside structures", async () => {
    const steps = await runSteps(`
      struct Student { int roll_no; int marks[3]; int attendance[3]; };
      int main() {
        struct Student s1 = {12, {85, 90, 78}, {1, 0, 1}};
        return 0;
      }
    `);
    const step = [...steps].reverse().find((s) => s.callStack.length > 0)!;
    const html = renderStep(step);

    expect(html).toContain(".marks (int[3])");
    expect(html).toContain(".attendance (int[3])");
    expect(html).toContain("85");
    expect(html).toContain("90");
    expect(html).toContain("78");
  });

  it("7. supports live updates, function by-value struct parameters, and struct return by value", async () => {
    const steps = await runSteps(`
      struct Student { int roll_no; int marks; };
      void updateByVal(struct Student s) {
        s.roll_no = 99;
      }
      struct Student createStudent() {
        struct Student temp = {77, 88};
        return temp;
      }
      int main() {
        struct Student s1 = {12, 90};
        struct Student *p = &s1;
        updateByVal(s1);
        s1.marks = 95;
        struct Student s2 = createStudent();
        return 0;
      }
    `);

    // Step inside updateByVal should show both s1 and local parameter s
    const stepInUpdate = steps.find(
      (s) => s.functionName === "updateByVal" && s.variables["s"],
    );
    expect(stepInUpdate).toBeDefined();
    const htmlUpdate = renderStep(stepInUpdate!);
    expect(htmlUpdate).toContain("struct Student");

    // Final step in main: s1.roll_no is still 12, s1.marks is 95, s2 is {77, 88}
    const lastMainStep = [...steps].reverse().find((s) => s.callStack.length > 0)!;
    const htmlMain = renderStep(lastMainStep);
    expect(htmlMain).toContain("s1");
    expect(htmlMain).toContain("s2");
    expect(htmlMain).toContain("95");
    expect(htmlMain).toContain("77");
    expect(htmlMain).toContain("88");
  });

  it("8. maintains consistent hook order across idle, empty, struct, and multi-step transitions", async () => {
    // 1. Idle state (early return 1)
    mockState = { ...INITIAL_EXECUTION_STATE, status: "idle", currentStep: null };
    expect(renderToStaticMarkup(<NewVisualizationPanel />)).toContain("Visualization");

    // 2. Active/paused empty step (early return 2)
    mockState = {
      ...INITIAL_EXECUTION_STATE,
      status: "paused",
      currentStep: {
        line: 1,
        column: 0,
        endLine: 1,
        endColumn: 5,
        astNodeType: "expression_statement",
        functionName: "main",
        callDepth: 1,
        description: "empty",
        variables: {},
        callStack: [],
        heap: [],
        pointerView: { relationships: [], stackVariables: [], heapBlocks: [] },
        stepAccesses: [],
      },
    };
    expect(renderToStaticMarkup(<NewVisualizationPanel />)).toContain("No visualizable structures");

    // 3. Multi-step execution with structs, pointers, and arrays
    const steps = await runSteps(`
      struct Node { int data; struct Node *next; };
      int main() {
        int arr[2] = {1, 2};
        struct Node n1 = {10, NULL};
        struct Node *p = &n1;
        n1.data = 20;
        return 0;
      }
    `);
    for (const s of steps) {
      const html = renderStep(s);
      expect(html.length).toBeGreaterThan(0);
    }

    // 4. Transition back to idle
    mockState = { ...INITIAL_EXECUTION_STATE, status: "idle", currentStep: null };
    expect(renderToStaticMarkup(<NewVisualizationPanel />)).toContain("Visualization");
  });

  it("9. Test A: doubly linked list renders all non-NULL member connections with distinct colors and non-overlapping paths", async () => {
    const steps = await runSteps(`
      struct Node { int data; struct Node *next; struct Node *previous; };
      int main() {
        struct Node n1 = {10, NULL, NULL};
        struct Node n2 = {20, &n1, NULL};
        struct Node n3 = {30, &n2, &n1};
        return 0;
      }
    `);
    const step = [...steps].reverse().find((s) => s.callStack.length > 0)!;
    const html = renderStep(step);

    // 3 non-NULL member connections (n2.next->n1, n3.next->n2, n3.previous->n1) + 3 NULL connections
    const paths = [...html.matchAll(/<path d="([^"]+)"[^>]*stroke="([^"]+)"/g)];
    expect(paths.length).toBeGreaterThanOrEqual(6);
    const nonNullStrokes = paths
      .map((m) => m[2])
      .filter((c) => !c.includes("fg-muted"));
    // n2.next, n3.next, n3.previous all have distinct colors
    expect(new Set(nonNullStrokes).size).toBe(3);
    // All paths are distinct
    expect(new Set(paths.map((m) => m[1])).size).toBe(paths.length);
  });

  it("10. Test B: multiple pointers targeting the same object render distinct colors, spread endpoints, and sufficient SVG width", async () => {
    const steps = await runSteps(`
      struct Node { int data; };
      int main() {
        struct Node n1 = {10};
        struct Node *p1 = &n1;
        struct Node *p2 = &n1;
        struct Node *p3 = &n1;
        return 0;
      }
    `);
    const step = [...steps].reverse().find((s) => s.callStack.length > 0)!;
    const html = renderStep(step);

    const paths = [...html.matchAll(/<path d="([^"]+)"[^>]*stroke="([^"]+)"/g)];
    expect(paths.length).toBe(3);
    expect(new Set(paths.map((m) => m[2])).size).toBe(3);
    expect(new Set(paths.map((m) => m[1])).size).toBe(3);
    const widthMatch = html.match(/<svg width="(\d+)"/);
    expect(Number(widthMatch?.[1] ?? 0)).toBeGreaterThan(428);
  });

  it("11. Test C & D: circular linked list and self-reference render all connections without omitting closing edge or duplicating cards", async () => {
    const circSteps = await runSteps(`
      struct Node { int data; struct Node *next; };
      int main() {
        struct Node n1 = {10, NULL};
        struct Node n2 = {20, NULL};
        struct Node n3 = {30, NULL};
        n1.next = &n2;
        n2.next = &n3;
        n3.next = &n1;
        return 0;
      }
    `);
    const circStep = [...circSteps].reverse().find((s) => s.callStack.length > 0)!;
    const circHtml = renderStep(circStep);
    expect(circHtml.match(/class="struct-object-card"/g)?.length).toBe(3);
    const circPaths = [...circHtml.matchAll(/<path d="([^"]+)"[^>]*stroke="([^"]+)"/g)];
    expect(circPaths.length).toBe(3);
    expect(new Set(circPaths.map((m) => m[2])).size).toBe(3);

    const selfSteps = await runSteps(`
      struct Node { int data; struct Node *next; };
      int main() {
        struct Node n1 = {10, NULL};
        n1.next = &n1;
        return 0;
      }
    `);
    const selfStep = [...selfSteps].reverse().find((s) => s.callStack.length > 0)!;
    const selfHtml = renderStep(selfStep);
    expect(selfHtml.match(/class="struct-object-card"/g)?.length).toBe(1);
    const selfPaths = [...selfHtml.matchAll(/<path d="([^"]+)"[^>]*stroke="([^"]+)"/g)];
    expect(selfPaths.length).toBe(1);
  });

  it("12. retains pointer color across live pointer reassignment", async () => {
    const steps = await runSteps(`
      struct Node { int data; };
      int main() {
        struct Node n1 = {10};
        struct Node n2 = {20};
        struct Node *ptr = &n1;
        ptr = &n2;
        return 0;
      }
    `);
    const beforeReassign = steps.find(
      (s) => s.variables["ptr"]?.kind === "pointer" && s.variables["ptr"].target !== null && s.line === 5,
    ) ?? steps[steps.length - 3];
    const afterReassign = [...steps].reverse().find((s) => s.callStack.length > 0)!;

    const html1 = renderStep(beforeReassign);
    const html2 = renderStep(afterReassign);
    const stroke1 = html1.match(/<path d="[^"]+"[^>]*stroke="([^"]+)"/)?.[1];
    const stroke2 = html2.match(/<path d="[^"]+"[^>]*stroke="([^"]+)"/)?.[1];
    expect(stroke1).toBeDefined();
    expect(stroke2).toBe(stroke1);
    expect(html2).toContain("→ n2");
  });

  it("13. routeStructureConnection follows linkedListLayout forward/backward rules and getStructMemberAnchor computes member anchors", () => {
    const src = { x: 20, y: 40, w: 180, h: 80 };
    const tgtAhead = { x: 260, y: 40, w: 180, h: 80 };
    const anchor = getStructMemberAnchor(src.x, src.y, src.w, { yOffset: 44, height: 20 });
    expect(anchor).toEqual({ x: 200, y: 94 });

    // Forward horizontal: direct line
    const fwd = routeStructureConnection(src, tgtAhead, anchor.x, anchor.y, tgtAhead.x, 94, 0, 0, 0);
    expect(fwd.pathD).toBe("M 200 94 L 260 94");

    // Backward horizontal: curved Bézier underneath nodes (arcY = 120 + 40 = 160)
    const bwd = routeStructureConnection(tgtAhead, src, tgtAhead.x + tgtAhead.w, 54, src.x, 54, 0, 0, 0);
    expect(bwd.pathD).toContain("C ");
    expect(bwd.maxY).toBeGreaterThan(160);

    // Self-loop: dedicated loop outside card
    const self = routeStructureConnection(src, src, anchor.x, anchor.y, anchor.x, anchor.y, 0, 0, 0);
    expect(self.pathD).toContain("M 200");
    expect(self.maxX).toBeGreaterThan(200);
  });

  it("14. renders a single shared central NULL indicator centered between STACK and HEAP for normal, struct member, pointer-to-pointer, and pointer array NULLs", async () => {
    const steps = await runSteps(`
      struct Node { int data; struct Node *next; struct Node *prev; };
      int main() {
        int *p = NULL;
        int **pp = NULL;
        struct Node n1 = {10, NULL, NULL};
        struct Node *arr[2] = {&n1, NULL};
        return 0;
      }
    `);
    const step = [...steps].reverse().find((s) => s.callStack.length > 0)!;
    const html = renderStep(step);

    // Exactly ONE central NULL box (not duplicated per member/pointer)
    const nullRectMatches = html.match(/<rect x="(\d+(?:\.\d+)?)" y="(\d+(?:\.\d+)?)" width="64" height="28"/g);
    expect(nullRectMatches?.length).toBe(1);

    // Central NULL box is placed in the STACK-HEAP corridor (x > 24 + 210 = 234)
    const nullRectMatch = html.match(/<rect x="(\d+(?:\.\d+)?)" y="(\d+(?:\.\d+)?)" width="64" height="28"/);
    expect(nullRectMatch).not.toBeNull();
    expect(Number(nullRectMatch![1])).toBeGreaterThan(234);

    // All 5 NULL pointers (p, pp, n1.next, n1.prev, arr[1]) + 1 valid pointer (arr[0]) render distinct paths
    const paths = [...html.matchAll(/<path d="([^"]+)"[^>]*stroke="([^"]+)"/g)];
    expect(paths.length).toBe(6);
    expect(new Set(paths.map((m) => m[1])).size).toBe(6);
  });

  it("15. updates connection when pointer transitions NULL -> valid -> NULL", async () => {
    const steps = await runSteps(`
      struct Node { int data; };
      int main() {
        struct Node n1 = {10};
        struct Node *ptr = NULL;
        ptr = &n1;
        ptr = NULL;
        return 0;
      }
    `);
    const nullSteps = steps.filter(
      (s) => s.variables["ptr"]?.kind === "pointer" && s.variables["ptr"].target === null,
    );
    const validStep = steps.find(
      (s) => s.variables["ptr"]?.kind === "pointer" && s.variables["ptr"].target !== null,
    );
    expect(nullSteps.length).toBeGreaterThanOrEqual(2);
    expect(validStep).toBeDefined();

    const htmlInitNull = renderStep(nullSteps[0]);
    expect(htmlInitNull).toContain(">NULL</text>");

    const htmlValid = renderStep(validStep!);
    expect(htmlValid).not.toContain(">NULL</text>");
    expect(htmlValid).toContain("→ n1");

    const htmlBackToNull = renderStep(nullSteps[nullSteps.length - 1]);
    expect(htmlBackToNull).toContain(">NULL</text>");
  });
});
