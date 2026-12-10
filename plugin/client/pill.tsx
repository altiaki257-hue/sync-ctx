import { useAgent, useWorkspaceLayout, type PluginComposerPillItemProps, type PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import { ComposerPill, copyText, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import { Banner, Button } from "./atoms";
import { useAgentStatus, useSendDelta, useWatchWorkspace } from "./data";
import { deltaText, errorMessage, formatTokens, parseSliceValue, pillLabel, selectSlice, type AgentStatus } from "./format";
import { PANEL_ID } from "./panel";
import { useRegisterVisible, type VisibleRegistry } from "./registry";
import { MONO } from "./styles";

const sliceOf = (a: { metadata: Readonly<Record<string, unknown>>; labels?: Readonly<Record<string, string>> }) => selectSlice(a.metadata, a.labels);
const agentRevision = (a: { status: string; updatedAt: string }) => `${a.status}|${a.updatedAt}`;

export function createPill(registry: VisibleRegistry) {
  return function SlicePill({ workspaceId, agentId, openPopover }: PluginComposerPillItemProps) {
    useRegisterVisible(registry, workspaceId, agentId);
    const selected = useAgent(agentId, sliceOf);
    const revision = useAgent(agentId, agentRevision) ?? "";
    const status = useAgentStatus(workspaceId, agentId, false, `${revision}|${String(selected)}`);
    const label = pillLabel(status.data, selected);
    if (!label) return null;
    return (
      <>
        <LiveWatch workspaceId={workspaceId} />
        <ComposerPill icon="Layers" label={label} title="Context slice" onPress={() => openPopover(SlicePopover)} />
      </>
    );
  };
}

/** Only agents with a slice keep a watch open, so unrelated workspaces are never polled. */
function LiveWatch({ workspaceId }: { workspaceId: string }) {
  useWatchWorkspace(workspaceId);
  return null;
}

function SlicePopover({ theme, workspaceId, agentId, close }: PluginComposerPillPopoverProps) {
  const c = theme.colors;
  const toast = useToast();
  const layout = useWorkspaceLayout(workspaceId);
  const selected = useAgent(agentId, sliceOf);
  const revision = useAgent(agentId, agentRevision) ?? "";
  const q = useAgentStatus(workspaceId, agentId, true, `${revision}|${String(selected)}`);
  const s = q.data;
  const sel = parseSliceValue(selected);
  const delta = s ? deltaText(s) : "";
  const sendDelta = useSendDelta(workspaceId, agentId);
  const [raced, setRaced] = useState(false);
  const canSend = s?.status === "stale" && !!s.currentSha;

  const open = () => {
    try {
      layout.open({ panelId: PANEL_ID });
      close();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };
  const copy = async () => {
    try {
      await copyText(delta);
      toast.show("Delta copied", { variant: "success" });
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const send = async () => {
    if (!s?.currentSha) return;
    setRaced(false);
    try {
      const r = await sendDelta.mutateAsync(s.currentSha);
      if (r.status === "sent") toast.show(`Sent delta (${formatTokens(r.sentTokens)} tok)`, { variant: "success" });
      else if (r.status === "stale") setRaced(true);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: c.surface0 }}>
      <View style={{ padding: 12, gap: 2, borderBottomWidth: 1, borderBottomColor: c.border }}>
        <Text style={{ fontSize: 14, fontWeight: "600", color: c.foreground }}>Context slice</Text>
        <Text style={{ fontSize: 12, color: c.foregroundMuted }}>{pillLabel(s, selected) ?? "No slice selected"}</Text>
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 10 }}>
        {q.isError ? <Banner theme={theme} tone="danger">{errorMessage(q.error)}</Banner> : null}
        {raced && canSend ? <Banner theme={theme} tone="warn" onDismiss={() => setRaced(false)}>The slice changed again before it was sent. Review the updated delta, then send it.</Banner> : null}
        {s ? <StatusRows status={s} selected={sel?.value ?? null} color={c.foreground} muted={c.foregroundMuted} /> : null}
        {s?.notice ? <Banner theme={theme} tone={s.status === "error" ? "danger" : "warn"}>{s.notice}</Banner> : null}
        {s?.warnings?.length ? (
          <View style={{ gap: 2 }}>
            {s.warnings.map((w, i) => (
              <Text key={`w${i}`} style={{ fontSize: 12, color: c.statusWarning }}>
                {w.line !== undefined ? `L${w.line} · ` : ""}
                {w.message}
              </Text>
            ))}
          </View>
        ) : null}
        {s?.reopenRecommended ? <Text style={{ fontSize: 12, color: c.foregroundMuted }}>Reopen recommended: the superseded updates now outweigh a fresh slice.</Text> : null}
        {s?.blocks ? (
          <View style={{ gap: 4 }}>
            {s.blocks.added.map((b) => <BlockLine key={`a${b.key}`} sign="+" name={b.key} tokens={b.tokens} color={c.statusSuccess} text={c.foreground} />)}
            {s.blocks.modified.map((b) => <BlockLine key={`m${b.key}`} sign="~" name={b.key} tokens={b.tokens} color={c.statusWarning} text={c.foreground} />)}
            {s.blocks.removed.map((k) => <BlockLine key={`r${k}`} sign="−" name={k} color={c.statusDanger} text={c.foreground} />)}
            {(s.blocks.moved ?? []).map((m) => <BlockLine key={`v${m.fromKey}>${m.toKey}`} sign="→" name={`${m.fromKey} → ${m.toKey}`} color={c.foregroundMuted} text={c.foreground} />)}
            {(s.blocks.headingChanges ?? []).map((h, i) => (
              <BlockLine key={`h${i}`} sign="#" name={`${h.kind}: ${h.before ?? "(none)"} → ${h.after ?? "(none)"}`} color={c.foregroundMuted} text={c.foreground} />
            ))}
          </View>
        ) : null}
      </ScrollView>
      <View style={{ flexDirection: "row", gap: 8, padding: 12, borderTopWidth: 1, borderTopColor: c.border }}>
        <Button theme={theme} label="Copy delta" disabled={!delta} onPress={() => void copy()} />
        {canSend ? <Button theme={theme} label={sendDelta.isPending ? "Sending..." : "Send delta"} disabled={sendDelta.isPending} onPress={() => void send()} /> : null}
        <Button theme={theme} primary label="Open Context Slicer" onPress={open} />
      </View>
    </View>
  );
}

function StatusRows({ status: s, selected, color, muted }: { status: AgentStatus; selected: string | null; color: string; muted: string }) {
  const rows: [string, string][] = [["Status", s.status]];
  if (s.source && s.target) rows.push(["Injected", `${s.source}#${s.target}`]);
  if (selected && selected !== (s.source && s.target ? `${s.source}#${s.target}` : null)) rows.push(["Selected", `${selected} (applies next open)`]);
  if (s.tokens !== undefined) rows.push(["Tokens", formatTokens(s.tokens)]);
  if (s.injectedSha) rows.push(["Sha", s.currentSha && s.currentSha !== s.injectedSha ? `${s.injectedSha} → ${s.currentSha}` : s.injectedSha]);
  if (s.deltaTokens !== undefined) rows.push(["Delta", `+${formatTokens(s.deltaTokens)} tok · ${s.changedBlocks ?? 0} blocks`]);
  return (
    <View style={{ gap: 4 }}>
      {rows.map(([k, v]) => (
        <View key={k} style={{ flexDirection: "row", gap: 8 }}>
          <Text style={{ width: 64, fontSize: 12, color: muted }}>{k}</Text>
          <Text style={{ flex: 1, fontSize: 12, color }}>{v}</Text>
        </View>
      ))}
    </View>
  );
}

function BlockLine({ sign, name, tokens, color, text }: { sign: string; name: string; tokens?: number; color: string; text: string }) {
  return (
    <Text numberOfLines={1} style={{ fontSize: 12, fontFamily: MONO, color: text }}>
      <Text style={{ color }}>{sign} </Text>
      {name}
      {tokens !== undefined ? ` (${formatTokens(tokens)} tok)` : ""}
    </Text>
  );
}
