import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Loading, SettingsAction, SettingsCard, SettingsInput, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { MAX_INJECT_BYTES, MIN_INJECT_BYTES, syncCtxSettings } from "../shared/settings";
import { parseInjectBytes } from "./format";

type Draft = string | null;

export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(syncCtxSettings);
  const [draft, setDraft] = useState<Draft>(null);
  const revisionNow = settings.status === "ready" ? settings.revision : null;
  // The input is keyed by revision and remounts with the saved value, so a draft typed before the revision changed is stale.
  useEffect(() => {
    setDraft(null);
  }, [revisionNow]);
  if (settings.status === "loading") return <Loading />;
  if (settings.status !== "ready") {
    return (
      <View style={{ backgroundColor: theme.colors.surface0 }}>
        <SettingsSection title="Context injection">
          <SettingsCard>
            <SettingsAction label="Settings could not be read" error={settings.error} actionLabel="Reset to defaults" onPress={() => void settings.reset()} />
          </SettingsCard>
        </SettingsSection>
      </View>
    );
  }
  const { values, revision } = settings;
  const parsed = draft === null ? null : parseInjectBytes(draft);
  const inputError = parsed && "error" in parsed ? parsed.error : null;
  return (
    <View style={{ backgroundColor: theme.colors.surface0 }}>
      <SettingsSection title="Context injection">
        <SettingsCard>
          <SettingsSwitch
            label="Inject the selected slice"
            hint="When an agent with a selected context slice opens, append that slice to its system prompt."
            value={values.autoInject}
            disabled={settings.saving}
            onValueChange={(autoInject) => void settings.save({ ...values, autoInject }, revision)}
          />
          <SettingsInput
            key={revision}
            label="Maximum slice size (bytes)"
            hint={`Larger slices are skipped with a one-line notice. ${MIN_INJECT_BYTES}–${MAX_INJECT_BYTES}.`}
            initialValue={String(values.maxInjectBytes)}
            onChangeText={setDraft}
            error={inputError ?? settings.saveError}
            disabled={settings.saving}
          />
          <SettingsAction
            label="Apply size limit"
            actionLabel="Save"
            disabled={!parsed || "error" in parsed || settings.saving}
            onPress={() => {
              if (parsed && "value" in parsed) void settings.save({ ...values, maxInjectBytes: parsed.value }, revision).then((ok) => ok && setDraft(null));
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
