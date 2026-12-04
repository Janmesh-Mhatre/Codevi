import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupParsedTrees, parseC, runCollectingSteps } from "../helpers/interpreterTestHelpers";

vi.mock("../../../src/parser/parserService", () => ({
  getCurrentTree: () => null,
  getLastDiagnostics: () => [],
}));

afterEach(() => {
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

describe("Codevi P2.2: Const-Qualified Pointers", () => {
  it("supports pointer to const (const int *ptr): allows reassignment, rejects *ptr write", async () => {
    const valid = await runCode(`
      #include <stdio.h>
      int main() {
        int a = 10, b = 20;
        const int *ptr = &a;
        int x = *ptr;
        ptr = &b;
        printf("%d,%d", x, *ptr);
        return 0;
      }
    `);
    expect(valid.outcome.error).toBeUndefined();
    expect(valid.output).toBe("10,20");

    const invalid = await runCode(`
      int main() {
        int a = 10;
        const int *ptr = &a;
        *ptr = 50;
        return 0;
      }
    `);
    expect(invalid.outcome.error).toBeDefined();
    expect(invalid.outcome.error?.message).toMatch(/pointer to const/i);
  });

  it("supports const pointer (int * const ptr): allows *ptr write, rejects reassignment", async () => {
    const valid = await runCode(`
      #include <stdio.h>
      int main() {
        int a = 10;
        int * const ptr = &a;
        *ptr = 50;
        printf("%d,%d", a, *ptr);
        return 0;
      }
    `);
    expect(valid.outcome.error).toBeUndefined();
    expect(valid.output).toBe("50,50");

    const invalid = await runCode(`
      int main() {
        int a = 10, b = 20;
        int * const ptr = &a;
        ptr = &b;
        return 0;
      }
    `);
    expect(invalid.outcome.error).toBeDefined();
    expect(invalid.outcome.error?.message).toMatch(/const-qualified variable/i);
  });

  it("supports const pointer to const (const int * const ptr): rejects both reassignment and *ptr write", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      int main() {
        int a = 42;
        const int * const ptr = &a;
        printf("%d", *ptr);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("42");

    const writeTarget = await runCode(`
      int main() {
        int a = 42;
        const int * const ptr = &a;
        *ptr = 99;
        return 0;
      }
    `);
    expect(writeTarget.outcome.error).toBeDefined();

    const reassignPtr = await runCode(`
      int main() {
        int a = 42, b = 10;
        const int * const ptr = &a;
        ptr = &b;
        return 0;
      }
    `);
    expect(reassignPtr.outcome.error).toBeDefined();
  });

  it("supports const structures and const structure pointers", async () => {
    const valid = await runCode(`
      #include <stdio.h>
      typedef struct { int id; int marks; } Student;
      int main() {
        const Student s = { 101, 95 };
        Student s2 = { 102, 88 };
        const Student *ptr = &s;
        int m1 = ptr->marks;
        ptr = &s2;
        printf("%d,%d", m1, ptr->marks);
        return 0;
      }
    `);
    expect(valid.outcome.error).toBeUndefined();
    expect(valid.output).toBe("95,88");

    const mutateConstStruct = await runCode(`
      typedef struct { int id; int marks; } Student;
      int main() {
        const Student s = { 101, 95 };
        s.marks = 100;
        return 0;
      }
    `);
    expect(mutateConstStruct.outcome.error).toBeDefined();

    const mutateViaConstPtr = await runCode(`
      typedef struct { int id; int marks; } Student;
      int main() {
        Student s = { 101, 95 };
        const Student *ptr = &s;
        ptr->marks = 100;
        return 0;
      }
    `);
    expect(mutateViaConstPtr.outcome.error).toBeDefined();
    expect(mutateViaConstPtr.outcome.error?.message).toMatch(/const-qualified structure/i);
  });

  it("supports const function parameters and rejects discarding const qualifier", async () => {
    const valid = await runCode(`
      #include <stdio.h>
      void display(const int *ptr) {
        printf("%d", *ptr);
      }
      int main() {
        int v = 77;
        display(&v);
        return 0;
      }
    `);
    expect(valid.outcome.error).toBeUndefined();
    expect(valid.output).toBe("77");

    const invalidWriteInFn = await runCode(`
      void bad(const int *ptr) {
        *ptr = 5;
      }
      int main() {
        int v = 77;
        bad(&v);
        return 0;
      }
    `);
    expect(invalidWriteInFn.outcome.error).toBeDefined();

    const discardConst = await runCode(`
      int main() {
        const int x = 5;
        int *p = &x;
        return *p;
      }
    `);
    expect(discardConst.outcome.error).toBeDefined();
    expect(discardConst.outcome.error?.message).toMatch(/discards const/i);
  });

  it("applies const to typedef pointer alias as const pointer (const IntPtr ptr)", async () => {
    const valid = await runCode(`
      #include <stdio.h>
      typedef int *IntPtr;
      int main() {
        int a = 10;
        const IntPtr ptr = &a;
        *ptr = 25;
        printf("%d", a);
        return 0;
      }
    `);
    expect(valid.outcome.error).toBeUndefined();
    expect(valid.output).toBe("25");

    const invalid = await runCode(`
      typedef int *IntPtr;
      int main() {
        int a = 10, b = 20;
        const IntPtr ptr = &a;
        ptr = &b;
        return 0;
      }
    `);
    expect(invalid.outcome.error).toBeDefined();
  });
});
