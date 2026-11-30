// accounts.create and accounts.maintain (design addendum 49), only with target.account_creation on.
//   accounts.create    (subject: role) replays the active creation recipe once, no model. Creation
//                      can take minutes (an asynchronous generator), so it runs as its own job, with
//                      an overall cap of populate_timeout_s + 5 minutes.
//   accounts.maintain  (clock or queue) retires queued, exposed and expired accounts, retries a
//                      failed retire once, and tops each role's pool up to target.account_creation.pool.
import { createAccount, maintainAccounts } from '../accounts/provision.ts';
import { JobFailure, type JobHandler } from './types.ts';

export const accountsCreateHandler: JobHandler = {
  kind: 'accounts.create',
  implemented: true,
  timeoutMs: (ctx) => (ctx.config.target.account_creation.populate_timeout_s + 300) * 1000 + 60_000,
  async handle(job, ctx) {
    if (!ctx.config.target.account_creation.enabled) return { outcome: 'nothing_found', summary: 'account creation is off (target.account_creation.enabled: false)' };
    const role = job.subject ?? (ctx.params.role as string | undefined);
    if (!role) throw new JobFailure('accounts.create needs a role (subject)');
    try {
      const c = await createAccount(ctx, role, { handOut: ctx.params.hand_out === true });
      return { outcome: 'done', summary: `created ${role} account ${c.row.id}` };
    } catch (e) {
      throw new JobFailure((e as Error).message.split('\n')[0]!);
    }
  },
};

export const accountsMaintainHandler: JobHandler = {
  kind: 'accounts.maintain',
  implemented: true,
  timeoutMs: (ctx) => 4 * (ctx.config.target.account_creation.populate_timeout_s + 300) * 1000,
  async handle(_job, ctx) {
    if (!ctx.config.target.account_creation.enabled) return { outcome: 'nothing_found', summary: 'account creation is off (target.account_creation.enabled: false)' };
    const s = await maintainAccounts(ctx);
    const any = s.retired.length + s.failed.length + s.orphaned.length + s.created.length;
    return { outcome: any ? 'done' : 'nothing_found',
      summary: `retired ${s.retired.length}, retire failed ${s.failed.length}, orphaned ${s.orphaned.length}, created ${s.created.length}${s.errors.length ? `; ${s.errors.join('; ')}` : ''}` };
  },
};
