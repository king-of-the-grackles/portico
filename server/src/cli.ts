#!/usr/bin/env bun
import { doctorCommand } from "./commands/doctor";
import { encryptCommand } from "./commands/encrypt";
import type { CliIo } from "./commands/io";
import { joinCommand } from "./commands/join";
import { terminalCode } from "../../plugin-claude-code/src/join";
import { leaveCommand } from "./commands/leave";
import { serveCommand } from "./commands/serve";
import { setupCommand } from "./commands/setup";
import { newSecretsKey } from "./core/secrets";

const USAGE = `Usage: portico <command>

Commands:
  serve             Run Portico. Needs PORTICO_SECRETS_KEY: the key that encrypts the keys
                    and secrets Portico stores. Every other setting is optional: PORT,
                    PORTICO_LISTEN_HOST (one address to listen on, such as 127.0.0.1;
                    every interface unless set), PORTICO_DATA_DIR (the data folder, ./data unless set),
                    PORTICO_PUBLIC_URL and PORTICO_PLUGIN_SOURCE. With PORTICO_DESCOPE_PROJECT_ID, people sign
                    in with Descope and signing in creates the account.
                    Messages, questions, answers and files are stored encrypted under
                    each Portico's own key; PORTICO_CONTENT_ENCRYPTION=off stores plain
                    text and turns what is stored back into plain text, and
                    PORTICO_FILE_ENCRYPTION=off does so for files' bytes alone.
                    A connector may be named by a document at the connector's own
                    address, which Portico reads over https, and may sign each token
                    request; PORTICO_CLIENT_DOCUMENTS=off has Portico read none and
                    offer neither.
  setup [--reset]   Print a one-time link that creates the owner account. With --reset,
                    print a new link. Not used with Descope sign-in.
  key               Print a new key for PORTICO_SECRETS_KEY. Keep the key with the
                    server's settings, never in the data folder.
                    PORTICO_SIGNING_KEY (recommended) signs download addresses and email stop
                    links. Unset, the data folder's signing.key does, and each start says so: set
                    it to that file's contents, restart, then delete the file.
  encrypt [--dry-run]
                    Bring what is stored into the form the settings ask for, now: encrypted under
                    each Portico's own key, or, with PORTICO_CONTENT_ENCRYPTION=off, plain text
                    again. A start of the server does the same in the background. --dry-run
                    changes nothing and says how much there is to do: it does not upgrade the
                    data folder, so the version before this one still opens it. Ends with 0
                    only when nothing is left in the other form; 2 when something could not be
                    changed or cleaned up; 3 when another pass is under way; 4 when all it can
                    do is done and plain text is still stored that Portico deletes on its own
                    schedule (database copies from before an upgrade, uploads not yet sent).
  doctor            Check that Portico answers at the public URL and that setup is done.
  doctor --record   On the host: check the chained record in the data folder. Each entry of
                    the record and each message carries a fingerprint of the one before, so a
                    change or a removal after the fact shows, short of a rebuild of the whole
                    record. Changes nothing; prints counts.
  join <address>    Ask to join this computer to a Portico server: prints a link for a person
                    to allow on one page, then asks for the 4-digit code that page shows.
                    Outside a terminal, join --code <4 digits> hands the code in.
  leave             Take this computer off Portico and undo the join.
  help              Show this message.
`;

const io: CliIo = {
  env: process.env,
  cwd: process.cwd(),
  out: (line) => console.log(line),
  tty: process.stdout.isTTY === true,
  err: (line) => console.error(line),
};

async function main(argv: string[]): Promise<number | "running"> {
  const [command, ...args] = argv;
  switch (command) {
    case "serve":
      return serveCommand(io);
    case "setup":
      return setupCommand(args, io);
    case "key":
      io.out(newSecretsKey());
      return 0;
    case "encrypt":
      return encryptCommand(args, io);
    case "doctor":
      return doctorCommand(args, io);
    case "join":
      return joinCommand(args, io, { readCode: terminalCode() });
    case "leave":
      return leaveCommand(args, io);
    case undefined:
    case "help":
    case "--help":
    case "-h":
      io.out(USAGE);
      return 0;
    default:
      io.err(`Unknown command: ${command}\n`);
      io.err(USAGE);
      return 1;
  }
}

const outcome = await main(process.argv.slice(2));
if (outcome !== "running") process.exit(outcome);
