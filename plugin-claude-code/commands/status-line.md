---
description: Turn Portico's status line add-on on or off, for the exact percent of the context window used
argument-hint: on | off
disable-model-invocation: true
---

The word given: $ARGUMENTS

1. If the word given is exactly `on` or exactly `off`, run this one command with the Bash tool, with that word in place of `<word>`:

   `bun "${CLAUDE_PLUGIN_ROOT}/src/cli.ts" status-line <word>`

2. If no word was given, run the same command without `<word>`: it says whether the add-on is on.
3. With any other text, run no command, and say that the command takes `on` or `off`.

Show the output to the user unchanged. With the add-on on, Claude Code's status line runs Portico's add-on, which keeps the context window's size, the percent used and the 5-hour and 7-day usage for the plugin, then shows the status line set before, as before.
