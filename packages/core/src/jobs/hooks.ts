import { findRule } from '../board.ts';
import type { JobRow } from '../db/index.ts';
import type { CoreContext } from './types.ts';

/**
 * When a job goes dead, its subject ticket moves to needs_human with the error, where the
 * state machine allows that edge. Otherwise the failure is recorded in audit_log only.
 */
export function deadJobHook(ctx: CoreContext) {
  return (job: JobRow, error: string) => {
    if (!job.subject) return;
    const ticket = ctx.db.repos.tickets.get(job.subject);
    if (!ticket) return;
    if (findRule(ticket.state, 'needs_human')?.actor === 'job') {
      ctx.board.transition(ticket.id, 'needs_human', `job:${job.id}`, `job ${job.kind} dead: ${error}`);
    } else {
      ctx.db.repos.audit.insert({ actor: `job:${job.id}`, action: 'job.dead', subject: ticket.id,
        detail: { error, ticket_state: ticket.state, note: 'no needs_human edge from this state' } });
    }
  };
}
