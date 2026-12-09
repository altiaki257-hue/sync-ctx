import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const MIN_INJECT_BYTES = 4096;
export const MAX_INJECT_BYTES = 524288;
export const DEFAULT_INJECT_BYTES = 131072;

export const syncCtxSettings = defineSettings({
  id: "sync-ctx",
  scope: "host",
  version: 1,
  schema: z.object({
    autoInject: z.boolean().default(true),
    maxInjectBytes: z.number().int().min(MIN_INJECT_BYTES).max(MAX_INJECT_BYTES).default(DEFAULT_INJECT_BYTES),
  }),
});
