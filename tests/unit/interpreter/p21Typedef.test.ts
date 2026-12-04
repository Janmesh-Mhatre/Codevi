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

describe("Codevi P2.1: Typedef and Type Alias System", () => {
  it("supports basic primitive typedefs (uint, Integer, Decimal)", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      typedef unsigned int uint;
      typedef int Integer;
      typedef float Decimal;
      int main() {
        uint a = 100;
        Integer b = 200;
        Decimal c = 10.5;
        printf("%u,%d,%f", a, b, c);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("100,200,10.500000");
  });

  it("supports named struct typedefs interchangeable with struct Tag", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      typedef struct Student {
        int id;
        int marks;
      } Student;
      int main() {
        struct Student s1 = { 101, 95 };
        Student s2 = s1;
        s2.id = 102;
        printf("%d,%d,%d,%d", s1.id, s1.marks, s2.id, s2.marks);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("101,95,102,95");
  });

  it("supports separate forward typedef and struct definition", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      typedef struct Student Student;
      struct Student {
        int id;
        int marks;
      };
      int main() {
        Student s = { 101, 95 };
        printf("%d,%d", s.id, s.marks);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("101,95");
  });

  it("supports anonymous struct typedefs", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      typedef struct {
        int x;
        int y;
      } Point;
      int main() {
        Point p = { 10, 20 };
        Point *ptr = &p;
        ptr->x = 30;
        printf("%d,%d", p.x, p.y);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("30,20");
  });

  it("supports pointer and double-pointer typedefs", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      typedef struct Student { int id; } Student;
      typedef Student *StudentPtr;
      typedef Student **StudentDoublePtr;
      int main() {
        Student s = { 101 };
        StudentPtr ptr = &s;
        StudentDoublePtr dptr = &ptr;
        (*dptr)->id = 202;
        printf("%d,%d", s.id, ptr->id);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("202,202");
  });

  it("supports array typedefs for primitives and structs", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      typedef int IntegerArray[5];
      typedef struct { int id; int marks; } Student;
      typedef Student StudentArray[3];
      int main() {
        IntegerArray values = {1, 2, 3, 4, 5};
        StudentArray students = { {101, 80}, {102, 90}, {103, 95} };
        printf("%d,%d,%d", values[3], students[1].id, students[2].marks);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("4,102,95");
  });

  it("supports sizeof with struct, pointer, and array typedefs", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      typedef struct Student { int id; int marks; } Student;
      typedef int *IntPtr;
      typedef int IntegerArray[5];
      int main() {
        printf("%d,%d,%d,%d,%d",
          sizeof(Student) == sizeof(struct Student),
          sizeof(Student),
          sizeof(IntPtr) == sizeof(int *),
          sizeof(IntPtr),
          sizeof(IntegerArray));
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("1,8,1,4,20");
  });

  it("supports compatible re-typedef, nested scope shadowing, and rejects conflicting typedefs", async () => {
    const valid = await runCode(`
      #include <stdio.h>
      typedef int Num;
      typedef int Num;
      int main() {
        Num a = 10;
        {
          typedef float Num;
          Num b = 2.5;
          printf("%f,", b);
        }
        printf("%d", a);
        return 0;
      }
    `);
    expect(valid.outcome.error).toBeUndefined();
    expect(valid.output).toBe("2.500000,10");

    const conflict = await runCode(`
      typedef int Num;
      typedef float Num;
      int main() { return 0; }
    `);
    expect(conflict.outcome.error).toBeDefined();
    expect(conflict.outcome.error?.message).toMatch(/Conflicting typedef/i);
  });

  it("integrates with ExecutionEngine stepping and Declarations/Variables snapshots", async () => {
    const code = `
      typedef struct { int x; int y; } Point;
      int main() {
        Point p = { 3, 4 };
        Point *ptr = &p;
        ptr->y = 9;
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
    const last = [...steps].reverse().find((s) => s.variables["p"] && s.variables["ptr"]);
    expect(last).toBeDefined();
    expect(last!.structDefs?.["Point"]).toBeDefined();
  });
});
