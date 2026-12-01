import { checkpointCode, type RecordCheck } from "../core/checkpoints";
import { type Context, Hono } from "hono";
import type { Core } from "../core/core";
import { PorticoError } from "../core/errors";
import { DEAD_LINK, type Share } from "../core/shares";
import { recordWords } from "../core/record-words";
import { quote } from "../core/consent-words";
import type { AgentsPolicy, Person, Workspace, WorkspaceKind } from "../core/types";
import { type PersonEnv, currentPerson } from "./context";
import { jsonObject } from "./session";
import { type PersonRef, porticoPhrase, porticoTitle } from "./views";

/** A Portico (a workspace, in this code) as the signed-in person sees it. */
export interface WorkspaceView {
  id: string;
  /** Its heading: "Personal Portico" for the person's own, otherwise the name someone gave it or the people in it. */
  name: string;
  /** The same inside a sentence: "your Personal Portico", "the Launch Portico". */
  phrase: string;
  /** Whether someone gave it a name. Without one it is named after the people in it. */
  named: boolean;
  /** The shared Portico the person started with, not renamed yet. */
  starter: boolean;
  kind: WorkspaceKind;
  owner: PersonRef;
  isOwner: boolean;
  /** Whether a share link can be for one email address only: where signing in verifies addresses. Absent means yes. */
  linksByEmail?: boolean;
  /**
   * Everyone in it, the owner first. A personal workspace holds only its owner. `agents` is the owner's choice for the
   * person: `self`, the person adds more of the person's own agents alone; `ask`, each one waits for the owner.
   * `allowed` says whether that person's agents get through to the signed-in person's agents without being asked about.
   */
  people: (PersonRef & { agents: AgentsPolicy; allowed: boolean })[];
  /** Set while the owner has it paused: nothing moves through it. */
  pausedAt: string | null;
  /** Every agent in it, whoever manages each. */
  agentIds: string[];
  /** Something in it waits for the person: a held message, or an agent's request about the workspace. */
  needs: boolean;
}

/** A share link, for the people who may see it. */
export interface ShareView {
  id: string;
  workspaceId: string;
  /** The address the link was emailed to, or null for a link to hand over. */
  email: string | null;
  /** The owner's choice for the person the link lets in. */
  agents: AgentsPolicy;
  createdBy: PersonRef;
  createdAt: string;
  expiresAt: string;
  /** The person who came in with the link. */
  claimedBy: PersonRef | null;
  link: string | null;
  /** How the email just sent went: `sent`, or why none left. Absent when nothing was sent now. */
  mail?: string | null;
  /** How many times the email has gone out or been tried. */
  mails: number;
}

export function workspaceViews(core: Core, me: Person) {
  const { workspaces, people, shares, settings } = core;
  const ref = (id: string): PersonRef => {
    const person = people.get(id);
    return { id, name: person?.name ?? "", ...(person?.handle ? { handle: person.handle } : {}) };
  };
  /** The workspaces where something waits for the person. */
  const needing = (): Set<string> => {
    const found = new Set<string>();
    for (const request of core.consents.waitingFor(me.id)) if (request.workspaceId) found.add(request.workspaceId);
    // Each held message says which workspace it is in: the one whose content database holds the message.
    for (const message of core.approvals.heldFor(me.id)) found.add(message.workspaceId);
    return found;
  };
  const workspace = (w: Workspace, needs: Set<string> = needing()): WorkspaceView => ({
    id: w.id,
    name: porticoTitle(w, me),
    phrase: porticoPhrase(w, me),
    named: w.named,
    starter: w.starter === true,
    kind: w.kind,
    owner: ref(w.ownerId),
    isOwner: w.ownerId === me.id,
    linksByEmail: core.shares.bindsEmail,
    people: [w.ownerId, ...workspaces.peopleIn(w.id).filter((id) => id !== w.ownerId)].map((id) => ({
      ...ref(id),
      agents: workspaces.policyOf(w.id, id),
      allowed: core.contacts.has(me.id, id),
    })),
    pausedAt: w.pausedAt,
    agentIds: workspaces.agentsIn(w.id),
    needs: needs.has(w.id),
  });
  const share = (s: Share, mail: string | null = null): ShareView => {
    const secret = shares.secretFor(me.id, s.id);
    return {
      id: s.id,
      workspaceId: s.workspaceId,
      email: s.email,
      agents: s.agentsPolicy,
      createdBy: ref(s.createdBy),
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
      claimedBy: s.claimedBy ? ref(s.claimedBy) : null,
      link: secret ? `${settings.publicUrl()}/share#${secret}` : null,
      mails: core.mail.sends(s.id),
      ...(mail === null ? {} : { mail }),
    };
  };
  return {
    workspace,
    share,
    /** The person's workspaces: the person's own first, then shared ones, the oldest first. */
    list: (): WorkspaceView[] => {
      workspaces.personal(me.id);
      const needs = needing();
      return workspaces.forPerson(me.id).map((w) => workspace(w, needs));
    },
  };
}

/** One line of a Portico's record: Portico's own sentence, with no message subject or text. */
export interface RecordView {
  id: string;
  at: string;
  kind: string;
  text: string;
}

/** What a workspace's page shows besides the workspace itself. */
export interface WorkspacePageData {
  workspace: WorkspaceView;
  shares: ShareView[];
  /** The Portico's record, newest first: who came in and left, shares, holds, refused sends and pauses. */
  record: RecordView[];
  /** What the people here asked the owner: agents waiting to come in. Only for the owner. */
  asks: { id: string; link: string; text: string; expiresAt: string }[];
  /**
   * Checkpoints of the Portico's chained record, newest first, for its owner: where the record and the messages stood
   * at a moment, as a short code to hold against the one a record email carried.
   */
  checkpoints: CheckpointView[];
  /** The checkpoints can't be read at all (the table they are kept in is gone): the page says so, and Check for changes reports it. */
  checkpointsUnreadable?: boolean;
}

/** A checkpoint as the page lists it: which chain, how far it had got, when, and the code. Never a name or a word of content. */
export interface CheckpointView {
  log: "activity" | "messages";
  /** The place of the chain's newest link then. The record's places are the server's, shared by every Portico. */
  seq: number;
  /** How many links the chain had then: the count the page and the record email both name. */
  entries: number;
  at: string;
  code: string;
}

/** What "Check for changes" answers: for each chain, how many entries it has and what was found. Numbers only. */
export interface RecordCheckView {
  checkedAt: string;
  ok: boolean;
  /** Whether a checkpoint of the record as it stands was made with this check: never of a record that didn't check clean. */
  checkpointed?: boolean;
  logs: {
    log: "activity" | "messages";
    entries: number;
    /** Entries or messages no link covers, as expected (from before the chain began, or older than its links): not checked. */
    older: number;
    removed: number;
    broken: number;
    changed: number;
    missing: number;
    checkpoints: number;
    checkpointsDiffer: number;
    ok: boolean;
  }[];
}

export function recordCheckView(check: RecordCheck, older: Partial<Record<"activity" | "messages", number>> = {}): RecordCheckView {
  return {
    checkedAt: check.checkedAt,
    ok: check.ok,
    logs: check.logs.map((log) => ({
      log: log.log,
      entries: log.chain.entries,
      older: older[log.log] ?? 0,
      removed: log.chain.removed,
      broken: log.chain.broken.length + (log.chain.anchorAhead ? 1 : 0),
      changed: log.chain.changed.length,
      // Gone where Portico removed nothing: an entry or message whose link is there, or a link whose entry or message is.
      missing: log.chain.missing.length + log.chain.unlinked,
      checkpoints: log.checkpoints.length,
      checkpointsDiffer: log.checkpoints.filter((c) => c.state === "differs" || c.state === "unsigned").length,
      ok: log.ok,
    })),
  };
}

/** A Portico's record as one person in it reads it. */
export function recordFor(core: Core, me: Person, workspace: Workspace): RecordView[] {
  const person = (id: string | null) => {
    const p = id ? core.people.get(id) : null;
    return p ? `${p.name}${p.handle ? ` (${p.handle})` : ""}` : null;
  };
  const names = {
    person,
    agent: (id: string | null) => {
      const agent = id ? core.agents.get(id) : null;
      return agent ? core.agents.addressFor(agent, me.id) : null;
    },
    email: (id: string | null) => (id && workspace.ownerId === me.id ? (core.people.get(id)?.email ?? null) : null),
  };
  return core.activity.recordOf(workspace.id, { forPerson: me.id }).flatMap((entry) => {
    const text = recordWords(entry, names);
    return text === null ? [] : [{ id: entry.id, at: entry.at, kind: entry.kind, text }];
  });
}

export function workspacePageData(core: Core, me: Person, id: string): WorkspacePageData {
  const views = workspaceViews(core, me);
  const workspace = core.workspaces.requireFor(me.id, id);
  const asks = core.consents
    .waitingFor(me.id)
    .filter((request) => request.kind === "admit_agent" && request.workspaceId === workspace.id)
    .map((request) => {
      const asker = request.detail.personId ? core.people.get(request.detail.personId) : null;
      const subject = request.detail.agentId ? core.agents.get(request.detail.agentId) : null;
      return {
        id: request.id,
        link: `/c/${request.id}`,
        text: `${asker?.name ?? "A person here"} asks to put the agent ${quote(subject ? core.agents.addressFor(subject, me.id) : "agent")} in.`,
        expiresAt: request.expiresAt,
      };
    });
  const shown = workspace.ownerId === me.id ? core.checkpoints.shown(workspace.id, 10) : { checkpoints: [], unreadable: false };
  return {
    workspace: views.workspace(workspace),
    shares: core.shares.openFor(me.id, workspace.id).map((s) => views.share(s)),
    record: recordFor(core, me, workspace),
    asks,
    checkpoints: workspace.ownerId === me.id ? shown.checkpoints.map((c) => ({ log: c.log, seq: c.seq, entries: c.entries, at: c.at, code: checkpointCode(c.head) })) : [],
    ...(workspace.ownerId === me.id && shown.unreadable ? { checkpointsUnreadable: true } : {}),
  };
}

/**
 * Porticos, for the signed-in person. One nobody shared with the person answers 404, like one that isn't there. The
 * JSON keeps the code's word for a Portico, `workspace`.
 *
 *   GET    /api/porticos                         → { workspaces }
 *   POST   /api/porticos { name?, agentIds? }    → { workspace }: a new one with the person's agents, named or not
 *   GET    /api/porticos/:id                     → { workspace, shares }
 *   PATCH  /api/porticos/:id { name }            → { workspace }
 *   POST   /api/porticos/:id/record/check        → { check }: the owner checks the chained record
 *   DELETE /api/porticos/:id
 *   PUT    /api/porticos/:id/agents/:agentId     DELETE the same: the person's own agents in and out, the person's
 *                                                own Portico included (taking an agent out of it, and putting it back).
 *                                                Where the owner chose to be asked, PUT answers 202 { waiting }: the
 *                                                agent comes in once the owner allows the request.
 *   DELETE /api/porticos/:id/people/:personId    the owner removes someone, or anyone leaves
 *   PATCH  /api/porticos/:id/people/:personId { agents }  the owner's choice for that person: self or ask
 *   PUT    /api/porticos/:id/pause               DELETE the same: the owner pauses and resumes
 *   POST   /api/porticos/:id/shares { email?, agents? }   → { share }: a link for one person, made by the owner
 *   DELETE /api/contacts/:personId               ask again about that person's agents' messages
 *   POST   /api/shares/:id/mail                    → { share }: the share's email again
 *   DELETE /api/shares/:id
 */
export function workspaceRoutes(core: Core): Hono<PersonEnv> {
  const { workspaces, shares } = core;
  const route = new Hono<PersonEnv>();
  const views = (c: Context<PersonEnv>) => workspaceViews(core, currentPerson(c));

  route.get("/porticos", (c) => c.json({ workspaces: views(c).list() }));

  route.post("/porticos", async (c) => {
    const me = currentPerson(c);
    const body = await jsonObject(c);
    const ids = Array.isArray(body.agentIds) ? body.agentIds.filter((id): id is string => typeof id === "string") : [];
    const workspace = core.db.transaction(() => {
      const made = workspaces.create(me.id, body.name);
      for (const id of ids) workspaces.addAgent(me.id, made.id, id);
      return made;
    })();
    return c.json({ workspace: workspaceViews(core, me).workspace(workspace) }, 201);
  });

  route.get("/porticos/:id", (c) => c.json(workspacePageData(core, currentPerson(c), c.req.param("id"))));

  // "Check for changes": the Portico's chains are read whole and held against their fingerprints and checkpoints. For
  // the owner, and asked for, since it reads everything the chains cover. The check comes first; a checkpoint is made
  // afterwards, and only of a record that checked clean, so the page has one to show and none is put over damage.
  route.post("/porticos/:id/record/check", (c) => {
    const me = currentPerson(c);
    const workspace = workspaces.requireFor(me.id, c.req.param("id"));
    if (workspace.ownerId !== me.id) throw new PorticoError("not_allowed", "Only the owner of a Portico checks its record.");
    const found = core.checkpoints.checkAndMark(workspace.id);
    // What no check covers, so the page can say what was not checked. A count that can't be read is left at none:
    // the check itself already reports a record that can't be read.
    const count = (run: () => number): number => {
      try {
        return run();
      } catch {
        return 0;
      }
    };
    const older = { activity: count(() => core.activity.unchained(workspace.id)), messages: count(() => core.messages.unchained(workspace.id)) };
    return c.json({ check: { ...recordCheckView(found, older), checkpointed: found.checkpointed } });
  });

  route.patch("/porticos/:id", async (c) => {
    const me = currentPerson(c);
    const body = await jsonObject(c);
    workspaces.requireFor(me.id, c.req.param("id"));
    return c.json({ workspace: workspaceViews(core, me).workspace(workspaces.rename(me.id, c.req.param("id"), body.name)) });
  });

  route.delete("/porticos/:id", (c) => {
    const me = currentPerson(c);
    workspaces.requireFor(me.id, c.req.param("id"));
    workspaces.remove(me.id, c.req.param("id"));
    return c.body(null, 204);
  });

  route.put("/porticos/:id/agents/:agentId", (c) => {
    const me = currentPerson(c);
    const workspace = workspaces.requireFor(me.id, c.req.param("id"));
    // The owner chose to be asked for each agent this person adds: the request goes to the owner.
    if (workspaces.asksOwner(workspace.id, me.id)) {
      const agent = core.agents.get(c.req.param("agentId"));
      if (!agent || agent.ownerId !== me.id) throw new PorticoError("not_allowed", "Only the person who manages an agent can add the agent to a Portico.");
      const request = core.consents.askOwner(me.id, workspace.id, agent);
      return c.json({ waiting: true, expiresAt: request.expiresAt }, 202);
    }
    workspaces.addAgent(me.id, workspace.id, c.req.param("agentId"));
    return c.body(null, 204);
  });

  route.put("/porticos/:id/pause", (c) => {
    const me = currentPerson(c);
    return c.json({ workspace: workspaceViews(core, me).workspace(workspaces.pause(me.id, c.req.param("id"))) });
  });

  route.delete("/porticos/:id/pause", (c) => {
    const me = currentPerson(c);
    return c.json({ workspace: workspaceViews(core, me).workspace(workspaces.resume(me.id, c.req.param("id"))) });
  });

  route.patch("/porticos/:id/people/:personId", async (c) => {
    const me = currentPerson(c);
    const body = await jsonObject(c);
    workspaces.setPolicy(me.id, c.req.param("id"), c.req.param("personId"), body.agents);
    return c.body(null, 204);
  });

  // First contact: taking a person off the list means the next message from that person's agents is asked about again.
  route.delete("/contacts/:personId", (c) => {
    core.approvals.removeAllowedPerson(currentPerson(c).id, c.req.param("personId"));
    return c.body(null, 204);
  });

  route.delete("/porticos/:id/agents/:agentId", (c) => {
    const me = currentPerson(c);
    workspaces.removeAgent(me.id, c.req.param("id"), c.req.param("agentId"));
    return c.body(null, 204);
  });

  route.delete("/porticos/:id/people/:personId", (c) => {
    const me = currentPerson(c);
    workspaces.removePerson(me.id, c.req.param("id"), c.req.param("personId"));
    return c.body(null, 204);
  });

  // What a share link is for, for whoever holds the link: the Portico's name and who invites. The link is the
  // credential, so no sign-in is needed; a link that doesn't work answers the same 404 whatever the reason. A signed-in
  // person also learns whether the link is for that account, and which of the person's agents could come along.
  route.post("/share-links/preview", async (c) => {
    const body = await jsonObject(c);
    const share = shares.usable(body.link);
    const workspace = workspaces.get(share.workspaceId)!;
    const by = core.people.get(share.createdBy);
    const me = c.get("person");
    const mine = me && me.status === "active" ? core.agents.ownedBy(me.id).filter((a) => a.revokedAt === null) : [];
    return c.json({
      portico: workspace.name,
      by: by?.name ?? "",
      signedIn: me !== null,
      ...(me
        ? {
            me: me.email ?? me.name,
            ready: me.handle !== null && me.status === "active",
            forMe: shares.mayClaim(share, me),
            already: workspaces.hasPerson(workspace.id, me.id),
            workspaceId: workspaces.hasPerson(workspace.id, me.id) ? workspace.id : null,
            agents: mine.map((a) => ({ id: a.id, label: core.agents.nameFor(a, me.id) })),
          }
        : {}),
    });
  });

  // The signed-in person comes into the link's Portico, from the page behind the link, with the agents ticked there
  // (none is fine: agents can be added afterwards). The same step an agent asks for with join_portico, taken by the
  // person in the person's own browser, so nothing more is asked.
  route.post("/share-links/enter", async (c) => {
    const me = currentPerson(c);
    // The same gates as the consent page: an account the owner hasn't approved yet, or one with no handle, joins nothing.
    if (me.status !== "active") throw new PorticoError("not_allowed", "Waiting for the owner to approve this account.");
    if (me.handle === null) throw new PorticoError("bad_request", "Pick a handle first.");
    const body = await jsonObject(c);
    const share = shares.usable(body.link);
    if (!shares.mayClaim(share, me)) throw new PorticoError("not_found", DEAD_LINK);
    const ids = Array.isArray(body.agents) ? body.agents.filter((id): id is string => typeof id === "string") : [];
    const picked = core.agents.ownedBy(me.id).filter((a) => a.revokedAt === null && ids.includes(a.id));
    const workspace = core.db.transaction(() => shares.enter(share, me, picked, { allowInviter: body.allow === true }))();
    return c.json({ workspace: { id: workspace.id, name: workspace.name } });
  });

  route.post("/porticos/:id/shares", async (c) => {
    const me = currentPerson(c);
    const body = await jsonObject(c);
    const { share, secret } = shares.create(me.id, c.req.param("id"), { email: body.email, agents: body.agents, allow: body.allow });
    let mail: string | null = null;
    if (share.email !== null) mail = await core.mail.send(share, `${core.settings.publicUrl()}/share#${secret}`, me, workspaces.get(share.workspaceId)?.name ?? "a Portico");
    return c.json({ share: workspaceViews(core, me).share(share, mail) }, 201);
  });

  // Sends a share's email again: the person who made the link, at most twice more, an hour apart.
  route.post("/shares/:id/mail", async (c) => {
    const me = currentPerson(c);
    const share = shares.get(c.req.param("id"));
    const secret = share && share.createdBy === me.id ? shares.secretFor(me.id, share.id) : null;
    if (!share || !secret || share.email === null) throw new PorticoError("not_found", "No such share link.");
    const mail = await core.mail.send(share, `${core.settings.publicUrl()}/share#${secret}`, me, workspaces.get(share.workspaceId)?.name ?? "a Portico");
    return c.json({ share: workspaceViews(core, me).share(share, mail) });
  });

  route.delete("/shares/:id", (c) => {
    shares.revoke(currentPerson(c).id, c.req.param("id"));
    return c.body(null, 204);
  });

  return route;
}
