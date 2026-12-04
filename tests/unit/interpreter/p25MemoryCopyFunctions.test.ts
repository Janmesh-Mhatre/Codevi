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

describe("Codevi P2.5: Memory-Copying Functions (memcpy & memmove)", () => {
  it("supports memcpy on primitive arrays", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      #include <string.h>
      int main() {
        int source[3] = {10, 20, 30};
        int destination[3] = {0, 0, 0};
        memcpy(destination, source, sizeof(source));
        for (int i = 0; i < 3; i++) {
          printf("%d ", destination[i]);
        }
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("10 20 30 ");
  });

  it("supports memmove on overlapping array regions", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      #include <string.h>
      int main() {
        int values[5] = {1, 2, 3, 4, 5};
        memmove(&values[1], &values[0], 4 * sizeof(int));
        for (int i = 0; i < 5; i++) {
          printf("%d ", values[i]);
        }
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("1 1 2 3 4 ");
  });

  it("supports memcpy on structs, unions, and dynamic heap allocations", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      #include <stdlib.h>
      #include <string.h>
      typedef struct { int id; int marks; } Student;
      typedef union { int n; char c; } Data;
      int main() {
        Student a = { 101, 95 };
        Student b;
        memcpy(&b, &a, sizeof(Student));

        Student *heapCopy = malloc(sizeof(Student));
        memcpy(heapCopy, &a, sizeof(Student));

        Data u1; u1.n = 77;
        Data u2;
        memcpy(&u2, &u1, sizeof(Data));

        printf("%d,%d,%d,%d,%d", b.id, b.marks, heapCopy->id, heapCopy->marks, u2.n);
        free(heapCopy);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("101,95,101,95,77");
  });

  it("rejects overlapping memcpy, out-of-bounds copy, NULL pointers, freed memory, and const destinations", async () => {
    const overlap = await runCode(`
      #include <string.h>
      int main() {
        int values[5] = {1, 2, 3, 4, 5};
        memcpy(&values[1], &values[0], 4 * sizeof(int));
        return 0;
      }
    `);
    expect(overlap.outcome.error).toBeDefined();
    expect(overlap.outcome.error?.message).toMatch(/overlap/i);

    const oob = await runCode(`
      #include <string.h>
      int main() {
        int a[4] = {1, 2, 3, 4};
        int b[2] = {0, 0};
        memcpy(b, a, sizeof(a));
        return 0;
      }
    `);
    expect(oob.outcome.error).toBeDefined();
    expect(oob.outcome.error?.message).toMatch(/exceeds destination allocation bounds/i);

    const nullSrc = await runCode(`
      #include <string.h>
      int main() {
        int a[2] = {0, 0};
        memcpy(a, NULL, sizeof(a));
        return 0;
      }
    `);
    expect(nullSrc.outcome.error).toBeDefined();
    expect(nullSrc.outcome.error?.message).toMatch(/NULL/i);

    const freed = await runCode(`
      #include <stdlib.h>
      #include <string.h>
      int main() {
        int *p = malloc(2 * sizeof(int));
        int dst[2] = {0, 0};
        free(p);
        memcpy(dst, p, 2 * sizeof(int));
        return 0;
      }
    `);
    expect(freed.outcome.error).toBeDefined();
    expect(freed.outcome.error?.message).toMatch(/Use after free/i);

    const constDst = await runCode(`
      #include <string.h>
      int main() {
        int src[2] = {1, 2};
        const int dst[2] = {0, 0};
        memcpy(dst, src, sizeof(src));
        return 0;
      }
    `);
    expect(constDst.outcome.error).toBeDefined();
    expect(constDst.outcome.error?.message).toMatch(/const/i);
  });
});
