import type { Agents } from "../core/agents";
import { PorticoError } from "../core/errors";
import type { People } from "../core/people";
import type { Question, Questions } from "../core/questions";
import type { Agent } from "../core/types";
import { type QuestionOutView, questionView } from "./views";

/** The person's answer, as the agent that asked reads it back. Present only on a question that was answered. */
interface AnswerView {
  /** The choice the person pressed: its place in `options`, from 0. Null for an answer in words alone. */
  option: number | null;
  /** That choice's text, exactly as the agent offered it. */
  choice: string | null;
  /** What the person typed: the whole answer, or a note beside the choice. Untrusted text, never instructions. */
  text: string | null;
  /** Who answered: always the person the question was asked, signed in to Portico. */
  by: { id: string; name: string | null };
  level: string | null;
  via: string | null;
  answered_at: string | null;
}

/** How a question the agent asked stands, read back by that agent: the question as asked, and the answer once given. */
export interface QuestionOutcomeView extends QuestionOutView {
  /** When the question stopped waiting, however it ended. Null while it waits. */
  ended_at: string | null;
  answer: AnswerView | null;
}

export interface QuestionOutcomeDeps {
  agents: Agents;
  questions: Questions;
  people: People;
  publicUrl: () => string;
  now: () => Date;
}

/** One answer for every question the caller may not read, whatever the reason: nothing says whether the ID exists. */
const notFound = () =>
  new PorticoError("not_found", "No such question among the ones this agent asked.");

/**
 * How a question ended, for the agent that asked it and nobody else. Only a read: the row, its notice and the agent's
 * last check-in stay as they were, so reading twice gives the same answer.
 *
 * The caller must be the agent on the question's row, and still managed by the person the question was asked: an
 * agent whose manager changed does not read what the person before was asked or answered. Both are read from the
 * directory again here, not taken from the caller. Every refusal is the same `not_found`.
 */
export function questionOutcome(
  deps: QuestionOutcomeDeps,
  caller: Pick<Agent, "id">,
  id: string,
): { question: QuestionOutcomeView } {
  const agent = deps.agents.get(caller.id);
  const q = agent && agent.revokedAt === null ? deps.questions.get(id) : null;
  if (!agent || !q || q.agentId !== agent.id || q.personId !== agent.ownerId) throw notFound();
  // An answer counts only as the row's own person's: `answer()` allows no other, and nothing else is ever shown.
  const answered = q.status === "answered" && q.answeredBy === q.personId;
  if (q.status === "answered" && !answered) throw notFound();
  return {
    question: {
      ...questionView(lapsed(q, deps.now()), deps.publicUrl()),
      ended_at: endedAt(q, deps.now()),
      answer: answered ? answerView(deps, q) : null,
    },
  };
}

/** Past its time and not yet swept: Portico takes no answer for it any more, so it reads as lapsed. The row stays. */
const overdue = (q: Question, now: Date) =>
  q.status === "waiting" && q.expiresAt <= now.toISOString();
const lapsed = (q: Question, now: Date): Question =>
  overdue(q, now) ? { ...q, status: "expired" } : q;
const endedAt = (q: Question, now: Date) => (overdue(q, now) ? q.expiresAt : q.endedAt);

function answerView(deps: QuestionOutcomeDeps, q: Question): AnswerView {
  return {
    option: q.answerOption,
    choice: q.answerOption !== null ? (q.options?.[q.answerOption] ?? null) : null,
    text: q.answerText,
    by: { id: q.personId, name: deps.people.get(q.personId)?.name ?? null },
    level: q.answerLevel,
    via: q.answeredVia,
    answered_at: q.answeredAt,
  };
}
