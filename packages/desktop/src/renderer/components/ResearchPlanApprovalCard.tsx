import type { ToolEvent } from "@aichat/shared/tool-events";
import { useRef, useState } from "react";
import type { ResearchPlanDecision } from "../../shared/types";
import { getPendingResearchPlan } from "../domain/research-plan-approval";
import { Button } from "./common/Primitives";

type OnDecision = (
  callId: string,
  decision: ResearchPlanDecision,
  feedback?: string,
) => Promise<unknown>;

const FEEDBACK_LIMIT = 2000;

export function ResearchPlanApprovalCard({
  events,
  onDecision,
}: {
  events: ToolEvent[];
  onDecision: OnDecision;
}) {
  const pending = getPendingResearchPlan(events);
  return pending ? (
    <PendingPlanCard
      key={`${pending.callId}:${pending.revision ?? 0}`}
      onDecision={onDecision}
      pending={pending}
    />
  ) : null;
}

function PendingPlanCard({
  pending,
  onDecision,
}: {
  pending: NonNullable<ReturnType<typeof getPendingResearchPlan>>;
  onDecision: OnDecision;
}) {
  const [adjusting, setAdjusting] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [submitting, setSubmitting] = useState<ResearchPlanDecision | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decisionLocked = useRef(false);

  const unavailable = pending.kind === "search_unavailable";
  const plan = pending.plan;
  const disabled = Boolean(submitting || submitted);

  async function submit(decision: ResearchPlanDecision) {
    const notes = feedback.trim();
    if (decisionLocked.current || (decision === "adjust" && !notes)) return;
    decisionLocked.current = true;
    setSubmitting(decision);
    setError(null);
    try {
      await onDecision(pending.callId, decision, decision === "adjust" ? notes : undefined);
      setSubmitted(true);
    } catch (err) {
      decisionLocked.current = false;
      setError(err instanceof Error ? err.message : "未能提交，请重试。");
    } finally {
      setSubmitting(null);
    }
  }

  return (
    <div className="research-plan-card">
      <h3 className="research-plan-title">
        {unavailable ? "联网搜索不可用" : plan?.title || "研究计划"}
      </h3>

      {unavailable ? (
        <p className="research-plan-detail">
          可基于已有知识继续，报告不会包含联网检索结果。
        </p>
      ) : plan ? (
        <>
          <p className="research-plan-detail">{plan.objective}</p>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {plan.sub_questions.map(({ question, keywords }, index) => (
              <div key={index} style={{ fontSize: 13 }}>
                <div style={{ fontWeight: 600, color: "var(--fg)" }}>
                  {index + 1}. {question}
                </div>
                {keywords?.length ? (
                  <div style={{ fontSize: 12, color: "var(--tertiary-fg)" }}>
                    {keywords.join(" · ")}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
          {plan.deliverable ? (
            <p className="research-plan-detail">交付：{plan.deliverable}</p>
          ) : null}
          {plan.notes ? <p className="research-plan-detail">{plan.notes}</p> : null}
        </>
      ) : null}

      {adjusting && !submitted ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <label className="field-label" htmlFor={`plan-adjust-${pending.callId}`}>
            希望怎么调整？
          </label>
          <textarea
            aria-label="研究计划调整意见"
            className="research-plan-textarea"
            disabled={disabled}
            id={`plan-adjust-${pending.callId}`}
            maxLength={FEEDBACK_LIMIT}
            onChange={(e) => setFeedback(e.target.value)}
            placeholder="例如：补充过去三年的公开数据"
            value={feedback}
          />
        </div>
      ) : null}

      {error ? (
        <div className="notice-banner notice-banner--error" role="alert">
          <span>{error}</span>
        </div>
      ) : null}

      {submitted ? (
        <p className="research-plan-detail" role="status">
          已提交，等待研究更新…
        </p>
      ) : (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {adjusting ? (
            <>
              <Button
                disabled={disabled || !feedback.trim()}
                label="提交调整"
                loading={submitting === "adjust"}
                onClick={() => void submit("adjust")}
              />
              <Button
                disabled={disabled}
                label="返回"
                onClick={() => {
                  setAdjusting(false);
                  setError(null);
                }}
                variant="secondary"
              />
            </>
          ) : (
            <>
              <Button
                disabled={disabled}
                label={unavailable ? "基于已有知识继续" : "确认计划"}
                loading={submitting === (unavailable ? "continue" : "approve")}
                onClick={() => void submit(unavailable ? "continue" : "approve")}
              />
              {!unavailable ? (
                <Button
                  disabled={disabled}
                  label="调整计划"
                  onClick={() => {
                    setAdjusting(true);
                    setError(null);
                  }}
                  variant="secondary"
                />
              ) : null}
              <Button
                disabled={disabled}
                label="取消研究"
                loading={submitting === "cancel"}
                onClick={() => void submit("cancel")}
                variant="ghost"
              />
            </>
          )}
        </div>
      )}
    </div>
  );
}
