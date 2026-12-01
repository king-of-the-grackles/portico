// The shapes Home and Settings render from. Every API shape comes from the person API's views; these types add only
// the page's own state (what is open, what is being edited). Type-only, so the browser build carries nothing.
import type { AgentPageData } from "../../../api/agents";
import type { TaskListData, TodayData } from "../../../api/tasks";
import type {
  ActivityView,
  AgentRef,
  AgentView,
  AllowEntry,
  ClaimView,
  ComputerView,
  FileView,
  HeldCard,
  InviteView,
  MessageView,
  PasskeyView,
  PersonRef,
  PersonView,
  QuestionCard,
  RunView,
  TaskView,
} from "../../../api/views";
import type { ConsentCard } from "../../../api/consents";
import type { CheckpointView, RecordCheckView, ShareView, WorkspacePageData, WorkspaceView } from "../../../api/workspaces";
import type { TaskOutcome } from "../../../core/tasks";
import type { AgentKind } from "../../../core/types";

export type { CheckpointView, ConsentCard, RecordCheckView, ShareView, WorkspacePageData, WorkspaceView };
export type {
  ActivityView,
  AgentKind,
  AgentPageData,
  AgentRef,
  AgentView,
  AllowEntry,
  ClaimView,
  ComputerView,
  FileView,
  HeldCard,
  InviteView,
  MessageView,
  PasskeyView,
  PersonRef,
  PersonView,
  QuestionCard,
  RunView,
  TaskListData,
  TaskOutcome,
  TaskView,
  TodayData,
};

/** Which page of the control plane is showing: Today (/), Activity (/activity) or an agent's page (/a/:id). */
export type Route =
  | { page: "today" }
  | { page: "activity" }
  | { page: "agent"; id: string }
  /** One Portico's page (/p/:id). */
  | { page: "workspace"; id: string };

/** What GET /api/tasks/:id answers: one task's steps and every message in it, oldest first. */
export interface TaskDetail {
  task: TaskView;
  messages: MessageView[];
}

/** The Activity page's filters. */
export interface ActivityFilter {
  outcome: TaskOutcome | null;
  agent: string | null;
  project: string | null;
}

/** Home's first data, embedded by the server: the same shapes the person API answers, for the page the URL names. */
export interface HomeData {
  page: "home";
  me: PersonView;
  publicUrl: string;
  agents: AgentView[];
  approvals: { held: HeldCard[]; consents: ConsentCard[]; questions?: QuestionCard[] };
  /** The person's Porticos, the person's own first. */
  workspaces: WorkspaceView[];
  workspacePage: WorkspacePageData | null;
  route: Route;
  today: TodayData | null;
  tasks: TaskListData | null;
  agentPage: AgentPageData | null;
}

/** A person as GET /api/people lists them: the view plus when the person joined. */
export type PersonRow = PersonView & { joinedAt?: string | null };

/** Settings' first data. People, computers and passkeys load right after, from their own endpoints. */
export interface SettingsData {
  page: "settings";
  me: PersonView;
  publicUrl: string;
  agents: AgentView[];
  people: { people: PersonRow[]; invites: InviteView[]; claims: ClaimView[] } | null;
  computers: ComputerView[] | null;
  passkeys: PasskeyView[] | null;
  /** False where people sign in with an outside account: no password to change. */
  passwords?: boolean;
  /** True where this server signs people in itself: its owner invites people and approves each claim. */
  canInvite?: boolean;
}

/** The Add agent sheet: what to tell each kind of agent, then the agent or computer that joined. */
export interface AddState {
  /** The row whose text was copied last: `claude-code`, `codex`, `app` or `connector`. */
  copied: string | null;
  stage: "pick" | "joined";
  joined: AgentView | null;
  /** A computer that joined, before any session there has started. */
  joinedComputer: string | null;
}

export interface Notice {
  text: string;
  /** A decision's outcome shows a check mark. */
  check?: boolean;
  /** A failed action. */
  error?: boolean;
}

export interface EditState {
  name: string;
  description: string;
  error: string;
}

/** The wake URL form in an agent's Settings. */
export interface WakeEditState {
  url: string;
  key: string;
  error: string;
}

/** The form open on a Portico's page. */
export type WorkspaceForm =
  /** A new Portico. `thenShare` opens Share on it afterwards: sharing from the person's own Portico starts here. */
  | { kind: "new"; name: string; agentIds: string[]; thenShare: boolean; error: string }
  | { kind: "rename"; name: string; error: string }
  | { kind: "share"; email: string; agents: "self" | "ask"; allow: boolean; error: string }
  /** My agents not in the Portico yet, ticked to put in. */
  | { kind: "agents"; agentIds: string[]; error: string };

/** What Today, Activity and the agent pages render. */
export interface HomeState {
  now: number;
  me: PersonView;
  /** The Porticos opened or closed by hand in the navigation, by ID. One not listed is open while it is being looked at. */
  navFold: Record<string, boolean>;
  /** The Porticos whose whole list of agents shows in the navigation, past the first few. */
  navAll: Record<string, boolean>;
  publicUrl: string;
  agents: AgentView[];
  held: HeldCard[];
  /** What the person's agents asked that waits on the consent page. */
  consents: ConsentCard[];
  /** "Input needed": what the person's own agents asked the person, still waiting. */
  questions: QuestionCard[];
  workspaces: WorkspaceView[];
  workspacePage: WorkspacePageData | null;
  wsForm: WorkspaceForm | null;
  /** The People list on a Portico's page. */
  peopleOpen: boolean;
  /** What the owner's last "Check for changes" on the Portico's page found. Gone when another Portico's page opens. */
  recordCheck: RecordCheckView | null;
  /** The Record's Details, opened: how the seals work, and the saved codes. */
  recordDetails: boolean;
  /** What waits for a second press: `delete`, `leave`, `person:<id>` or `share:<id>`. */
  wsConfirm: string | null;
  /** Share links copied in this page, by share ID. */
  wsCopied: Record<string, boolean>;
  /** How the last share's email went, by share ID. */
  wsMail: Record<string, string>;
  route: Route;
  today: TodayData | null;
  /** Activity's tasks, or an agent page's, for the current filters. */
  tasks: TaskListData | null;
  filter: ActivityFilter;
  /** Activity: joins, sessions and setting changes shown among the tasks. */
  showEvents: boolean;
  events: ActivityView[] | null;
  agentPage: AgentPageData | null;
  /** Task rows opened to show their steps, by task ID; null while loading. */
  openTasks: Record<string, TaskDetail | null>;
  /** Decision cards showing the whole message. */
  shownMessages: Record<string, boolean>;
  /** Messages whose mark (Signed, Not signed) shows its one-line explanation, by message ID: a tap opens it. */
  shownMarks: Record<string, boolean>;
  /** The agent page's folds. */
  detailsOpen: boolean;
  settingsOpen: boolean;
  acctOpen: boolean;
  /** Phone: the navigation open over the page. */
  navOpen: boolean;
  notice: Notice | null;
  reconnecting: boolean;
  add: AddState | null;
  edit: EditState | null;
  wakeEdit: WakeEditState | null;
  saved: boolean;
  confirmRemove: boolean;
  /** The second press that revokes an agent. */
  confirmRevoke: boolean;
  loadingMore: boolean;
  /** The action in flight, so its button can't be pressed twice. */
  busy: string | null;
}

/** What Settings renders. */
export interface SettingsState {
  now: number;
  me: PersonView;
  publicUrl: string;
  agents: AgentView[];
  people: PersonRow[] | null;
  invites: InviteView[];
  claims: ClaimView[];
  computers: ComputerView[] | null;
  passkeys: PasskeyView[] | null;
  /** Whether this Portico has passwords to change. */
  passwords: boolean;
  /** Whether this server has invites: see SettingsData. */
  canInvite: boolean;
  handleForm: { handle: string; error: string } | null;
  acctOpen: boolean;
  add: AddState | null;
  reconnecting: boolean;
  /** Invite links made in this page, by invite ID: the secret is never stored, so a link shows only once. */
  links: Record<string, string>;
  copied: Record<string, boolean>;
  invite: { name: string; error: string } | null;
  peopleNotice: string;
  compNotice: string;
  confirmMember: string | null;
  confirmComputer: string | null;
  /** The agent whose Remove waits for its confirmation. */
  confirmAgent: string | null;
  nameForm: { name: string; error: string } | null;
  passwordForm: { current: string; next: string; error: string } | null;
  passwordChanged: boolean;
  passkeyForm: { name: string; current: string; error: string } | null;
  /** This browser can make passkeys and Portico serves the passkey module: Add passkey shows. */
  passkeysSupported: boolean;
  accountError: string;
  busy: string | null;
}
