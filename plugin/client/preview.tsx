import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { buildRpc } from "../shared/contracts";
import { Banner, Button, Chip, Metric } from "./atoms";
import { budgetState, buildSummary, cacheLabel, errorMessage, formatPct, formatTokens, queryKeys, type InspectResult } from "./format";
import { MONO, type Theme } from "./styles";

/** Rendering a whole 512 KiB slice in one Text stalls native; the full output is in `_ctx/` after Build. */
const PREVIEW_MAX_CHARS = 60_000;

export function PreviewPane({
  theme,
  workspaceId,
  source,
  inspect,
  target,
  onTarget,
}: {
  theme: Theme;
  workspaceId: string;
  source: string;
  inspect: InspectResult;
  target: string | null;
  onTarget: (t: string) => void;
}) {
  const c = theme.colors;
  const qc = useQueryClient();
  const build = useRpc(buildRpc);
  const mutation = useMutation({
    mutationFn: () => build({ workspaceId, source }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: queryKeys.list(workspaceId) }),
  });

  const current = inspect.targets.find((t) => t.target === target) ?? inspect.targets[0];
  const budget = current ? budgetState(current) : null;
  const content = current?.content ?? "";
  const clipped = content.length > PREVIEW_MAX_CHARS;

  return (
    <View style={{ flex: 1, minHeight: 0, gap: 10 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {inspect.targets.map((t) => (
          <Chip key={t.target} theme={theme} label={`${t.target} · ${formatTokens(t.tokens)}`} selected={t.target === current?.target} onPress={() => onTarget(t.target)} />
        ))}
      </View>

      {current ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 16, rowGap: 8 }}>
          <Metric theme={theme} label="Tokens" value={formatTokens(current.tokens)} />
          <Metric theme={theme} label="Saved (all targets)" value={formatPct(inspect.stats.savingsPct)} tone="ok" />
          <Metric theme={theme} label="Cache prefix" value={cacheLabel(current)} tone={current.cacheEligible ? "ok" : "muted"} />
          <Metric theme={theme} label="Deduped" value={String(current.dedupedBlocks)} />
          {budget ? <Metric theme={theme} label="Budget" value={budget.label} tone={budget.tone === "over" ? "danger" : budget.tone === "warn" ? "warn" : "ok"} /> : null}
        </View>
      ) : (
        <Text style={{ fontSize: 13, color: c.foregroundMuted }}>This file declares no targets.</Text>
      )}

      {inspect.warnings.length > 0 ? (
        <View style={{ gap: 4 }}>
          {inspect.warnings.map((w, i) => (
            <Text key={`${w.code}-${i}`} style={{ fontSize: 12, color: c.statusWarning }}>
              {`${w.code}${w.target ? ` (${w.target})` : ""}${w.line ? ` L${w.line}` : ""}: ${w.message}`}
            </Text>
          ))}
        </View>
      ) : null}

      <ScrollView
        style={{ flex: 1, minHeight: 120, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}
        contentContainerStyle={{ padding: 10 }}
      >
        <Text selectable style={{ fontFamily: MONO, fontSize: 12, lineHeight: 17, color: c.foreground }}>
          {clipped ? content.slice(0, PREVIEW_MAX_CHARS) : content || "(empty slice)"}
        </Text>
        {clipped ? <Text style={{ marginTop: 8, fontSize: 12, color: c.foregroundMuted }}>{`Preview truncated: ${content.length - PREVIEW_MAX_CHARS} more characters.`}</Text> : null}
      </ScrollView>

      {mutation.isError ? <Banner theme={theme} tone="danger" onDismiss={() => mutation.reset()}>{errorMessage(mutation.error)}</Banner> : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <Button theme={theme} primary label={mutation.isPending ? "Building…" : "Build _ctx/"} disabled={mutation.isPending} onPress={() => mutation.mutate()} />
        {mutation.data ? (
          <Text numberOfLines={2} style={{ flex: 1, fontSize: 12, color: c.foregroundMuted }}>
            {buildSummary(mutation.data)}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
