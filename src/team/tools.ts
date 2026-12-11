import { z } from "zod";
import { defineTool } from "../platform/ports/tool-factory.ts";
import type { CanonicalToolContext, CanonicalToolDef } from "../platform/types.ts";
import type { TeamRuntime } from "./runtime.ts";

const teamId = z.string().min(1).describe("Team ID returned by team_create or team_status");

/** Default page size for team_status event reads (bounded tool payload). */
export const TEAM_STATUS_DEFAULT_EVENT_LIMIT = 50;
/** Maximum events a caller may request per team_status page. */
export const TEAM_STATUS_MAX_EVENT_LIMIT = 500;

export function createTeamTools(source: TeamRuntime | ((context: CanonicalToolContext) => TeamRuntime)): Record<string, CanonicalToolDef> {
  const resolve = (context: CanonicalToolContext) => typeof source === "function" ? source(context) : source;
  return {
    team_list_roles: defineTool({
      description: "Discover top-level roles available for peer collaboration. Works without an active role. Private subroles are not team candidates.",
      args: {},
      async execute(_args, context) { const runtime = resolve(context); return JSON.stringify(runtime.roles()); },
    }),
    team_create: defineTool({
      description: "Create a durable team for complementary specialties. The current role/session becomes its creator. Returns a receipt with team/member IDs and turn budget; use team_status to read the stored goal and history. Add peers with team_add.",
      args: { name: z.string().min(1).max(200), goal: z.string().min(1).max(16000), max_turns: z.number().int().min(1).max(100).optional() },
      async execute(args, context) {
        const runtime = resolve(context);
        const state = runtime.create(context, args.name, args.goal, args.max_turns);
        return JSON.stringify({ id: state.id, name: state.name, status: state.status,
          ownerSessionId: state.ownerSessionId, ownerRoleId: state.ownerRoleId, createdAt: state.createdAt,
          maxTurns: state.maxTurns, turns: state.turns,
          members: state.members.map(({ id, roleId, sessionId, status }) => ({ id, roleId, sessionId, status })) });
      },
    }),
    team_add: defineTool({
      description: "Creator only: record a top-level role as a team member. This does not start a turn; the member's first woken event (a message or task event addressed to it) starts it with the goal, roster and tasks.",
      args: { team_id: teamId, role_id: z.string().min(1) },
      async execute(args, context) { const runtime = resolve(context); return JSON.stringify(runtime.add(context, args.team_id, args.role_id)); },
    }),
    team_send_event: defineTool({
      description: "Publish a peer message or task event. Returns event metadata without echoing content; team_status can retrieve the stored event. task_claim atomically reserves a task; act only after success. Claim leases last 30 minutes and can be renewed. Complete/release only tasks you own. Messages, offered/completed/released tasks wake peers; claims and turn notices do not. task_offer normally wakes every member: pass wake:false to register the task without waking anyone, and/or set recipient to wake one member. Recipients affect wake routing; every event is readable by the whole team. A recipient that resolves to the sender is rejected, because an event addressed to itself would wake nobody.",
      args: { team_id: teamId, kind: z.enum(["message", "task_offer", "task_claim", "task_complete", "task_release"]),
        content: z.string().min(1).max(16000), task_id: z.string().min(1).max(200).optional(),
        recipient: z.string().min(1).optional().describe("Member ID or role ID of one active peer that should receive this event; omit to wake every other member. The creator is a member too, so addressing the sender is rejected"),
        wake: z.boolean().optional().describe("Wake peers for this event; task_claim never wakes. Defaults to true") },
      async execute(args, context) {
        const runtime = resolve(context);
        const event = runtime.send(context, args.team_id, args);
        return JSON.stringify({ id: event.id, seq: event.seq, type: event.type, sender: event.sender,
          recipient: event.recipient, taskId: event.taskId, at: event.at, wake: event.wake });
      },
    }),
    team_status: defineTool({
      description: `Read your teams or one team's roster, claims, delivery errors and durable event stream. Event reads are paginated: by default up to ${TEAM_STATUS_DEFAULT_EVENT_LIMIT} events after after_seq are returned with remainingEvents, hasMore and nextAfterSeq; pass limit (max ${TEAM_STATUS_MAX_EVENT_LIMIT}) for a larger page and nextAfterSeq as after_seq for the next page. Closed teams are hidden from the team list unless include_deleted is set; reading one by team_id always works. A single team also reports budgetExhausted when its turn budget is spent. Reading does not acknowledge or discard pending events.`,
      args: {
        team_id: teamId.optional(),
        after_seq: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(TEAM_STATUS_MAX_EVENT_LIMIT).optional()
          .describe(`Maximum events to return in this page (default ${TEAM_STATUS_DEFAULT_EVENT_LIMIT}, max ${TEAM_STATUS_MAX_EVENT_LIMIT})`),
        include_deleted: z.boolean().optional(),
      },
      async execute(args, context) {
        const runtime = resolve(context);
        if (!args.team_id) return JSON.stringify(runtime.list(context, args.include_deleted).map(s => ({ id: s.id, name: s.name, status: s.status, turns: s.turns, maxTurns: s.maxTurns })));
        const state = runtime.status(context, args.team_id);
        const afterSeq = args.after_seq ?? 0;
        const matched = state.events.filter(e => e.seq > afterSeq);
        const limit = Math.min(args.limit ?? TEAM_STATUS_DEFAULT_EVENT_LIMIT, TEAM_STATUS_MAX_EVENT_LIMIT);
        const page = matched.slice(0, limit);
        const remainingEvents = matched.length - page.length;
        return JSON.stringify({
          ...state,
          budgetExhausted: state.turns >= state.maxTurns,
          events: page,
          eventsTotal: matched.length,
          remainingEvents,
          hasMore: remainingEvents > 0,
          nextAfterSeq: page.length > 0 ? page[page.length - 1]!.seq : afterSeq,
        });
      },
    }),
    team_remove: defineTool({
      description: "Creator only: cancel and remove a team member, broadcast departure, and release unfinished claims. The remaining team stays paused until team_resume.",
      args: { team_id: teamId, member_id: z.string().min(1) },
      async execute(args, context) { const runtime = resolve(context); await runtime.remove(context, args.team_id, args.member_id); return "Member removed; team remains paused. Use team_resume to continue."; },
    }),
    team_delete: defineTool({
      description: "Creator only: cancel team work and close the team. Durable history is retained for inspection; no further work is scheduled.",
      args: { team_id: teamId },
      async execute(args, context) { const runtime = resolve(context); await runtime.delete(context, args.team_id); return "Team closed"; },
    }),
    team_resume: defineTool({
      description: "Any active team member can resume a paused team after inspecting errors and existing artifacts. Restore disconnected members in their original sessions and preserve running turns, including the caller's current turn. Unacknowledged events may be replayed; inspect prior work before repeating effects. Does not reset the completed-turn budget.",
      args: { team_id: teamId },
      async execute(args, context) {
        const runtime = resolve(context);
        const unresolved = await runtime.resume(context, args.team_id);
        return unresolved.length ? `Team resumed with unresolved members: ${unresolved.join("; ")}` : "Team resumed";
      },
    }),
  };
}
