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

describe("Codevi P2.6: Function Pointers", () => {
  it("supports basic function pointer declaration, &fn, (*fnPtr)(...), and reassignment", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      int add(int a, int b) { return a + b; }
      int subtract(int a, int b) { return a - b; }
      int main() {
        int (*operation)(int, int) = add;
        int r1 = operation(10, 20);
        operation = &subtract;
        int r2 = (*operation)(10, 5);
        printf("%d,%d", r1, r2);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("30,5");
  });

  it("supports function pointers as parameters and return values", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      int add(int a, int b) { return a + b; }
      int subtract(int a, int b) { return a - b; }
      int calculate(int a, int b, int (*operation)(int, int)) {
        return operation(a, b);
      }
      int (*getOperation(int choice))(int, int) {
        if (choice == 1) return add;
        return subtract;
      }
      int main() {
        int (*op)(int, int) = getOperation(1);
        int r1 = op(10, 20);
        int r2 = calculate(15, 5, getOperation(2));
        printf("%d,%d", r1, r2);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("30,10");
  });

  it("supports function pointer arrays and typedef function pointers", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      typedef int (*Operation)(int, int);
      int add(int a, int b) { return a + b; }
      int subtract(int a, int b) { return a - b; }
      int main() {
        Operation op = add;
        int (*operations[2])(int, int);
        operations[0] = add;
        operations[1] = subtract;
        printf("%d,%d,%d", op(10, 20), operations[0](10, 5), operations[1](10, 5));
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("30,15,5");
  });

  it("supports function pointers as struct members (stack, array, and heap structs)", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      #include <stdlib.h>
      typedef int (*Operation)(int, int);
      typedef struct {
        Operation operation;
      } Calculator;
      int add(int a, int b) { return a + b; }
      int mul(int a, int b) { return a * b; }
      int runCalc(Calculator *c, int x, int y) {
        return c->operation(x, y);
      }
      int main() {
        Calculator c1 = { add };
        Calculator arr[2] = { { add }, { mul } };
        Calculator *dyn = malloc(sizeof(Calculator));
        dyn->operation = mul;
        printf("%d,%d,%d,%d", c1.operation(2, 3), arr[1].operation(4, 5), dyn->operation(6, 7), runCalc(&c1, 8, 9));
        free(dyn);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("5,20,42,17");
  });

  it("rejects incompatible function signatures and NULL function pointer calls", async () => {
    const incompat = await runCode(`
      int add(int a, int b) { return a + b; }
      int unary(int a) { return a; }
      int main() {
        int (*op)(int, int) = add;
        op = unary;
        return 0;
      }
    `);
    expect(incompat.outcome.error).toBeDefined();
    expect(incompat.outcome.error?.message).toMatch(/Incompatible function pointer/i);

    const nullCall = await runCode(`
      int main() {
        int (*op)(int, int) = NULL;
        return op(1, 2);
      }
    `);
    expect(nullCall.outcome.error).toBeDefined();
    expect(nullCall.outcome.error?.message).toMatch(/Null function pointer/i);
  });

  it("shows indirect call frames and function-pointer values in ExecutionEngine", async () => {
    const code = `
      typedef int (*Operation)(int, int);
      int add(int a, int b) {
        int sum = a + b;
        return sum;
      }
      int main() {
        Operation op = add;
        int res = op(10, 20);
        return res;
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
    const insideAdd = steps.find((s) => s.callStack.some((f) => f.functionName === "add"));
    expect(insideAdd).toBeDefined();
    const mainFrame = insideAdd!.callStack.find((f) => f.functionName === "main");
    expect(mainFrame?.locals["op"]).toEqual({
      kind: "function-pointer",
      type: "int (*)(int, int)",
      functionName: "add",
    });
  });
});
