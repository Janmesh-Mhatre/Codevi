import { Box, Table } from "lucide-react";
import { formatExecutionValue } from "../../execution/utils/formatValue";
import { formatAddress, type Address } from "../../memory/memory";
import type { ExecutionValue, HeapBlock } from "../../execution/models/executionTypes";
import type { StructDefinition, StructFieldDefinition } from "../../interpreter/types";

export interface DeclEntry {
  name: string;
  value: ExecutionValue;
  address?: Address;
}

function formatFieldType(field: StructFieldDefinition): string {
  const base =
    typeof field.type === "string"
      ? field.type
      : field.type.kind === "struct"
        ? `struct ${field.type.name}`
        : field.type.kind === "function-pointer"
          ? "fn (*)(...)"
          : `${formatCTypeName(field.type.pointee)} *`;
  if (field.dimensions && field.dimensions.length > 0) {
    return `${base}${field.dimensions.map((d) => `[${d}]`).join("")}`;
  }
  if (field.arraySize !== undefined) {
    return `${base}[${field.arraySize}]`;
  }
  return base;
}

function formatCTypeName(t: StructFieldDefinition["type"] | "void"): string {
  if (typeof t === "string") return t;
  if (t.kind === "struct") return `struct ${t.name}`;
  if (t.kind === "function-pointer") return "fn (*)(...)";
  return `${formatCTypeName(t.pointee)} *`;
}

function tryFormatCString(slots: ExecutionValue[]): string | null {
  if (slots.length === 0) return null;
  let chars = "";
  let sawNull = false;
  for (const s of slots) {
    if (s.kind !== "scalar" || typeof s.value !== "number") return null;
    if (s.value === 0) {
      sawNull = true;
      break;
    }
    if (s.value < 32 || s.value > 126) return null;
    chars += String.fromCharCode(s.value);
  }
  if (!sawNull && chars.length === 0) return null;
  return `"${chars}"`;
}

function getFieldSlotCount(field: StructFieldDefinition, structDefs?: Record<string, StructDefinition>): number {
  if (typeof field.type !== "string" && field.type.kind === "struct") {
    const nested = structDefs?.[field.type.name];
    return (nested?.slotCount ?? 1) * (field.arraySize ?? 1);
  }
  return field.arraySize ?? 1;
}

function getInitStatus(
  def: StructDefinition,
  baseSlotOffset: number,
  initFlags: boolean[] | undefined,
  structDefs?: Record<string, StructDefinition>,
): { status: "uninitialized" | "partial" | "initialized"; initializedFields: Set<string> } {
  const allFields = new Set(def.fields.map((f) => f.name));
  if (!initFlags) {
    return { status: "initialized", initializedFields: allFields };
  }

  const initializedFields = new Set<string>();
  for (const field of def.fields) {
    const count = getFieldSlotCount(field, structDefs);
    const start = baseSlotOffset + field.slotOffset;
    let anyInit = false;
    for (let i = 0; i < count; i++) {
      if (initFlags[start + i]) {
        anyInit = true;
        break;
      }
    }
    if (anyInit) initializedFields.add(field.name);
  }

  if (initializedFields.size === 0) {
    return { status: "uninitialized", initializedFields };
  }
  if (initializedFields.size < def.fields.length) {
    return { status: "partial", initializedFields };
  }
  return { status: "initialized", initializedFields };
}

interface StructMembersViewProps {
  def: StructDefinition;
  slots: ExecutionValue[];
  baseAddress: Address;
  baseSlotOffset: number;
  initFlags?: boolean[];
  structDefs?: Record<string, StructDefinition>;
  allEntries: DeclEntry[];
  heap: HeapBlock[];
  getAccessHighlight: (addr?: Address) => "read" | "write" | null;
}

function StructMembersView({
  def,
  slots,
  baseAddress,
  baseSlotOffset,
  initFlags,
  structDefs,
  allEntries,
  heap,
  getAccessHighlight,
}: StructMembersViewProps) {
  const { status, initializedFields } = getInitStatus(def, baseSlotOffset, initFlags, structDefs);

  if (status === "uninitialized") {
    return (
      <div className="px-2.5 py-2 text-xs font-mono text-fg-muted italic">
        Status: Uninitialized structure instance
      </div>
    );
  }

  const visibleFields =
    status === "partial"
      ? def.fields.filter((f) => initializedFields.has(f.name))
      : def.fields;

  return (
    <div className="px-2.5 py-1.5 flex flex-col gap-1.5 font-mono text-xs">
      {status === "partial" && (
        <div className="text-[10px] font-medium text-amber-400">
          Status: Partially initialized
        </div>
      )}

      {visibleFields.map((field) => {
        const absSlot = baseAddress.slot + field.slotOffset;
        const fieldAddr: Address = { ...baseAddress, slot: absSlot };
        const fieldSlotCount = getFieldSlotCount(field, structDefs);
        const fieldSlots = slots.slice(
          baseSlotOffset + field.slotOffset,
          baseSlotOffset + field.slotOffset + fieldSlotCount,
        );
        const typeStr = formatFieldType(field);
        const highlight = getAccessHighlight(fieldAddr);
        const accessBg =
          highlight === "write"
            ? "bg-[#f59e0b]/10 rounded px-1 -mx-1"
            : highlight === "read"
              ? "bg-[#22d3ee]/10 rounded px-1 -mx-1"
              : "";

        // Case 4: Nested structure
        if (typeof field.type !== "string" && field.type.kind === "struct") {
          const nestedDef = structDefs?.[field.type.name];
          return (
            <div
              key={field.name}
              className="mt-1 rounded border border-border/80 bg-surface-raised/60 overflow-hidden"
            >
              <div className="flex items-center justify-between gap-2 px-2 py-1 border-b border-border/60 bg-surface/50">
                <div className="flex items-center gap-1.5">
                  <span className="font-semibold text-fg">.{field.name}</span>
                  <span className="rounded bg-accent/15 px-1 py-0.5 text-[10px] text-accent">
                    {typeStr}
                  </span>
                </div>
                <span className="text-[10px] text-fg-muted">@{formatAddress(fieldAddr)}</span>
              </div>
              {nestedDef ? (
                <StructMembersView
                  def={nestedDef}
                  slots={slots}
                  baseAddress={fieldAddr}
                  baseSlotOffset={baseSlotOffset + field.slotOffset}
                  initFlags={initFlags}
                  structDefs={structDefs}
                  allEntries={allEntries}
                  heap={heap}
                  getAccessHighlight={getAccessHighlight}
                />
              ) : (
                <div className="px-2 py-1 text-[11px] text-fg-muted">
                  [{fieldSlots.map((v) => formatExecutionValue(v)).join(", ")}]
                </div>
              )}
            </div>
          );
        }

        // Case 2: Embedded array member (or char[N] string)
        if (field.arraySize !== undefined) {
          if (field.type === "char") {
            const cstr = tryFormatCString(fieldSlots);
            if (cstr !== null) {
              return (
                <div key={field.name} className={`flex items-center justify-between gap-3 ${accessBg}`}>
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="font-medium text-fg">.{field.name}</span>
                    <span className="text-[10px] text-fg-muted">@{formatAddress(fieldAddr)}</span>
                  </div>
                  <div className="flex items-center gap-1.5 text-right shrink-0">
                    <span className="text-fg-muted text-[11px]">{typeStr}</span>
                    <span className="text-fg font-medium">{cstr}</span>
                  </div>
                </div>
              );
            }
          }

          const is2D = !!field.dimensions && field.dimensions.length === 2;
          const rows = is2D ? field.dimensions![0] : 1;
          const cols = is2D ? field.dimensions![1] : field.arraySize;
          const gridCols = Math.min(cols, 5);

          return (
            <div key={field.name} className="mt-1 rounded border border-border/80 bg-surface/70 p-2">
              <div className="flex items-center justify-between border-b border-border/60 pb-1 mb-1.5 text-[11px]">
                <div className="flex items-center gap-1.5">
                  <Table size={11} className="text-accent" />
                  <span className="font-semibold text-fg">.{field.name}</span>
                  <span className="rounded bg-surface-raised px-1 py-0.5 text-[9px] text-fg-muted">
                    {typeStr}
                  </span>
                </div>
                <span className="text-[10px] text-accent">@{formatAddress(fieldAddr)}</span>
              </div>
              <div className="flex flex-col gap-1">
                {Array.from({ length: rows }).map((_, r) => (
                  <div
                    key={r}
                    className="grid gap-1"
                    style={{ gridTemplateColumns: `repeat(${gridCols}, minmax(0, 1fr))` }}
                  >
                    {Array.from({ length: cols }).map((__, c) => {
                      const idx = r * cols + c;
                      const elemVal = fieldSlots[idx] ?? { kind: "scalar" as const, type: "int", value: 0 };
                      const elemAddr: Address = { ...fieldAddr, slot: fieldAddr.slot + idx };
                      const elemHighlight = getAccessHighlight(elemAddr);
                      return (
                        <div
                          key={idx}
                          className={`rounded border px-1.5 py-1 text-center ${
                            elemHighlight === "write"
                              ? "border-[#f59e0b] bg-[#f59e0b]/15"
                              : elemHighlight === "read"
                                ? "border-[#22d3ee] bg-[#22d3ee]/15"
                                : "border-border/70 bg-surface-raised/60"
                          }`}
                        >
                          <div className="text-[9px] text-fg-muted">
                            {is2D ? `[${r}][${c}]` : `[${idx}]`}
                          </div>
                          <div className="text-xs font-semibold text-fg">
                            {formatExecutionValue(elemVal)}
                          </div>
                          <div className="text-[9px] text-fg-muted/70">@{formatAddress(elemAddr)}</div>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          );
        }

        // Case 3: Pointer member
        const cellVal = fieldSlots[0];
        if (typeof field.type !== "string" && field.type.kind === "pointer") {
          const isNull = !cellVal || cellVal.kind !== "pointer" || !cellVal.target;
          let targetName: string | null = null;
          let targetAddrStr: string | null = null;
          if (!isNull && cellVal.kind === "pointer" && cellVal.target) {
            targetAddrStr = formatAddress(cellVal.target);
            if (cellVal.target.space === "heap") {
              const heapBlock = heap.find((b) => b.address.id === cellVal.target!.id);
              targetName = heapBlock ? `${targetAddrStr}${heapBlock.active ? "" : " (freed)"}` : targetAddrStr;
            } else {
              const found = allEntries.find(
                (e) => e.address && formatAddress(e.address) === targetAddrStr,
              );
              targetName = found ? found.name : targetAddrStr;
            }
          }

          return (
            <div key={field.name} className={`flex flex-col gap-0.5 py-0.5 ${accessBg}`}>
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="font-medium text-fg">.{field.name}</span>
                  <span className="text-[10px] text-fg-muted">@{formatAddress(fieldAddr)}</span>
                </div>
                <div className="flex items-center gap-1.5 text-right shrink-0">
                  <span className="text-fg-muted text-[11px]">{typeStr}</span>
                  {isNull ? (
                    <span className="text-fg-muted">NULL</span>
                  ) : (
                    <span className="text-accent font-medium">
                      → {targetName} ({targetAddrStr})
                    </span>
                  )}
                </div>
              </div>
              <div className="text-[10px] text-fg-muted/80">
                Pointer member · {isNull ? "NULL pointer" : "References another variable"}
              </div>
            </div>
          );
        }

        // Case 1: Scalar member
        return (
          <div key={field.name} className={`flex items-center justify-between gap-3 ${accessBg}`}>
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="font-medium text-fg">.{field.name}</span>
              <span className="text-[10px] text-fg-muted">@{formatAddress(fieldAddr)}</span>
            </div>
            <div className="flex items-center gap-1.5 text-right shrink-0">
              <span className="text-fg-muted text-[11px]">{typeStr}</span>
              <span className="text-fg font-medium">
                {cellVal ? formatExecutionValue(cellVal) : "0"}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export interface StructInstanceCardProps {
  name: string;
  value: ExecutionValue & { kind: "pointer" };
  address?: Address;
  structDefs?: Record<string, StructDefinition>;
  initializedSlots?: Record<string, boolean[]>;
  allEntries: DeclEntry[];
  heap: HeapBlock[];
  getAccessHighlight: (addr?: Address) => "read" | "write" | null;
}

export function StructInstanceCard({
  name,
  value,
  address,
  structDefs,
  initializedSlots,
  allEntries,
  heap,
  getAccessHighlight,
}: StructInstanceCardProps) {
  const structName = value.type.replace(/^struct\s+/, "").replace(/\*+$/, "").trim();
  const def = structDefs?.[structName];
  const baseAddr = value.target ?? address ?? { space: "stack" as const, id: 0, slot: 0 };
  const addrStr = formatAddress(baseAddr);
  const initFlags = initializedSlots?.[addrStr];
  const slots = value.structValues ?? [];

  return (
    <div className="rounded border border-border bg-surface shadow-sm overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 border-b border-border/80 bg-surface-raised/60 font-mono text-xs">
        <div className="flex items-center gap-1.5">
          <Box size={12} className="text-accent" />
          <span className="font-semibold text-fg">{name}</span>
          <span className="text-[10px] text-fg-muted">@{addrStr}</span>
        </div>
        <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
          {def?.isUnion ? "union" : "struct"} {structName}
        </span>
      </div>

      {def ? (
        <StructMembersView
          def={def}
          slots={slots}
          baseAddress={baseAddr}
          baseSlotOffset={0}
          initFlags={initFlags}
          structDefs={structDefs}
          allEntries={allEntries}
          heap={heap}
          getAccessHighlight={getAccessHighlight}
        />
      ) : (
        <div className="px-2.5 py-1.5 font-mono text-xs text-fg-muted">
          [{slots.map((v) => formatExecutionValue(v)).join(", ")}]
        </div>
      )}
    </div>
  );
}

export interface StructArrayCardProps {
  name: string;
  value: ExecutionValue & { kind: "array" };
  address?: Address;
  structDefs?: Record<string, StructDefinition>;
  initializedSlots?: Record<string, boolean[]>;
  allEntries: DeclEntry[];
  heap: HeapBlock[];
  getAccessHighlight: (addr?: Address) => "read" | "write" | null;
}

export function StructArrayCard({
  name,
  value,
  address,
  structDefs,
  initializedSlots,
  allEntries,
  heap,
  getAccessHighlight,
}: StructArrayCardProps) {
  const structName = value.type.replace(/^struct\s+/, "").replace(/\[.*$/, "").trim();
  const def = structDefs?.[structName];
  const baseAddr = address ?? value.address;
  const baseAddrStr = formatAddress(baseAddr);
  const initFlags = initializedSlots?.[baseAddrStr];
  const slotCount = def?.slotCount ?? Math.max(1, Math.floor(value.values.length / Math.max(1, value.length)));

  return (
    <div className="rounded border border-border bg-surface p-2 shadow-sm">
      <div className="flex items-center justify-between border-b border-border/80 pb-1 mb-2 font-mono text-xs">
        <div className="flex items-center gap-1.5">
          <Table size={12} className="text-accent" />
          <span className="font-semibold text-fg">{name}</span>
          <span className="rounded bg-surface-raised px-1 py-0.5 text-[9px] text-fg-muted">
            {value.type}
          </span>
        </div>
        <div className="flex items-center gap-2 text-[10px]">
          <span className="text-fg-muted">{value.length} elements</span>
          <span className="text-accent font-medium">@{baseAddrStr}</span>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        {Array.from({ length: value.length }).map((_, idx) => {
          const elemOffset = idx * slotCount;
          const elemAddr: Address = { ...baseAddr, slot: baseAddr.slot + elemOffset };
          return (
            <div key={idx} className="rounded border border-border/80 bg-surface-raised/40 overflow-hidden">
              <div className="flex items-center justify-between gap-2 px-2 py-1 border-b border-border/60 bg-surface/60 font-mono text-[11px]">
                <div className="flex items-center gap-1.5">
                  <span className="font-semibold text-fg">[{idx}]</span>
                  <span className="text-[10px] text-fg-muted">@{formatAddress(elemAddr)}</span>
                </div>
                <span className="rounded bg-accent/15 px-1 py-0.5 text-[10px] text-accent">
                  {def?.isUnion ? "union" : "struct"} {structName}
                </span>
              </div>
              {def ? (
                <StructMembersView
                  def={def}
                  slots={value.values}
                  baseAddress={elemAddr}
                  baseSlotOffset={elemOffset}
                  initFlags={initFlags}
                  structDefs={structDefs}
                  allEntries={allEntries}
                  heap={heap}
                  getAccessHighlight={getAccessHighlight}
                />
              ) : (
                <div className="px-2 py-1 font-mono text-xs text-fg-muted">
                  [
                  {value.values
                    .slice(elemOffset, elemOffset + slotCount)
                    .map((v) => formatExecutionValue(v))
                    .join(", ")}
                  ]
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
