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
const { DeclarationsPanel } = await import("../../../src/components/panels/DeclarationsPanel");

async function executeAndRenderLastStepInMain(code: string): Promise<{ html: string; step: ExecutionStep }> {
  const parser = await getParser();
  mockTree = parser.parse(code);
  const engine = new ExecutionEngine();
  const steps: ExecutionStep[] = [];
  for (let i = 0; i < 300; i++) {
    engine.step();
    const st = engine.getState();
    if (st.currentStep) steps.push(st.currentStep);
    if (st.status === "completed" || st.status === "error") break;
  }
  const finalState = engine.getState();
  expect(finalState.status).toBe("completed");
  // Pick the last step inside main before return exits main
  const step = [...steps].reverse().find((s) => s.callStack.length > 0) ?? steps[steps.length - 1];
  mockState = {
    ...INITIAL_EXECUTION_STATE,
    status: "paused",
    currentStep: step,
  };
  const html = renderToStaticMarkup(<DeclarationsPanel />);
  return { html, step };
}

describe("P0.5D: Structure Visualization in DeclarationsPanel", () => {
  beforeEach(() => {
    mockState = { ...INITIAL_EXECUTION_STATE };
  });

  afterEach(() => {
    mockTree?.delete();
    mockTree = null;
    cleanupParsedTrees();
  });

  it("1. renders normal structure instances s1 and s2 with independent addresses and members", async () => {
    const { html } = await executeAndRenderLastStepInMain(`
      struct student {
        int roll_no;
        char name[30];
        int marks;
        char division;
      };
      int main() {
        struct student s1 = {12, "Alex", 90, 'A'};
        struct student s2 = {15, "Ryan", 85, 'B'};
        return 0;
      }
    `);

    expect(html).toContain("s1");
    expect(html).toContain("s2");
    expect(html).toContain("struct student");
    expect(html).toContain(".roll_no");
    expect(html).toContain("12");
    expect(html).toContain("&quot;Alex&quot;");
    expect(html).toContain("90");
    expect(html).toContain("&#x27;A&#x27;");
    expect(html).toContain("15");
    expect(html).toContain("&quot;Ryan&quot;");
    expect(html).toContain("85");
    expect(html).toContain("&#x27;B&#x27;");
    expect(html).toContain("@S001");
    expect(html).toContain("@S003");
  });

  it("2. renders embedded array inside structure without promoting it to top-level array", async () => {
    const { html } = await executeAndRenderLastStepInMain(`
      struct student {
        int roll_no;
        char name[30];
        int marks[5];
      };
      int main() {
        struct student s1 = {12, "Alex", {85, 90, 78, 92, 88}};
        return 0;
      }
    `);

    expect(html).toContain(".marks");
    expect(html).toContain("int[5]");
    expect(html).toContain("[0]");
    expect(html).toContain("[4]");
    expect(html).toContain("85");
    expect(html).toContain("88");
    expect(html).not.toContain("Arrays (1)");
  });

  it("3. renders structure pointer members as references rather than dereferenced values", async () => {
    const { html } = await executeAndRenderLastStepInMain(`
      struct student {
        int roll_no;
        int *marks;
      };
      int main() {
        int score = 90;
        struct student s1 = {12, &score};
        return 0;
      }
    `);

    expect(html).toContain(".marks");
    expect(html).toContain("int *");
    expect(html).toContain("→ score");
    expect(html).toContain("Pointer member · References another variable");
  });

  it("4. renders nested structures inside parent structure block", async () => {
    const { html } = await executeAndRenderLastStepInMain(`
      struct Address {
        int pin;
        char city[30];
      };
      struct student {
        int roll_no;
        struct Address address;
      };
      int main() {
        struct student s1 = {12, {401303, "Virar"}};
        return 0;
      }
    `);

    expect(html).toContain(".address");
    expect(html).toContain("struct Address");
    expect(html).toContain(".pin");
    expect(html).toContain("401303");
    expect(html).toContain(".city");
    expect(html).toContain("&quot;Virar&quot;");
  });

  it("5. renders arrays of structures with indexed elements and member values", async () => {
    const { html } = await executeAndRenderLastStepInMain(`
      struct student {
        int roll_no;
        char name[30];
        int marks;
      };
      int main() {
        struct student students[3] = {
          {12, "Alex", 90},
          {15, "Ryan", 85},
          {18, "Sam", 95}
        };
        return 0;
      }
    `);

    expect(html).toContain("students");
    expect(html).toContain("struct student[3]");
    expect(html).toContain("3 elements");
    expect(html).toContain("[0]");
    expect(html).toContain("[1]");
    expect(html).toContain("[2]");
    expect(html).toContain("&quot;Alex&quot;");
    expect(html).toContain("&quot;Ryan&quot;");
    expect(html).toContain("&quot;Sam&quot;");
  });

  it("6. distinguishes completely uninitialized and partially initialized structures", async () => {
    const uninit = await executeAndRenderLastStepInMain(`
      struct student {
        int roll_no;
        char name[30];
        int marks;
      };
      int main() {
        struct student s1;
        return 0;
      }
    `);
    expect(uninit.html).toContain("Status: Uninitialized structure instance");
    expect(uninit.html).not.toContain(".roll_no");

    const partial = await executeAndRenderLastStepInMain(`
      struct student {
        int roll_no;
        char name[30];
        int marks;
      };
      int main() {
        struct student s1 = {12};
        return 0;
      }
    `);
    expect(partial.html).toContain("Status: Partially initialized");
    expect(partial.html).toContain(".roll_no");
    expect(partial.html).toContain("12");
    expect(partial.html).not.toContain(".marks");
  });

  it("7. renders structure pointers and pointer-to-pointer reference chains", async () => {
    const { html } = await executeAndRenderLastStepInMain(`
      struct student {
        int roll_no;
        char name[30];
        int marks;
      };
      int main() {
        struct student s1 = {12, "Alex", 90};
        struct student *ptr = &s1;
        struct student **pptr = &ptr;
        return 0;
      }
    `);

    expect(html).toContain("s1");
    expect(html).toContain("ptr");
    expect(html).toContain("pptr");
    expect(html).toContain("struct student *");
    expect(html).toContain("struct student **");
    expect(html).toContain("pptr → ptr → s1");
  });
});
