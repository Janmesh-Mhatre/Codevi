import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupParsedTrees, parseC, runCollectingSteps, getParser } from "../helpers/interpreterTestHelpers";

let mockTree: import("web-tree-sitter").Tree | null = null;
vi.mock("../../../src/parser/parserService", () => ({
  getCurrentTree: () => mockTree,
  getLastDiagnostics: () => [],
}));

const { ExecutionEngine } = await import("../../../src/execution/engine/ExecutionEngine");

afterEach(() => {
  mockTree = null;
  cleanupParsedTrees();
});

async function runCode(code: string) {
  const root = await parseC(code);
  expect(root.hasError).toBe(false);
  const outcome = runCollectingSteps(root);
  const output = outcome.history
    .filter((s) => s.kind === "output")
    .map((s) => s.output)
    .join("");
  return { outcome, output };
}

describe("Codevi P2.4: Unions", () => {
  it("supports basic union declaration, shared storage, and member reassignment", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      union Data {
        int number;
        float decimal;
        char character;
      };
      int main() {
        union Data d;
        d.number = 65;
        int n = d.number;
        d.character = 'A';
        printf("%d,%c,%d", n, d.character, d.number);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("65,A,65");
  });

  it("computes union sizeof as the maximum member size and shares slotOffset 0", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      struct Pair { int a; int b; };
      union Box {
        char c;
        double d;
        struct Pair p;
      };
      int main() {
        union Box b;
        b.p.a = 11;
        b.p.b = 22;
        printf("%d,%d,%d", sizeof(union Box), b.p.a, b.p.b);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("8,11,22");
  });

  it("supports union pointers, union arrays, struct-containing-union, and typedef union", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      typedef union {
        int i;
        char c;
      } Value;
      struct Tagged {
        int kind;
        Value val;
      };
      int main() {
        Value arr[2] = { { 10 }, { .c = 'Z' } };
        Value *p = arr;
        p++;
        struct Tagged t = { 1, { 77 } };
        printf("%d,%c,%d", arr[0].i, p->c, t.val.i);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("10,Z,77");
  });

  it("rejects multi-element union initializers and empty unions", async () => {
    const multiInit = await runCode(`
      union Data { int a; int b; };
      int main() {
        union Data d = { 1, 2 };
        return 0;
      }
    `);
    expect(multiInit.outcome.error).toBeDefined();
    expect(multiInit.outcome.error?.message).toMatch(/Excess elements in union/i);

    const emptyUnion = await runCode(`
      union Empty {};
      int main() { return 0; }
    `);
    expect(emptyUnion.outcome.error).toBeDefined();
  });

  it("tracks activeUnionMembers in ExecutionEngine across steps", async () => {
    const code = `
      union Data { int number; char character; };
      int main() {
        union Data d;
        d.number = 65;
        d.character = 'A';
        return 0;
      }
    `;
    const parser = await getParser();
    const tree = parser.parse(code);
    mockTree = tree!;
    const engine = new ExecutionEngine();
    const steps: import("../../../src/execution/models/executionTypes").ExecutionStep[] = [];
    for (let i = 0; i < 100; i++) {
      engine.step();
      const st = engine.getState();
      if (st.currentStep) steps.push(st.currentStep);
      if (st.status === "completed" || st.status === "error") break;
    }
    expect(engine.getState().status).toBe("completed");
    const last = [...steps].reverse().find((s) => s.activeUnionMembers && Object.keys(s.activeUnionMembers).length > 0);
    expect(last).toBeDefined();
    expect(last!.structDefs?.["Data"]?.isUnion).toBe(true);
    expect(Object.values(last!.activeUnionMembers!)).toContain("character");
  });
});
