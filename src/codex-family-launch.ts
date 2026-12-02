import { homedir } from "node:os";
import { resolve } from "node:path";
import { CodexFamilyModelError } from "./codex-account";
import type { CodexModelFamily } from "./types";
import { codexHome } from "./codex-usage";

const CONFIG_ENV = [
  "PATH",
  "HOME",
  "CODEX_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
] as const;
const AUTH_ENV = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
  "OPENAI_ACCESS_TOKEN",
  "CODEX_AUTH_TOKEN",
] as const;
const NETWORK_ENV = [
  "OPENAI_BASE_URL",
  "CHATGPT_BASE_URL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
] as const;

export interface CodexFamilyLaunchContext {
  binary: string;
  cwd: string;
  configArgs: string[];
  env: NodeJS.ProcessEnv;
  overlay: Record<string, string>;
  unsetEnv: string[];
}

export function affectsCodexFamilyContext(name: string): boolean {
  return (
    [...CONFIG_ENV, ...AUTH_ENV, ...NETWORK_ENV].some((key) => key === name) ||
    /^(?:CODEX_|OPENAI_|XDG_|LD_|DYLD_)/.test(name)
  );
}

export function codexFamilyLaunchContext(
  family: CodexModelFamily,
  cwd: string,
  argv: string[],
  path: string,
  binaryOverride?: () => string | null,
): CodexFamilyLaunchContext | null {
  if (process.env.OPENAI_BASE_URL || process.env.CHATGPT_BASE_URL) {
    throw new CodexFamilyModelError(
      family,
      "context",
      "configured endpoint differs from the built-in OpenAI configuration. Choose a fixed model version.",
    );
  }
  const binary = binaryOverride ? binaryOverride() : Bun.which("codex", { PATH: path, cwd });
  if (!binary) return null;
  const overlay: Record<string, string> = {
    PATH: path,
    HOME: process.env.HOME || homedir(),
    CODEX_HOME: resolve(cwd, codexHome()),
  };
  // The pane can inherit a different login or network override than the server.
  const unsetEnv: string[] = [...AUTH_ENV, ...NETWORK_ENV];
  for (const key of CONFIG_ENV.slice(3)) {
    const value = process.env[key];
    if (value === undefined) unsetEnv.push(key);
    else overlay[key] = value;
  }
  const env = { ...process.env, ...overlay };
  for (const name of unsetEnv) delete env[name];
  const configArgs = argv
    .slice(0, -1)
    .flatMap((arg, i) => (arg === "-c" ? [arg, argv[i + 1]!] : []));
  return { binary: resolve(cwd, binary), cwd, configArgs, env, overlay, unsetEnv };
}
