import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseIntegrations, type Integrations, type ServiceName } from "./integrations.ts";

export interface ResolveIntegrationsOptions {
  integrationsPath?: string;
  keysDir?: string;
  cwd: string;
  env: Record<string, string | undefined>;
}

const KEY_FILES: { service: ServiceName; file: string }[] = [
  { service: "slack", file: "slack.txt" },
  { service: "jira", file: "jira.txt" },
  { service: "futureAgi", file: "futureagi.txt" }
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readIntegrationsFile(path: string): Integrations | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { problems: [`Cannot read integrations file ${path}`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { problems: [`Integrations file ${path} is not valid JSON`] };
  }
  const block = isRecord(parsed) && "integrations" in parsed ? parsed.integrations : parsed;
  const result = parseIntegrations(block);
  if (result === null) return { problems: [`Integrations file ${path} has no integrations`] };
  return result;
}

/** Resolve integrations from a JSON file and a folder of key files. */
export function resolveIntegrations(options: ResolveIntegrationsOptions): Integrations | null {
  const { cwd, env } = options;
  const explicitPath = options.integrationsPath ?? env.NIGHT_SHIFT_INTEGRATIONS;
  const defaultPath = join(cwd, "integrations.json");
  const filePath =
    explicitPath !== undefined && explicitPath !== ""
      ? resolve(cwd, explicitPath)
      : existsSync(defaultPath)
        ? defaultPath
        : null;

  let result: Integrations | null = null;
  if (filePath !== null) {
    result = readIntegrationsFile(filePath);
  }

  const keysDirRaw = options.keysDir ?? env.NIGHT_SHIFT_KEYS;
  if (keysDirRaw !== undefined && keysDirRaw !== "") {
    const keysDir = resolve(cwd, keysDirRaw);
    for (const { service, file } of KEY_FILES) {
      if (result !== null && result[service] !== undefined) continue;
      const full = join(keysDir, file);
      if (!existsSync(full)) continue;
      if (result === null) result = { problems: [] };
      result[service] = { keyFile: full };
    }
  }
  return result;
}
