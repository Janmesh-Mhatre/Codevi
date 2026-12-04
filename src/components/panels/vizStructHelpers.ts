import type { Address } from "../../memory/memory";
import type { ExecutionValue } from "../../execution/models/executionTypes";
import type { StructDefinition, StructFieldDefinition } from "../../interpreter/types";
import { formatExecutionValue } from "../../execution/utils/formatValue";

export const STRUCT_HEADER_H = 24;
export const STRUCT_ROW_H = 20;
export const STRUCT_ARRAY_HEADER_H = 18;
export const STRUCT_ARRAY_ROW_H = 24;
export const STRUCT_CARD_PAD_B = 6;
export const MAX_NESTED_DEPTH = 6;

export type StructVisualRow =
  | {
      kind: "scalar";
      path: string;
      depth: number;
      label: string;
      typeStr: string;
      valueStr: string;
      addr: Address;
      yOffset: number;
      height: number;
    }
  | {
      kind: "pointer";
      path: string;
      depth: number;
      label: string;
      typeStr: string;
      target: Address | null;
      addr: Address;
      yOffset: number;
      height: number;
    }
  | {
      kind: "nested-header";
      path: string;
      depth: number;
      label: string;
      typeStr: string;
      addr: Address;
      collapsed: boolean;
      yOffset: number;
      height: number;
    }
  | {
      kind: "array";
      path: string;
      depth: number;
      label: string;
      typeStr: string;
      addr: Address;
      is2D: boolean;
      rows: number;
      cols: number;
      values: ExecutionValue[];
      yOffset: number;
      height: number;
    };

function formatCType(t: StructFieldDefinition["type"] | "void"): string {
  if (typeof t === "string") return t;
  if (t.kind === "struct") return `struct ${t.name}`;
  if (t.kind === "function-pointer") return "fn (*)(...)";
  return `${formatCType(t.pointee)} *`;
}

export function formatStructFieldType(field: StructFieldDefinition): string {
  const base = formatCType(field.type);
  if (field.dimensions && field.dimensions.length > 0) {
    return `${base}${field.dimensions.map((d) => `[${d}]`).join("")}`;
  }
  if (field.arraySize !== undefined) {
    return `${base}[${field.arraySize}]`;
  }
  return base;
}

export function getStructFieldSlotCount(
  field: StructFieldDefinition,
  structDefs?: Record<string, StructDefinition>,
): number {
  if (typeof field.type !== "string" && field.type.kind === "struct") {
    const nested = structDefs?.[field.type.name];
    return (nested?.slotCount ?? 1) * (field.arraySize ?? 1);
  }
  return field.arraySize ?? 1;
}

export interface BuiltStructLayout {
  rows: StructVisualRow[];
  totalHeight: number;
}

export function buildStructVisualRows(
  def: StructDefinition,
  slots: ExecutionValue[],
  baseAddr: Address,
  structDefs: Record<string, StructDefinition> | undefined,
  collapsedPaths: Set<string>,
  varName: string,
): BuiltStructLayout {
  const out: StructVisualRow[] = [];
  let cursorY = STRUCT_HEADER_H;

  function walk(
    currentDef: StructDefinition,
    currentAddr: Address,
    slotOffset: number,
    depth: number,
    prefix: string,
  ) {
    if (depth > MAX_NESTED_DEPTH) return;

    for (const field of currentDef.fields) {
      const path = `${prefix}.${field.name}`;
      const fieldAddr: Address = { ...currentAddr, slot: currentAddr.slot + field.slotOffset };
      const absOffset = slotOffset + field.slotOffset;
      const slotCount = getStructFieldSlotCount(field, structDefs);
      const fieldSlots = slots.slice(absOffset, absOffset + slotCount);
      const typeStr = formatStructFieldType(field);

      // Nested struct (non-array)
      if (typeof field.type !== "string" && field.type.kind === "struct" && field.arraySize === undefined) {
        const collapsed = collapsedPaths.has(path);
        out.push({
          kind: "nested-header",
          path,
          depth,
          label: `.${field.name}`,
          typeStr,
          addr: fieldAddr,
          collapsed,
          yOffset: cursorY,
          height: STRUCT_ROW_H,
        });
        cursorY += STRUCT_ROW_H;
        const nestedDef = structDefs?.[field.type.name];
        if (!collapsed && nestedDef) {
          walk(nestedDef, fieldAddr, absOffset, depth + 1, path);
        }
        continue;
      }

      // Embedded array (1D or 2D)
      if (field.arraySize !== undefined) {
        const is2D = !!field.dimensions && field.dimensions.length === 2;
        const rows = is2D ? field.dimensions![0] : 1;
        const cols = is2D ? field.dimensions![1] : field.arraySize;
        const height = STRUCT_ARRAY_HEADER_H + rows * STRUCT_ARRAY_ROW_H + 4;
        out.push({
          kind: "array",
          path,
          depth,
          label: `.${field.name}`,
          typeStr,
          addr: fieldAddr,
          is2D,
          rows,
          cols,
          values: fieldSlots,
          yOffset: cursorY,
          height,
        });
        cursorY += height;
        continue;
      }

      // Pointer member
      if (typeof field.type !== "string" && field.type.kind === "pointer") {
        const val = fieldSlots[0];
        const target = val && val.kind === "pointer" ? val.target : null;
        out.push({
          kind: "pointer",
          path,
          depth,
          label: `.${field.name}`,
          typeStr,
          target,
          addr: fieldAddr,
          yOffset: cursorY,
          height: STRUCT_ROW_H,
        });
        cursorY += STRUCT_ROW_H;
        continue;
      }

      // Scalar member
      const val = fieldSlots[0];
      out.push({
        kind: "scalar",
        path,
        depth,
        label: `.${field.name}`,
        typeStr,
        valueStr: val ? formatExecutionValue(val) : "0",
        addr: fieldAddr,
        yOffset: cursorY,
        height: STRUCT_ROW_H,
      });
      cursorY += STRUCT_ROW_H;
    }
  }

  walk(def, baseAddr, 0, 0, varName);
  return { rows: out, totalHeight: Math.max(44, cursorY + STRUCT_CARD_PAD_B) };
}

export function extractStructName(typeStr: string): string {
  return typeStr.replace(/^struct\s+/, "").replace(/\[.*$/, "").replace(/\*+$/, "").trim();
}

export interface MemberAnchor {
  x: number;
  y: number;
}

/**
 * Computes the outgoing connection anchor point for a structure pointer member row
 * from the parent card's position/width and the member row's vertical offset/height.
 */
export function getStructMemberAnchor(
  cardX: number,
  cardY: number,
  cardW: number,
  row: { yOffset: number; height: number },
): MemberAnchor {
  return {
    x: cardX + cardW,
    y: cardY + row.yOffset + row.height / 2,
  };
}
