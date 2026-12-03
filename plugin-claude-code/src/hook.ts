// Claude Code runs this for the plugin's hooks (hooks/hooks.json), maybe before the plugin's dependencies are
// installed, so it imports only node:* and the files beside it. It prints nothing and always exits 0: a hook's output
// would reach the session, and a hook must never hold up a turn.
import { existsSync } from "node:fs";
import { computerConfigPath } from "./computer";
import { hookEvent, recordHookEvent, stateDir } from "./session-state";

try {
  const input = await Bun.stdin.text();
  // Only on a computer that joined Portico.
  if (existsSync(computerConfigPath(process.env))) {
    const event = hookEvent(JSON.parse(input));
    if (event) recordHookEvent(stateDir(process.env), event, Date.now());
  }
} catch {
  // The state file is a best effort.
}
process.exit(0);
