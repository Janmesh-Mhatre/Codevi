import type { Address } from "../../memory/memory";
import type { ExecutionValue } from "../../execution/models/executionTypes";
import type { StructDefinition, StructFieldDefinition } from "../../interpreter/types";

export function extractStructTag(typeStr: string): string {
  return typeStr.replace(/^struct\s+/, "").replace(/\[.*$/, "").replace(/\*+$/, "").trim();
}

export function isStructArrayType(typeStr: string): boolean {
  return /^struct\s+\w+\[/.test(typeStr);
}

export function getCanonicalStructAddress(
  value: ExecutionValue,
  fallbackAddr?: Address,
): Address | undefined {
  if (value.kind === "pointer" && value.target) {
    return value.target;
  }
  return fallbackAddr;
}

function formatCType(t: StructFieldDefinition["type"] | "void"): string {
  if (typeof t === "string") return t;
  if (t.kind === "struct") return `struct ${t.name}`;
  if (t.kind === "function-pointer") return "fn (*)(...)";
  return `${formatCType(t.pointee)} *`;
}

export function formatMemberType(field: StructFieldDefinition): string {
  const base = formatCType(field.type);
  if (field.dimensions && field.dimensions.length > 0) {
    return `${base}${field.dimensions.map((d) => `[${d}]`).join("")}`;
  }
  if (field.arraySize !== undefined) {
    return `${base}[${field.arraySize}]`;
  }
  return base;
}

export function getMemberSlotCount(
  field: StructFieldDefinition,
  structDefs?: Record<string, StructDefinition>,
): number {
  if (typeof field.type !== "string" && field.type.kind === "struct") {
    const nested = structDefs?.[field.type.name];
    return (nested?.slotCount ?? 1) * (field.arraySize ?? 1);
  }
  return field.arraySize ?? 1;
}

export interface StructMemberEntry {
  path: string;
  name: string;
  typeStr: string;
  depth: number;
  address?: Address;
  kind: "scalar" | "pointer" | "struct" | "array";
  value?: ExecutionValue;
  arrayValues?: ExecutionValue[];
  is2D?: boolean;
  rows?: number;
  cols?: number;
  pointerTarget?: Address | null;
  collapsed?: boolean;
}

export function buildStructMemberEntries(
  def: StructDefinition,
  slots: ExecutionValue[],
  baseAddress: Address | undefined,
  structDefs: Record<string, StructDefinition> | undefined,
  collapsedPaths: Set<string>,
  prefix: string,
  baseSlotOffset = 0,
  startDepth = 1,
): StructMemberEntry[] {
  const out: StructMemberEntry[] = [];

  function walk(
    currentDef: StructDefinition,
    currentAddr: Address | undefined,
    slotOffset: number,
    depth: number,
    pathPrefix: string,
  ) {
    if (depth > 8) return;

    for (const field of currentDef.fields) {
      const path = `${pathPrefix}.${field.name}`;
      const fieldAddr: Address | undefined = currentAddr
        ? { ...currentAddr, slot: currentAddr.slot + field.slotOffset }
        : undefined;
      const absOffset = slotOffset + field.slotOffset;
      const slotCount = getMemberSlotCount(field, structDefs);
      const fieldSlots = slots.slice(absOffset, absOffset + slotCount);
      const typeStr = formatMemberType(field);

      if (typeof field.type !== "string" && field.type.kind === "struct" && field.arraySize === undefined) {
        const collapsed = collapsedPaths.has(path);
        out.push({
          path,
          name: `.${field.name}`,
          typeStr,
          depth,
          address: fieldAddr,
          kind: "struct",
          collapsed,
        });
        const nestedDef = structDefs?.[field.type.name];
        if (!collapsed && nestedDef) {
          walk(nestedDef, fieldAddr, absOffset, depth + 1, path);
        }
        continue;
      }

      if (field.arraySize !== undefined) {
        const is2D = !!field.dimensions && field.dimensions.length === 2;
        const rows = is2D ? field.dimensions![0] : 1;
        const cols = is2D ? field.dimensions![1] : field.arraySize;
        out.push({
          path,
          name: `.${field.name}`,
          typeStr,
          depth,
          address: fieldAddr,
          kind: "array",
          arrayValues: fieldSlots,
          is2D,
          rows,
          cols,
        });
        continue;
      }

      if (typeof field.type !== "string" && field.type.kind === "pointer") {
        const val = fieldSlots[0];
        const pointerTarget = val && val.kind === "pointer" ? val.target : null;
        out.push({
          path,
          name: `.${field.name}`,
          typeStr,
          depth,
          address: fieldAddr,
          kind: "pointer",
          value: val ?? { kind: "pointer", type: typeStr, target: null },
          pointerTarget,
        });
        continue;
      }

      out.push({
        path,
        name: `.${field.name}`,
        typeStr,
        depth,
        address: fieldAddr,
        kind: "scalar",
        value: fieldSlots[0] ?? { kind: "scalar", type: "int", value: 0 },
      });
    }
  }

  walk(def, baseAddress, baseSlotOffset, startDepth, prefix);
  return out;
}
