import { homedir } from "node:os";
import path from "node:path";

/** The agent config dir; honors PI_CODING_AGENT_DIR, else `~/.prime/agent`. */
export function resolvePrimeAgentDir(): string {
  const configured = process.env["PI_CODING_AGENT_DIR"]?.trim();
  if (configured !== undefined && configured.length > 0) return configured;
  return path.join(homedir(), ".prime", "agent");
}
