// bb-plugin-prime-agent-acp host entry
//
// Exports the ACP provider bridge. Vendored copy of the SDK bridge (SDK
// 0.4.47) patched with the prime-agent dialect -- see
// vendor/provider-bridge-acp.js and dialect/prime-agent-dialect.js. Switch
// back to a plain re-export of `@get-bb/plugin-sdk/provider-bridge/acp` once
// bb exposes a dialect registry for provider plugins.
//
// Also exports the native-roots resolver. prime-agent keeps its own slash
// commands in two places bb cannot guess from a fixed path:
//   - prompt templates: flat `<agentDir>/prompts/*.md` files (one command
//     each), which are static and also declared on the provider.
//   - extension commands: names registered at runtime by TypeScript
//     extensions in `<agentDir>/extensions`, which only the workspace host
//     can read. They are surfaced as generated one-line command files in
//     this plugin's host data dir, so the composer can list them without
//     touching prime-agent's own tree.
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import {
  experimental_acpProviderBridge as experimental_providerBridge,
} from "./vendor/provider-bridge-acp.js";
import {
  experimental_defineHostEntry,
  experimental_filterResolvedNativeRoots,
  experimental_nativeRootsHostContract,
} from "@get-bb/plugin-sdk/host";

export { experimental_providerBridge };

const PROVIDER_ID = "acp-prime-agent";

/** The agent config dir; honors PI_CODING_AGENT_DIR, else `~/.prime/agent`. */
function resolvePrimeAgentDir(): string {
  const configured = process.env["PI_CODING_AGENT_DIR"]?.trim();
  if (configured !== undefined && configured.length > 0) return configured;
  return path.join(homedir(), ".prime", "agent");
}

/** Directories under the extensions root that never hold extension sources. */
const SKIPPED_EXTENSION_DIRS = new Set(["node_modules", "dist", "vendor", "__tests__"]);
const EXTENSION_ENTRY_FILES = ["index.ts", "main.ts", "extension.ts"];

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/** Extension source files: top-level `*.ts` plus each package dir's entry. */
async function collectExtensionFiles(rootDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(path.join(rootDir, entry.name));
      continue;
    }
    if (!entry.isDirectory() || SKIPPED_EXTENSION_DIRS.has(entry.name)) continue;
    for (const candidate of EXTENSION_ENTRY_FILES) {
      const candidatePath = path.join(rootDir, entry.name, candidate);
      if (await isFile(candidatePath)) {
        files.push(candidatePath);
        break;
      }
    }
  }
  return files;
}

const REGISTER_COMMAND_PATTERN = /registerCommand\(\s*["'`]([A-Za-z0-9:_-]+)["'`]\s*,\s*\{([\s\S]{0,2000}?)\}\s*\)/gu;
const DESCRIPTION_PATTERN = /description\s*:\s*["'`]([^"'`]*)["'`]/u;

/** Command names registered by the extensions under `rootDir`. */
async function readExtensionCommands(rootDir: string): Promise<{ name: string; description: string }[]> {
  const seen = new Set<string>();
  const commands: { name: string; description: string }[] = [];
  for (const file of await collectExtensionFiles(rootDir)) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    for (const match of text.matchAll(REGISTER_COMMAND_PATTERN)) {
      const name = match[1] ?? "";
      if (name.length === 0 || seen.has(name)) continue;
      seen.add(name);
      commands.push({ name, description: DESCRIPTION_PATTERN.exec(match[2] ?? "")?.[1] ?? "" });
    }
  }
  return commands;
}

/** Names of the flat `*.md` prompt templates under `rootDir`. */
async function readPromptNames(rootDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name.slice(0, -".md".length));
}

async function writeCommandStub(filePath: string, command: { name: string; description: string }): Promise<void> {
  const description = command.description.length > 0
    ? command.description
    : `Run the /${command.name} prime-agent extension command.`;
  const body = [
    "---",
    `description: ${JSON.stringify(description)}`,
    "---",
    "",
    `Run the \`/${command.name}\` prime-agent extension command.`,
    "",
  ].join("\n");
  await writeFile(filePath, body, "utf8");
}

export default experimental_defineHostEntry({
  contract: experimental_nativeRootsHostContract,
  handlers: {
    resolveNativeRoots: async (input, context) => {
      if (input.providerId !== PROVIDER_ID) return { skills: [], commands: [] };
      const agentDir = resolvePrimeAgentDir();
      const promptsDir = path.join(agentDir, "prompts");

      const commands = (await readPromptNames(promptsDir)).map(
        (name): { origin: "user"; path: string; shape: "command-file" } => ({
          origin: "user",
          path: path.join(promptsDir, `${name}.md`),
          shape: "command-file",
        }),
      );

      const extensionCommands = await readExtensionCommands(path.join(agentDir, "extensions"));
      const generatedDir = path.join(context.experimental_paths.dataDir, "extension-commands");
      await mkdir(generatedDir, { recursive: true });
      const live = new Set(extensionCommands.map((command) => `${command.name}.md`));
      for (const command of extensionCommands) {
        const filePath = path.join(generatedDir, `${command.name}.md`);
        try {
          await writeCommandStub(filePath, command);
        } catch {
          continue;
        }
        commands.push({ origin: "user", path: filePath, shape: "command-file" });
      }
      // Drop stubs whose extension command disappeared, so this data dir does
      // not keep offering a command prime-agent no longer registers.
      try {
        for (const entry of await readdir(generatedDir)) {
          if (!entry.endsWith(".md") || live.has(entry)) continue;
          await rm(path.join(generatedDir, entry), { force: true });
        }
      } catch {
        // Cleanup is best-effort; a stale entry is better than a failed listing.
      }

      return experimental_filterResolvedNativeRoots(
        { skills: [], commands },
        {
          warn: (message) => {
            console.warn(`[prime-agent-acp] native roots: ${message}`);
          },
        },
      ).answer;
    },
  },
});
