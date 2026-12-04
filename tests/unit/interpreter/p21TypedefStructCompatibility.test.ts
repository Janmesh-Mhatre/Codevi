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

describe("Codevi P2.1: Typedef Compatibility with P0 & P1 Structure Features", () => {
  it("supports self-referential structures via forward typedef and combined typedef", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      typedef struct Node Node;
      struct Node {
        int data;
        Node *next;
      };
      int main() {
        Node a = { 10, NULL };
        Node b = { 20, &a };
        printf("%d,%d", b.data, b.next->data);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("20,10");
  });

  it("supports nested struct typedefs, designated initializers, and shallow assignment", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      typedef struct { int day; int month; } Date;
      typedef struct {
        int id;
        Date dob;
        int scores[2];
      } Student;
      int main() {
        Student s1 = { .id = 1, .dob = { 15, 8 }, .scores = { 88, 92 } };
        Student s2 = s1;
        s2.dob.day = 20;
        s2.scores[0] = 99;
        printf("%d,%d,%d,%d", s1.dob.day, s1.scores[0], s2.dob.day, s2.scores[0]);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("15,88,20,99");
  });

  it("supports dynamic struct arrays, dynamic pointer arrays, and pointer arithmetic with typedefs", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      #include <stdlib.h>
      typedef struct { int id; int marks; } Student;
      typedef Student *StudentPtr;
      int main() {
        Student *arr = malloc(3 * sizeof(Student));
        arr[0].id = 1; arr[0].marks = 70;
        arr[1].id = 2; arr[1].marks = 80;
        arr[2].id = 3; arr[2].marks = 90;
        StudentPtr p = arr;
        p += 2;
        StudentPtr *ptrs = malloc(2 * sizeof(StudentPtr));
        ptrs[0] = &arr[0];
        ptrs[1] = p;
        printf("%d,%d,%d", ptrs[0]->marks, (*ptrs[1]).id, p - arr);
        free(ptrs);
        free(arr);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("70,3,2");
  });

  it("supports struct typedefs in function parameters, return values, and explicit deep copy", async () => {
    const { outcome, output } = await runCode(`
      #include <stdio.h>
      #include <stdlib.h>
      typedef struct { int id; int *marks; } Record;
      typedef Record *RecordPtr;
      Record makeRecord(int id, int m) {
        Record r;
        r.id = id;
        r.marks = malloc(sizeof(int));
        *r.marks = m;
        return r;
      }
      void bumpMarks(RecordPtr r, int delta) {
        *r->marks += delta;
      }
      int main() {
        Record r1 = makeRecord(1, 80);
        Record r2 = r1;
        r2.marks = malloc(sizeof(int));
        *r2.marks = *r1.marks;
        bumpMarks(&r2, 15);
        printf("%d,%d", *r1.marks, *r2.marks);
        free(r1.marks);
        free(r2.marks);
        return 0;
      }
    `);
    expect(outcome.error).toBeUndefined();
    expect(output).toBe("80,95");
  });
});
