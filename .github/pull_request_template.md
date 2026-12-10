## What changed

<!-- In plain words: what is different for a user or for whoever runs Portico, and why. -->

## How it was tested

<!-- `bun run typecheck`, `bun run test`, `bun run typecheck` in e2e/, and `e2e/local.sh` for anything a browser shows. -->

## Can a user see it?

<!--
Yes, when a user would see or do something differently: a screen, its wording, a flow, an email.
Then add the label `visible` to this pull request and name the flows to record on dev, from e2e/smoke/flows/:

Smoke flows: join

After the merge, the deploy records those flows on dev and keeps the recording; nobody watches it before production.
No, when every screen and email stays as it was (code, tests, deploy, docs): no label, and delete the line above.
-->

## Does it change the database?

<!-- A change to server/src/migrations.ts or server/src/db.ts waits for a person: say so here. -->
