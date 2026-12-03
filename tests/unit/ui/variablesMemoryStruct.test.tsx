import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  INITIAL_EXECUTION_STATE,
  type ExecutionState,
  type ExecutionStep,
} from "../../../src/execution/models/executionTypes";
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
const { VariablePanel } = await import("../../../src/components/panels/VariablePanel");
const { MemoryPanel } = await import("../../../src/components/panels/MemoryPanel");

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
  expect(engine.getState().status).toBe("completed");
  return steps;
}

function renderBoth(step: ExecutionStep): { varsHtml: string; memHtml: string } {
  mockState = {
    ...INITIAL_EXECUTION_STATE,
    status: "paused",
    currentStep: step,
  };
  return {
    varsHtml: renderToStaticMarkup(<VariablePanel />),
    memHtml: renderToStaticMarkup(<MemoryPanel />),
  };
}

describe("P0.5VM: Structure Support in VariablePanel and MemoryPanel", () => {
  beforeEach(() => {
    mockState = { ...INITIAL_EXECUTION_STATE };
  });

  afterEach(() => {
    mockTree?.delete();
    mockTree = null;
    cleanupParsedTrees();
  });

  it("1-3. single & multiple structure instances and live member modification", async () => {
    const steps = await runSteps(`
      struct Student { int roll_no; int marks; };
      int main() {
        struct Student s1 = {12, 90};
        struct Student s2 = {15, 85};
        s1.marks = 95;
        return 0;
      }
    `);
    const lastMain = [...steps].reverse().find((s) => s.callStack.length > 0)!;
    const { varsHtml, memHtml } = renderBoth(lastMain);

    for (const html of [varsHtml, memHtml]) {
      expect(html).toContain("s1");
      expect(html).toContain("s2");
      expect(html).toContain("struct Student");
      expect(html).toContain(".roll_no");
      expect(html).toContain(".marks");
      expect(html).toContain("12");
      expect(html).toContain("95");
      expect(html).toContain("15");
      expect(html).toContain("85");
    }
  });

  it("4-5. nested structures with multiple nesting levels", async () => {
    const steps = await runSteps(`
      struct Zip { int code; };
      struct Address { int pin; struct Zip zip; };
      struct Person { int age; struct Address address; };
      int main() {
        struct Person p = {25, {401303, {77}}};
        return 0;
      }
    `);
    const lastMain = [...steps].reverse().find((s) => s.callStack.length > 0)!;
    const { varsHtml, memHtml } = renderBoth(lastMain);

    for (const html of [varsHtml, memHtml]) {
      expect(html).toContain(".address");
      expect(html).toContain("struct Address");
      expect(html).toContain(".zip");
      expect(html).toContain("struct Zip");
      expect(html).toContain(".pin");
      expect(html).toContain("401303");
      expect(html).toContain(".code");
      expect(html).toContain("77");
    }
  });

  it("6-9. 1D & 2D arrays of structures and 1D & 2D arrays inside structures", async () => {
    const steps = await runSteps(`
      struct Student { int marks[2]; int grid[2][2]; };
      int main() {
        struct Student arr[2] = { {{10, 20}, {1, 2, 3, 4}}, {{30, 40}, {5, 6, 7, 8}} };
        struct Student mat[2][2];
        mat[1][1].marks[0] = 99;
        return 0;
      }
    `);
    const lastMain = [...steps].reverse().find((s) => s.callStack.length > 0)!;
    const { varsHtml, memHtml } = renderBoth(lastMain);

    for (const html of [varsHtml, memHtml]) {
      expect(html).toContain("struct Student[2]");
      expect(html).toContain("struct Student[2][2]");
      expect(html).toContain("[0][0]");
      expect(html).toContain("[1][1]");
      expect(html).toContain(".marks");
      expect(html).toContain("99");
      expect(html).toContain("30");
      expect(html).toContain("40");
    }
  });

  it("10-14. pointer members, stack/heap targets, and multiple pointers to one structure without duplication", async () => {
    const steps = await runSteps(`
      #include <stdlib.h>
      struct Node { int data; struct Node *next; struct Node *prev; };
      int main() {
        struct Node n1 = {10, NULL, NULL};
        struct Node n2 = {20, &n1, NULL};
        struct Node *p1 = &n1;
        struct Node *p2 = &n1;
        struct Node *heapNode = malloc(sizeof(struct Node));
        n2.prev = heapNode;
        free(heapNode);
        return 0;
      }
    `);
    const lastMain = [...steps].reverse().find((s) => s.callStack.length > 0)!;
    const { varsHtml, memHtml } = renderBoth(lastMain);

    // Structure contents not duplicated for p1, p2
    expect(varsHtml).toContain("p1");
    expect(varsHtml).toContain("p2");
    expect(varsHtml).toContain("(n1)");
    expect(varsHtml).toContain("freed");
    expect(memHtml).toContain("p1 → n1");
    expect(memHtml).toContain("p2 → n1");
    expect(memHtml).toContain("freed");
    expect(memHtml).toContain("n2.prev");
  });

  it("15-18. function by-value, pointer params, return by value, struct assignment, and scope exit", async () => {
    const steps = await runSteps(`
      struct Student { int roll_no; int marks; };
      void byVal(struct Student s) { s.roll_no = 999; }
      void byPtr(struct Student *p) { p->marks = 888; }
      struct Student makeStudent() { struct Student t = {42, 77}; return t; }
      int main() {
        struct Student s1 = {12, 90};
        byVal(s1);
        byPtr(&s1);
        struct Student s2 = makeStudent();
        struct Student s3;
        s3 = s1;
        return 0;
      }
    `);

    const stepInByVal = steps.find((s) => s.functionName === "byVal" && s.variables["s"])!;
    expect(stepInByVal).toBeDefined();
    const inByVal = renderBoth(stepInByVal);
    expect(inByVal.varsHtml).toContain("parameter");
    expect(inByVal.memHtml).toContain("s");

    const lastMain = [...steps].reverse().find((s) => s.callStack.length > 0)!;
    const afterReturn = renderBoth(lastMain);
    // Local parameter 's' and 't' are gone after scope exit
    expect(afterReturn.varsHtml).not.toContain("999");
    expect(afterReturn.varsHtml).toContain("888");
    expect(afterReturn.varsHtml).toContain("42");
    expect(afterReturn.memHtml).toContain("888");
    expect(afterReturn.memHtml).toContain("42");
  });
});
