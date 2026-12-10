import { useTabState, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { z } from "zod";
import { Banner, Button, Chip, Segmented } from "./atoms";
import { BlocksPane } from "./blocks";
import { useInspect, useSourceList, useWatchWorkspace } from "./data";
import { errorMessage, formatTokenChange, formatTokens, kindBadge, warningLines, type InspectResult } from "./format";
import { PreviewPane } from "./preview";
import { useRegisterVisible, type VisibleRegistry } from "./registry";
import { MONO, type Theme } from "./styles";

export const PANEL_ID = "sync-ctx";

/** Below this measured width the two panes stack behind a toggle even on desktop (e.g. a narrow Explorer). */
const SPLIT_MIN_WIDTH = 640;

const tabStateSchema = z.object({
  source: z.string().nullable(),
  target: z.string().nullable(),
  view: z.enum(["blocks", "preview"]),
});
type TabStateSchema = typeof tabStateSchema;
type TabState = z.infer<TabStateSchema>;
const DEFAULT_TAB: TabState = { source: null, target: null, view: "blocks" };

export function createPanel(registry: VisibleRegistry) {
  return function ContextSlicerPanel({ theme, layout, workspaceId, tab }: PluginWorkspacePanelProps) {
    useRegisterVisible(registry, workspaceId, null);
    const c = theme.colors;
    const [state, setState] = useTabState(tab, tabStateSchema, DEFAULT_TAB);
    const [width, setWidth] = useState(0);
    const watch = useWatchWorkspace(workspaceId);
    const list = useSourceList(workspaceId);
    const sources = list.data?.sources ?? [];
    const source = sources.some((s) => s.relPath === state.source) ? state.source : (sources[0]?.relPath ?? null);
    const inspect = useInspect(workspaceId, source);

    const { setTitle } = tab;
    useEffect(() => {
      setTitle(source ? `Context: ${source.split("/").pop()}` : null);
      return () => setTitle(null);
    }, [source, setTitle]);

    const pad = layout.compact ? 12 : 16;
    const split = !layout.compact && width >= SPLIT_MIN_WIDTH;

    let body;
    if (list.isPending) body = <Loading />;
    else if (list.isError) body = <ErrorState theme={theme} message={errorMessage(list.error)} onRetry={() => void list.refetch()} />;
    else if (sources.length === 0) body = <EmptyState theme={theme} />;
    else {
      body = (
        <View style={{ flex: 1, minHeight: 0, gap: 10 }}>
          <ScrollView horizontal style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 6 }} showsHorizontalScrollIndicator={false}>
            {sources.map((s) => (
              <Chip
                key={s.relPath}
                theme={theme}
                label={s.error ? `${s.relPath} · error` : `${s.relPath} · ${formatTokens(s.totalTokens)} · ${formatTokenChange(s.savingsPct)}`}
                tone={s.error ? "danger" : "accent"}
                selected={s.relPath === source}
                onPress={() => setState({ ...state, source: s.relPath, target: null })}
              />
            ))}
          </ScrollView>
          {watch.status === "error" ? (
            <Banner theme={theme} tone="warn">
              Live updates paused: {watch.error.message}
            </Banner>
          ) : null}
          {list.data?.truncated ? (
            <Banner theme={theme} tone="warn">
              Discovery hit its file/depth cap; some .ctx.md files may be missing from this list.
            </Banner>
          ) : null}
          {inspect.data && inspect.data.warnings.length > 0 ? (
            <Banner theme={theme} tone="warn">
              {warningLines(inspect.data.warnings).join("\n")}
            </Banner>
          ) : null}
          {!split ? (
            <Segmented
              theme={theme}
              value={state.view}
              options={[
                { value: "blocks", label: "Blocks" },
                { value: "preview", label: "Preview" },
              ]}
              onChange={(view) => setState({ ...state, view })}
            />
          ) : null}
          {inspect.isPending ? (
            <Loading />
          ) : inspect.isError ? (
            <ErrorState theme={theme} message={errorMessage(inspect.error)} onRetry={() => void inspect.refetch()} />
          ) : (
            <Panes
              key={source}
              theme={theme}
              split={split}
              view={state.view}
              workspaceId={workspaceId}
              source={source as string}
              inspect={inspect.data}
              target={state.target}
              onTarget={(target) => setState({ ...state, target })}
              refetch={() => void inspect.refetch()}
            />
          )}
        </View>
      );
    }

    return (
      <View style={{ flex: 1, minHeight: 0, padding: pad, backgroundColor: c.surface0 }} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
        {body}
      </View>
    );
  };
}

function Panes(props: {
  theme: Theme;
  split: boolean;
  view: TabState["view"];
  workspaceId: string;
  source: string;
  inspect: InspectResult;
  target: string | null;
  onTarget: (t: string) => void;
  refetch: () => void;
}) {
  const { theme, split, view, workspaceId, source, inspect } = props;
  const c = theme.colors;
  const blocks = <BlocksPane theme={theme} workspaceId={workspaceId} source={source} inspect={inspect} refetch={props.refetch} />;
  const preview = <PreviewPane theme={theme} workspaceId={workspaceId} source={source} inspect={inspect} target={props.target} onTarget={props.onTarget} />;
  if (!split) return <View style={{ flex: 1, minHeight: 0 }}>{view === "blocks" ? blocks : preview}</View>;
  return (
    <View style={{ flex: 1, minHeight: 0, flexDirection: "row", gap: 16 }}>
      <View style={{ flex: 1, minWidth: 0, minHeight: 0, gap: 8 }}>
        <PaneTitle theme={theme} title="Blocks" />
        {blocks}
      </View>
      <View style={{ width: 1, backgroundColor: c.border }} />
      <View style={{ flex: 1, minWidth: 0, minHeight: 0, gap: 8 }}>
        <PaneTitle theme={theme} title="Live slice preview" />
        {preview}
      </View>
    </View>
  );
}

function PaneTitle({ theme, title }: { theme: Theme; title: string }) {
  return <Text style={{ fontSize: 12, fontWeight: "600", letterSpacing: 0.5, color: theme.colors.foregroundMuted }}>{title.toUpperCase()}</Text>;
}

function ErrorState({ theme, message, onRetry }: { theme: Theme; message: string; onRetry: () => void }) {
  return (
    <View style={{ gap: 10, alignItems: "flex-start" }}>
      <Banner theme={theme} tone="danger">
        {message}
      </Banner>
      <Button theme={theme} label="Retry" onPress={onRetry} />
    </View>
  );
}

function EmptyState({ theme }: { theme: Theme }) {
  const c = theme.colors;
  const sample = `---\ntargets: [planner, coder]\n---\n<!-- ${kindBadge("sync")}: coder -->\n## Build commands\n…`;
  return (
    <View style={{ gap: 10, maxWidth: 520 }}>
      <Text style={{ fontSize: 15, fontWeight: "600", color: c.foreground }}>No context files in this workspace</Text>
      <Text style={{ fontSize: 13, color: c.foregroundMuted }}>
        Add a file ending in .ctx.md, declare its targets in the frontmatter, and open a tagged block for the targets that need it (close it with an end directive).
      </Text>
      <View style={{ padding: 10, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
        <Text selectable style={{ fontFamily: MONO, fontSize: 12, color: c.foreground }}>
          {sample}
        </Text>
      </View>
    </View>
  );
}
