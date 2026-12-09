import { register } from "node:module";

// Plugin sources use extensionless relative imports (the Paseo bundler resolves them); Node needs the .ts suffix.
register("./resolve-ts.mjs", import.meta.url);
