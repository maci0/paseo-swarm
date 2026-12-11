// Provider-native subagents (Claude Task/Agent, Codex, Antigravity) reach Paseo as
// `tool_call` timeline rows whose detail type is `sub_agent`.

export type NativeStatus = "running" | "completed" | "failed" | "canceled";

export interface NativeSubagent {
  readonly callId: string;
  readonly kind: string;
  readonly description: string;
  readonly status: NativeStatus;
  readonly actions: number;
  readonly time: string;
  /** The subagent's own output, when the provider reports one. */
  readonly result: string;
}

export interface TimelineEntryLike {
  readonly item: unknown;
  readonly timestamp?: string;
  readonly turnId?: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const STATUSES: readonly string[] = ["running", "completed", "failed", "canceled"];

/** Newest row per callId wins, so a completed row replaces its running row; time stays the first row's. */
export function nativeSubagents(entries: readonly TimelineEntryLike[]): NativeSubagent[] {
  const byCall = new Map<string, NativeSubagent>();
  for (const { item, timestamp } of entries) {
    if (!isRecord(item) || item.type !== "tool_call" || typeof item.callId !== "string") continue;
    const detail = item.detail;
    if (!isRecord(detail) || detail.type !== "sub_agent") continue;
    const status =
      typeof item.status === "string" && STATUSES.includes(item.status) ? (item.status as NativeStatus) : "running";
    byCall.set(item.callId, {
      callId: item.callId,
      kind: typeof detail.subAgentType === "string" ? detail.subAgentType : String(item.name ?? "subagent"),
      description: typeof detail.description === "string" ? detail.description : "",
      status,
      actions: Array.isArray(detail.actions) ? detail.actions.length : 0,
      time: byCall.get(item.callId)?.time ?? timestamp ?? "",
      result: typeof detail.log === "string" ? detail.log.trim() : "",
    });
  }
  return [...byCall.values()];
}
