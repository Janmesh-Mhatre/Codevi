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

describe("Codevi P2.3: Void Pointers and Type Casting", () => {
  it("stores object pointers in void* and casts back without losing address", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      int main() {
        int number = 100;
        float decimal = 10.5;
        void *ptr;
        ptr = &number;
        int *intPtr = (int *)ptr;
        ptr = &decimal;
        float *floatPtr = (float *)ptr;
        printf("%d,%f", *intPtr, *floatPtr);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("100,10.500000");
  });

  it("supports struct pointer casting through void* and malloc", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      #include <stdlib.h>
      typedef struct { int id; int marks; } Student;
      int main() {
        Student s = { 101, 95 };
        void *generic = &s;
        Student *ptr = (Student *)generic;

        void *mem = malloc(sizeof(Student));
        Student *dyn = (Student *)mem;
        dyn->id = 202;
        dyn->marks = 88;
        printf("%d,%d,%d,%d", ptr->id, ptr->marks, dyn->id, dyn->marks);
        free(mem);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("101,95,202,88");
  });

  it("supports NULL conversions and scalar casts", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      int main() {
        void *p = NULL;
        int *q = (int *)0;
        int truncated = (int)3.9;
        printf("%d,%d,%d", p == NULL, q == NULL, truncated);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("1,1,3");
  });

  it("rejects direct dereference and pointer arithmetic on void*", async () => {
    const derefRead = await runCode(`
      int main() {
        int x = 10;
        void *ptr = &x;
        return *ptr;
      }
    `);
    expect(derefRead.outcome.error).toBeDefined();
    expect(derefRead.outcome.error?.message).toMatch(/void\*/i);

    const derefWrite = await runCode(`
      int main() {
        int x = 10;
        void *ptr = &x;
        *ptr = 20;
        return 0;
      }
    `);
    expect(derefWrite.outcome.error).toBeDefined();
    expect(derefWrite.outcome.error?.message).toMatch(/void\*/i);

    const arith = await runCode(`
      int main() {
        int arr[3] = {1, 2, 3};
        void *ptr = arr;
        ptr = ptr + 1;
        return 0;
      }
    `);
    expect(arith.outcome.error).toBeDefined();
    expect(arith.outcome.error?.message).toMatch(/void\*/i);
  });

  it("rejects incompatible non-void pointer initialization and incomplete void variable", async () => {
    const incompat = await runCode(`
      int main() {
        int x = 5;
        float *fp = &x;
        return 0;
      }
    `);
    expect(incompat.outcome.error).toBeDefined();
    expect(incompat.outcome.error?.message).toMatch(/Incompatible pointer/i);

    const voidVar = await runCode(`
      int main() {
        void x;
        return 0;
      }
    `);
    expect(voidVar.outcome.error).toBeDefined();
    expect(voidVar.outcome.error?.message).toMatch(/void/i);
  });
});
