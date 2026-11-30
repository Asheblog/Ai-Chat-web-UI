import type { ResearchPlanPayload } from "@aichat/shared/chat-stream-contract";
import type { ToolEvent } from "@aichat/shared/tool-events";

export type PendingResearchPlan = {
  callId: string;
  kind: "plan" | "search_unavailable";
  plan?: ResearchPlanPayload;
  revision?: number;
};

/** Use call identity only for the live approval, not for merging timeline records. */
export function getPendingResearchPlan(events: ToolEvent[]): PendingResearchPlan | null {
  const settled = new Set<string>();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.tool !== "research_plan") continue;
    const callId = event.callId || event.id;
    if (!callId || settled.has(callId)) continue;
    settled.add(callId);
    const { approval, plan } = event.details ?? {};
    if (event.phase !== "pending_approval" || event.status !== "pending" || approval?.decision) continue;
    if (approval?.kind === "search_unavailable") {
      return { callId, kind: approval.kind, plan: undefined, revision: approval.revision };
    }
    if (approval?.kind === "plan" && plan && Array.isArray(plan.sub_questions)) {
      return { callId, kind: approval.kind, plan, revision: approval.revision };
    }
  }
  return null;
}
