// The example board: a walk through what e2e/preview.sh seeds. It only looks, and types without sending, so it can be
// made again on the same preview.
//
//   bun e2e/shots.ts --preview preview
import type { Board } from "../lib/board";

export default {
  title: "What waits for Chris in the preview",
  steps: [
    {
      name: "signed-out",
      as: null,
      path: "/",
      says: "A visitor who isn't signed in gets the sign-in page.",
    },
    {
      name: "today",
      as: "chris",
      path: "{today}",
      do: [{ waitFor: "{task}" }],
      says: "Chris opens Today: a message waits for his approval, his agent asks him a question, and the launch task is in progress.",
    },
    {
      name: "question",
      as: "chris",
      path: "{question}",
      do: [
        { click: "Something else" },
        { fill: "Your answer to Grok Bot", with: "Ship on Friday if the review can start today." },
      ],
      says: "On the question's own page he picks Something else and types his answer. Nothing goes to the agent until Send answer.",
    },
    {
      name: "held",
      as: "chris",
      path: "{held}",
      says: "Dana's agent asks for the press list. The message waits on its own page until Chris allows it.",
    },
    {
      name: "join",
      as: "chris",
      path: "{join}",
      says: "An agent called atlas asks to join. The page says to allow it only if he started it himself.",
    },
    {
      name: "launch",
      as: "robert",
      path: "{portico}",
      do: [{ waitFor: "Other people's agents" }],
      says: "Robert, signed in as himself, opens Launch: who made it, and everyone's agents in it.",
    },
  ],
} satisfies Board;
