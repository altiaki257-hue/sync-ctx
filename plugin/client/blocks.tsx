import { useRpc } from "@getpaseo/plugin/client";
import { FlatList } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { toggleBlockTagRpc } from "../shared/contracts";
import { Badge, Banner, Button, Chip } from "./atoms";
import { blockTokenBadge, chipState, errorMessage, kindBadge, lineRange, queryKeys, toggleIntent, type Directive, type InspectResult } from "./format";
import { MONO, type Theme } from "./styles";

type Notice = { tone: "warn" | "danger"; text: string } | null;

type ToggleRequest = { d: Directive; tag: string; enabled: boolean; expectSha: string; expectRaw: string; allowSideEffects?: boolean };
type SideEffect = { id: string; openLine: number; added: string[]; removed: string[] };

export function BlocksPane({ theme, workspaceId, source, inspect, refetch }: { theme: Theme; workspaceId: string; source: string; inspect: InspectResult; refetch: () => void }) {
  const c = theme.colors;
  const qc = useQueryClient();
  const toggle = useRpc(toggleBlockTagRpc);
  const [notice, setNotice] = useState<Notice>(null);
  const [sideEffects, setSideEffects] = useState<{ request: ToggleRequest; affected: SideEffect[] } | null>(null);
  const tags = inspect.frontmatter.targets;
  // The listed side effects belong to one file version; a refetch must not let "Apply anyway" write another set.
  if (sideEffects && sideEffects.request.expectSha !== inspect.rawSha) setSideEffects(null);

  // Not optimistic: the card only changes when the server returns the re-inspected file.
  const mutation = useMutation({
    mutationFn: (v: ToggleRequest) =>
      toggle({ workspaceId, source, expectSha: v.expectSha, line: v.d.openLine, expectRaw: v.expectRaw, tag: v.tag, enabled: v.enabled, allowSideEffects: v.allowSideEffects }),
    onSuccess: (res, v) => {
      if (res.status === "side-effects") {
        setNotice(null);
        setSideEffects({ request: v, affected: res.affected });
        return;
      }
      setSideEffects(null);
      if (res.status === "stale") {
        setNotice({ tone: "warn", text: "The file changed on disk before this edit, so nothing was written. Reloaded the latest version; tap the tag again." });
        refetch();
        return;
      }
      setNotice(null);
      qc.setQueryData(queryKeys.inspect(workspaceId, source), res.inspect);
      void qc.invalidateQueries({ queryKey: queryKeys.list(workspaceId) });
    },
    onError: (err) => setNotice({ tone: "danger", text: errorMessage(err) }),
  });

  return (
    <View style={{ flex: 1, minHeight: 0, gap: 8 }}>
      {notice ? (
        <Banner theme={theme} tone={notice.tone} onDismiss={() => setNotice(null)}>
          {notice.text}
        </Banner>
      ) : null}
      {sideEffects ? (
        <Banner theme={theme} tone="warn" onDismiss={() => setSideEffects(null)}>
          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 13, color: c.foreground }}>This edit would also change the tags of other blocks, which the tag requires:</Text>
            {sideEffects.affected.map((a) => (
              <Text key={a.id} style={{ fontSize: 12, fontFamily: MONO, color: c.foreground }}>
                {`L${a.openLine}  ${[...a.added.map((t) => `+${t}`), ...a.removed.map((t) => `−${t}`)].join(" ")}`}
              </Text>
            ))}
            <Button theme={theme} label="Apply anyway" disabled={mutation.isPending} onPress={() => mutation.mutate({ ...sideEffects.request, allowSideEffects: true })} />
          </View>
        </Banner>
      ) : null}
      {inspect.directives.length === 0 ? (
        <Text style={{ fontSize: 13, color: c.foregroundMuted }}>No tagged blocks in this file yet.</Text>
      ) : (
        <FlatList
          style={{ flex: 1 }}
          data={inspect.directives}
          keyExtractor={(d) => d.id}
          contentContainerStyle={{ gap: 6, paddingBottom: 12 }}
          renderItem={({ item: d }) => (
            <View style={{ marginLeft: Math.min(d.depth, 6) * 12, padding: 8, gap: 6, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Badge theme={theme} label={kindBadge(d.kind)} tone={d.kind === "preamble" ? "accent" : "muted"} />
                <Text style={{ fontSize: 12, fontFamily: MONO, color: c.foregroundMuted }}>{lineRange(d)}</Text>
                <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, fontFamily: MONO, color: c.foregroundMuted }}>
                  {d.raw.trim()}
                </Text>
                {d.tokens !== undefined ? <Badge theme={theme} {...blockTokenBadge(d.tokens)} /> : null}
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {tags.map((tag) => {
                  const s = chipState(d, tag);
                  const pending = mutation.isPending && mutation.variables?.d.id === d.id && mutation.variables.tag === tag;
                  return (
                    <Chip
                      key={tag}
                      theme={theme}
                      label={pending ? `${tag}…` : tag}
                      selected={s.member}
                      dashed={s.member && !s.explicit}
                      strike={s.excluded}
                      disabled={mutation.isPending}
                      accessibilityLabel={`${tag}: ${s.member ? "included" : "excluded"}${s.member && !s.explicit ? " (inherited)" : ""}. Tap to ${s.member ? "remove" : "add"} it`}
                      onPress={() => mutation.mutate({ d, tag, enabled: toggleIntent(d, tag), expectSha: inspect.rawSha, expectRaw: d.raw })}
                    />
                  );
                })}
              </View>
            </View>
          )}
        />
      )}
    </View>
  );
}
