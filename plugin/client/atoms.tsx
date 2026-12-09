import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { toneColor, type Theme, type Tone } from "./styles";

export function Chip({
  theme,
  label,
  selected,
  tone = "accent",
  dashed,
  strike,
  disabled,
  onPress,
  accessibilityLabel,
}: {
  theme: Theme;
  label: string;
  selected: boolean;
  tone?: Tone;
  dashed?: boolean;
  strike?: boolean;
  disabled?: boolean;
  onPress?: () => void;
  accessibilityLabel?: string;
}) {
  const c = theme.colors;
  const color = toneColor(theme, tone);
  const body = (
    <View
      style={{
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        borderWidth: 1,
        borderStyle: dashed ? "dashed" : "solid",
        borderColor: selected ? color : c.border,
        backgroundColor: selected ? color : c.surface1,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Text
        numberOfLines={1}
        style={{
          fontSize: 12,
          color: selected ? (tone === "accent" ? c.accentForeground : c.surface0) : c.foregroundMuted,
          textDecorationLine: strike ? "line-through" : "none",
        }}
      >
        {label}
      </Text>
    </View>
  );
  if (!onPress) return body;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected, disabled: !!disabled }}
      accessibilityLabel={accessibilityLabel ?? label}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
    >
      {body}
    </Pressable>
  );
}

export function Badge({ theme, label, tone = "muted" }: { theme: Theme; label: string; tone?: Tone }) {
  const color = toneColor(theme, tone);
  return (
    <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 4, borderWidth: 1, borderColor: color }}>
      <Text style={{ fontSize: 11, fontWeight: "600", color }}>{label}</Text>
    </View>
  );
}

export function Button({
  theme,
  label,
  onPress,
  disabled,
  primary,
}: {
  theme: Theme;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: primary ? c.accent : c.border,
        backgroundColor: primary ? c.accent : c.surface1,
        opacity: disabled ? 0.5 : pressed ? 0.8 : 1,
        alignItems: "center",
      })}
    >
      <Text style={{ fontSize: 13, fontWeight: "600", color: primary ? c.accentForeground : c.foreground }}>{label}</Text>
    </Pressable>
  );
}

export function Banner({ theme, tone, children, onDismiss }: { theme: Theme; tone: Tone; children: ReactNode; onDismiss?: () => void }) {
  const c = theme.colors;
  const color = toneColor(theme, tone);
  return (
    <View
      accessibilityRole="alert"
      style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, padding: 8, borderRadius: 6, borderWidth: 1, borderColor: color, backgroundColor: c.surface1 }}
    >
      <Text style={{ flex: 1, fontSize: 12, color: c.foreground }}>{children}</Text>
      {onDismiss ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Dismiss" onPress={onDismiss} hitSlop={8}>
          <Text style={{ fontSize: 12, color: c.foregroundMuted }}>✕</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function Segmented<V extends string>({
  theme,
  value,
  options,
  onChange,
}: {
  theme: Theme;
  value: V;
  options: readonly { value: V; label: string }[];
  onChange: (value: V) => void;
}) {
  const c = theme.colors;
  return (
    <View accessibilityRole="tablist" style={{ flexDirection: "row", borderRadius: 8, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, padding: 2 }}>
      {options.map((o) => {
        const active = o.value === value;
        return (
          <Pressable
            key={o.value}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(o.value)}
            style={{ flex: 1, alignItems: "center", paddingVertical: 6, borderRadius: 6, backgroundColor: active ? c.surface2 : c.surface1 }}
          >
            <Text style={{ fontSize: 13, fontWeight: active ? "600" : "400", color: active ? c.foreground : c.foregroundMuted }}>{o.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Metric({ theme, label, value, tone }: { theme: Theme; label: string; value: string; tone?: Tone }) {
  const c = theme.colors;
  return (
    <View style={{ minWidth: 72, gap: 1 }}>
      <Text style={{ fontSize: 11, color: c.foregroundMuted }}>{label}</Text>
      <Text style={{ fontSize: 14, fontWeight: "600", color: tone ? toneColor(theme, tone) : c.foreground }}>{value}</Text>
    </View>
  );
}
