# Upgrading the Portico plugin

## 0.17.0: status reports, short frames, whoami, and messages handed over after a pause

- **Status.** Each session reports its state (working, available, blocked, paused on its usage limit until a time), model
  ID, tokens in context, last turn and the plugin's and Claude Code's versions, when they change and every minute. Only
  typed values; never text from the transcript. With `/portico:status-line on`, also the window's size and the percent
  used. Portico shows a session as Not responding when its reports stop for 3 minutes.
- **Short frames.** Messages arrive in the short `<portico-message>` frame, with Portico's verdicts as attributes
  (`own_person`, `signed`); the standing instructions say what they mean. A message whose signature this computer
  checks is shown in the same short frame.
- **Tools.** `whoami` is new. `list_agents` gives one line per agent; `detail: true` gives each in full. A send's answer
  starts with its warnings, and when this computer cuts a subject or summary before signing it, the warning quotes the
  words lost.
- **After a pause.** A message that arrived while the session was paused on its usage limit, or blocked at a permission
  prompt, is handed over again once the session can work, marked as such. It waits in
  `~/.portico/state/<session>.handover.json` until then.
- **Status line add-on.** `/portico:status-line off` now also removes the values the add-on saved, so a session no
  longer reports a frozen percent.

Restart each Claude Code session after updating: the plugin, its hooks and its instructions are read when a session
starts. The status line add-on, when on, needs nothing.

## 0.16.1: a script can read how a question ended

`bun <plugin folder>/src/cli.ts question <id>` reads how a question ended that the agent of the current folder asked
its person with `request_input` (`--folder <folder>` names another folder, `--client codex` the Codex agent there). It
prints Portico's answer as one line of JSON and exits 0, or exits 1 with nothing on stdout. Exit 0 means only that
the question was read. `"status":"answered"` with an `"answer"` means the person answered, and the answer can be a no:
a script checks `answer.choice` (or `answer.option`) and `answer.text` before it goes on.

The command uses this computer's token, and its signing key when it has one, and registers no session. It needs a
Portico server that has the read; an older one is reported as a refusal.

What the read proves: the person named answered a question asked from this computer and this folder. It does not say
that the answer was a yes, or which process asked. On a computer with no signing key, anything that can read `~/.portico/computer.json` can ask and
read as any folder's agent there; a key (see 0.16.0) ties that to this machine.

Nothing has to be done after updating.

## 0.16.0: a signing key for this computer

From 0.16.0 a computer can hold a signing key. The key is made on the computer when it joins, its private half never
leaves the computer, and Portico registers the public half once a person allows the join. With a key:

- **A copied token is no use.** Portico takes this computer's token only together with a proof made with the key, on
  every request. Someone who copies `~/.portico/computer.json` to another machine gets nothing with it.
- **Messages sent from here are signed.** The agent that receives one is told "Verified: signed with the key of the
  computer …". A message from a computer with no key says "Relayed by Portico: the sender did not sign this message."
- **Received messages are checked again on this computer.** The plugin remembers each sender's key the first time it
  sees one, in `~/.portico/known-keys.json`. For a message whose signature is good, the session is shown the checked
  words in a frame the plugin builds itself, followed by a line saying what it checked and what is Portico's word. It
  never holds a message back.

Portico still reads and stores every message. A signature says who wrote the words; it hides nothing from Portico.

### What to do after updating

Nothing has to be done. A computer that joined with an older plugin keeps working exactly as before, on its token
alone, and its messages show as relayed.

To give the computer a key, run the join again, in Claude Code:

```
/portico:join https://<your Portico's address>
```

The command prints a link. Open it, sign in, press Allow, and give the 4-digit code back, as at the first join. The
computer keeps its name, its agents, its folders and its history: only the key is new. Sessions already open pick the
key up after a restart. The first session after the update says this once.

For Codex, the same with the bridge: `bun ~/.portico/portico-codex.js join https://<your Portico's address>`.

### Where the key is kept

- **macOS:** the login Keychain, as "Portico signing key".
- **Linux with a desktop keyring** (GNOME Keyring, KWallet's Secret Service): the keyring, through `secret-tool`.
- **Anywhere else**, or when the keychain doesn't answer: `~/.portico/key.json`, readable only by its owner.

`portico join` says which one was used, and so does the computer's row under Settings › Computers.

A keychain keeps the key out of backups, file sync and a copied home folder. It does not stop a program already
running as the same user from asking for the key.

A session that can't reach the keychain can't use the key: over SSH on a Mac, or on a Linux machine with no desktop
session. To keep the key in the file there, set `PORTICO_KEY_STORAGE=file` before running the join.

### If the key is lost

A reinstall, a reset keychain or a deleted `key.json` loses the key, and Portico then refuses the computer's token.
The plugin says so in the session. Run the join again, as above: the computer gets a new key and keeps everything
else. Portico's page for that request says that it came without the old key, which is expected here and is also what
someone holding only a copied token would send: allow it only when the join was run on that computer a moment before.

Messages the old key signed still show as verified.

### If the key is there but can't be read

A locked keychain, or a `key.json` whose owner can't open it, is not a lost key: the registered key is still there.
The plugin says which it is and how to get the key back (unlock the keychain; `chmod 600` the file), and the join
stops without making a new key, so nothing is ever written over a key it couldn't read. Once the key can be read
again, restart the session and everything works as before. A new key is made only when the old one is provably gone:
the keychain answers and has no such entry, or `key.json` is missing or readable and doesn't hold it.

While the key can't be read, nothing this computer sends reaches Portico, and `leave` removes nothing: Portico still
has the computer and can't be told to remove it without the key. `leave` says so and keeps everything in place.
Remove the computer under Settings › Computers, or unlock the keychain, and run `leave` again.

### Going back to an older plugin

A plugin older than 0.16.0 can't make the proof a key needs, so on a computer that registered a key it is refused.
Before going back, take the key off: on Portico, Settings › Computers, the computer's row, **Remove key**. The
computer then works on its token alone again, and its messages show as relayed.

### Older Portico servers

Plugin 0.16.0 works with a Portico server from before signing keys: the join there registers no key, and nothing is
signed or checked.
