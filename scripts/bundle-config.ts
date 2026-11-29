import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { readConfigFile } from "../src/core/config/node.ts";
import { loadConfig } from "../src/core/config/load.ts";
import { templatePlans, POWERED_BY_WARNING } from "../src/templates/config.ts";
import { requireKeyProvider } from "../src/clients.ts";
import { loadEnv } from "./env.ts";

try {
  const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
  const mode = process.argv[2];
  const path = mode === "--example" ? resolve(root, "config/mailstack.example.json") : process.env.MAILSTACK_CONFIG;
  if (!path) throw new Error("$: MAILSTACK_CONFIG is required");
  const location = relative(root, realpathSync(path));
  if (mode !== "--example" && !location.startsWith("../") && !isAbsolute(location))
    throw new Error("$: MAILSTACK_CONFIG must be outside the repository");
  const json = readConfigFile(path);
  // Optional Mailstack Pro checkout (MAILSTACK_PRO_PATH): scoped keys; otherwise only the full key.
  const proPath = mode === "--example" ? undefined : loadEnv(root).MAILSTACK_PRO_PATH?.trim() || undefined;
  if (proPath && !isAbsolute(proPath)) throw new Error("$: MAILSTACK_PRO_PATH must be absolute");
  const worker = proPath && resolve(realpathSync(proPath), "src/worker.ts");
  const config = loadConfig(json);
  if (worker) (await import(worker)).checkConfig(config);
  else requireKeyProvider(config);
  if (templatePlans(config).warnings.includes(POWERED_BY_WARNING)) console.warn(POWERED_BY_WARNING);
  const sha = createHash("sha256").update(json).digest("hex");
  const outputs: [string, string][] = [
    ["src/core/config/bundled.ts", `export const CONFIG_JSON = ${JSON.stringify(json)};\nexport const BUILD_CONFIG_SHA = "${sha}";\nexport const VALIDATED_CONFIG = ${JSON.stringify(config)};\nexport const TEMPLATE_PLANS = ${JSON.stringify(templatePlans(config))};\n`],
    // `workerExtension` is optional in Pro: until it exists the Worker host has no extensions (unavailable).
    ["src/core/pro.generated.ts", worker ? `import * as pro from ${JSON.stringify(worker)};\nexport { workerKeys as proKeys, CACHE_SCHEMA as proSchema } from ${JSON.stringify(worker)};\nexport const proExtension: unknown = (pro as { workerExtension?: unknown }).workerExtension;\nexport const proMigrations: unknown = (pro as { workerMigrations?: unknown }).workerMigrations;\n`
      : `export const proKeys: import("../clients.ts").ProKeys | undefined = undefined;\nexport const proSchema: string | undefined = undefined;\nexport const proExtension: unknown = undefined;\nexport const proMigrations: unknown = undefined;\n`],
  ];
  for (const [file, content] of outputs) {
    const output = resolve(root, file);
    if (mode === "--verify") {
      if (readFileSync(output, "utf8") !== content) throw new Error(`$: ${file} changed; run npm run setup`);
    } else if (mode !== "--check") writeFileSync(output, content);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "$: configuration build failed");
  process.exitCode = 1;
}
