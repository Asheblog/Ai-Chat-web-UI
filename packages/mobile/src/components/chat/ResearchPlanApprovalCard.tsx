import { useRef, useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import type { ToolEvent } from "@aichat/shared/tool-events";

import type { ResearchPlanDecision } from "../../mobile-api-client";
import { radii, spacing, type AppTheme } from "../../theme/tokens";
import { Button, SurfaceCard } from "../ui/UiPrimitives";
import { getPendingResearchPlan } from "./research-plan-approval";

type OnDecision = (callId: string, decision: ResearchPlanDecision, feedback?: string) => Promise<unknown>;
const FEEDBACK_LIMIT = 2000;

export function ResearchPlanApprovalCard({ events, onDecision, theme }: {
  events: ToolEvent[];
  onDecision: OnDecision;
  theme: AppTheme;
}) {
  const pending = getPendingResearchPlan(events);
  return pending ? (
    <PendingPlanCard
      key={`${pending.callId}:${pending.revision ?? 0}`}
      pending={pending}
      onDecision={onDecision}
      theme={theme}
    />
  ) : null;
}

function PendingPlanCard({ pending, onDecision, theme }: {
  pending: NonNullable<ReturnType<typeof getPendingResearchPlan>>;
  onDecision: OnDecision;
  theme: AppTheme;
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
  const detailsStyle = [styles.detail, { color: theme.mutedForeground }];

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
    <SurfaceCard theme={theme} style={styles.card}>
      <Text accessibilityRole="header" style={[styles.title, { color: theme.foreground }]}>
        {unavailable ? "联网搜索不可用" : plan?.title || "研究计划"}
      </Text>
      {unavailable ? (
        <Text style={detailsStyle}>可基于已有知识继续，报告不会包含联网检索结果。</Text>
      ) : plan ? (
        <>
          <Text style={detailsStyle}>{plan.objective}</Text>
          {plan.sub_questions.map(({ question, keywords }, index) => (
            <View key={index} style={styles.question}>
              <Text style={[styles.detail, { color: theme.foreground }]}>{index + 1}. {question}</Text>
              {keywords?.length ? <Text style={detailsStyle}>{keywords.join(" · ")}</Text> : null}
            </View>
          ))}
          {plan.deliverable ? <Text style={detailsStyle}>交付：{plan.deliverable}</Text> : null}
          {plan.notes ? <Text style={detailsStyle}>{plan.notes}</Text> : null}
        </>
      ) : null}

      {adjusting && !submitted ? (
        <>
          <Text style={detailsStyle}>希望怎么调整？</Text>
          <TextInput
            accessibilityLabel="研究计划调整意见"
            editable={!disabled}
            maxLength={FEEDBACK_LIMIT}
            multiline
            onChangeText={setFeedback}
            placeholder="例如：补充过去三年的公开数据"
            placeholderTextColor={theme.mutedForeground}
            style={[styles.input, { color: theme.foreground, borderColor: theme.border, backgroundColor: theme.inputBackground }]}
            value={feedback}
          />
        </>
      ) : null}

      {error ? <Text accessibilityRole="alert" style={[styles.detail, { color: theme.danger }]}>{error}</Text> : null}
      {submitted ? (
        <Text accessibilityLiveRegion="polite" style={detailsStyle}>已提交，等待研究更新…</Text>
      ) : (
        <View style={styles.actions}>
          {adjusting ? (
            <>
              <Button theme={theme} label="提交调整" disabled={disabled || !feedback.trim()} loading={submitting === "adjust"} onPress={() => void submit("adjust")} />
              <Button theme={theme} label="返回" variant="secondary" disabled={disabled} onPress={() => { setAdjusting(false); setError(null); }} />
            </>
          ) : (
            <>
              <Button theme={theme} label={unavailable ? "基于已有知识继续" : "确认计划"} disabled={disabled} loading={submitting === (unavailable ? "continue" : "approve")} onPress={() => void submit(unavailable ? "continue" : "approve")} />
              {!unavailable ? <Button theme={theme} label="调整计划" variant="secondary" disabled={disabled} onPress={() => { setAdjusting(true); setError(null); }} /> : null}
              <Button theme={theme} label="取消研究" variant="ghost" disabled={disabled} loading={submitting === "cancel"} onPress={() => void submit("cancel")} />
            </>
          )}
        </View>
      )}
    </SurfaceCard>
  );
}

const styles = StyleSheet.create({
  card: { gap: spacing.sm, padding: spacing.md, marginBottom: spacing.sm },
  title: { fontSize: 16, lineHeight: 23, fontWeight: "700" },
  detail: { fontSize: 14, lineHeight: 21 },
  question: { gap: 2 },
  input: { minHeight: 80, borderWidth: 1, borderRadius: radii.md, padding: spacing.sm, fontSize: 14, lineHeight: 21, textAlignVertical: "top" },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
});
