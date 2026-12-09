import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Platform } from "react-native";

export type Theme = PluginHostProps["theme"];

export const MONO = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

export type Tone = "muted" | "accent" | "ok" | "warn" | "danger";

export function toneColor(theme: Theme, tone: Tone): string {
  const c = theme.colors;
  switch (tone) {
    case "accent":
      return c.accent;
    case "ok":
      return c.statusSuccess;
    case "warn":
      return c.statusWarning;
    case "danger":
      return c.statusDanger;
    default:
      return c.foregroundMuted;
  }
}
