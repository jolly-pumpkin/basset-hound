// @basset/review-ui: the review UI (technical design, "CLI": basset ui). Hono with server-rendered
// HTML, bound to 127.0.0.1 only, no auth in v1. It offers the same Gate 1 actions as basset triage
// (approve, won't fix, reject with a reason, duplicate of), with evidence inline: screenshots,
// video, console and network excerpts, captured messages. Every decision goes through core/board
// (source 'ui'). Forms carry a per-process token so another site cannot post decisions.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { html, raw } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { pluginsFor, type CoreContext, type EvidenceRow, type TicketRow } from '@basset/core';
import type { EvidenceStore } from '@basset/plugin-api';

export const HOST = '127.0.0.1';
const TEXT_KINDS = new Set(['console', 'network', 'dom', 'message', 'transcript']);
const EXCERPT = 4000;

export interface ReviewUiOptions { actor: string; token?: string }

type H = HtmlEscapedString | Promise<HtmlEscapedString>;

function page(title: string, body: H): H {
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Basset</title><style>
body{font:15px/1.45 system-ui,sans-serif;margin:0 auto;max-width:960px;padding:16px;color:#1b1b1b;background:#fff}
a{color:#0b5cad}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:6px;text-align:left;vertical-align:top}
pre{background:#f5f5f5;padding:8px;overflow:auto;max-height:320px;white-space:pre-wrap}img,video{max-width:100%;border:1px solid #ccc}
.ev{margin:12px 0}.meta{color:#555}form.d{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0;padding:8px;background:#f8f8f8}
input[type=text]{min-width:260px;padding:4px}button{padding:4px 10px}.err{color:#a00}
@media (prefers-color-scheme: dark){body{background:#151515;color:#e6e6e6}pre,form.d{background:#222}a{color:#7ab7ff}td,th{border-color:#333}.meta{color:#aaa}}
</style></head><body><p><a href="/">Triage</a> · <a href="/?state=needs_human">Needs a human</a></p>${body}</body></html>`;
}

export function createReviewApp(ctx: CoreContext, opts: ReviewUiOptions): Hono {
  const token = opts.token ?? randomBytes(16).toString('hex');
  const app = new Hono();
  let store: Promise<EvidenceStore> | null = null;
  const evidenceStore = () => (store ??= pluginsFor(ctx).then((p) => p.create('evidence', ctx.config.evidence.plugin, ctx.config.evidence.options)));
  const r = ctx.db.repos;

  app.get('/', (c) => {
    const state = c.req.query('state') === 'needs_human' ? 'needs_human' : 'triage';
    const rows = r.tickets.list({ state });
    const routeOf = (t: TicketRow) => (t.route_id ? r.routes.get(t.route_id)?.path_template ?? '' : '');
    return c.html(page(state === 'triage' ? 'Triage' : 'Needs a human', html`<h1>${state === 'triage' ? 'Triage' : 'Needs a human'} (${rows.length})</h1>
${rows.length ? html`<table><tr><th>Ticket</th><th>Surface</th><th>Route</th><th>Severity</th><th>Seen</th></tr>
${rows.map((t) => html`<tr><td><a href="/tickets/${t.id}">${t.title}</a><div class="meta">${t.id}</div></td><td>${t.surface}</td>
<td>${routeOf(t)}</td><td>${t.severity ?? '-'}</td><td>${r.findings.byTicket(t.id).length}</td></tr>`)}</table>` : html`<p>Nothing here.</p>`}`));
  });

  const evidenceHtml = async (e: EvidenceRow): Promise<HtmlEscapedString> => {
    const src = `/evidence/${e.id}`;
    const head = html`<div class="meta">${e.id} · ${e.kind} · ${e.caption ?? ''}</div>`;
    if (e.mime.startsWith('image/')) return html`<div class="ev">${head}<img src="${src}" alt="${e.caption ?? e.kind}"></div>` as HtmlEscapedString;
    if (e.mime.startsWith('video/')) return html`<div class="ev">${head}<video src="${src}" controls></video></div>` as HtmlEscapedString;
    if (TEXT_KINDS.has(e.kind) || e.mime.startsWith('text/') || e.mime.includes('json')) {
      let text = '';
      try { text = (await (await evidenceStore()).get(e.uri)).toString('utf8'); } catch (err) { text = `(not readable: ${(err as Error).message})`; }
      const more = text.length > EXCERPT;
      return html`<div class="ev">${head}<pre>${text.slice(0, EXCERPT)}${more ? '\n…' : ''}</pre>${more ? html`<a href="${src}">full</a>` : ''}</div>` as HtmlEscapedString;
    }
    return html`<div class="ev">${head}<a href="${src}">download</a></div>` as HtmlEscapedString;
  };

  app.get('/tickets/:id', async (c) => {
    const t = r.tickets.get(c.req.param('id'));
    if (!t) return c.html(page('Not found', html`<p>No such ticket.</p>`), 404);
    const f = r.findings.get(t.primary_finding_id);
    const ev = f ? (JSON.parse(f.evidence_ids) as string[]).map((id) => r.evidence.get(id)).filter((x): x is EvidenceRow => !!x) : [];
    const msgs = f?.surface !== 'ui' && f ? r.messages.list({ runId: f.run_id }) : [];
    const events = r.tickets.events(t.id);
    const verdicts = r.tickets.verdicts(t.id);
    const err = c.req.query('error');
    const decide = (action: string, label: string, reason: 'none' | 'optional' | 'required', extra: H = html``) =>
      html`<form class="d" method="post" action="/tickets/${t.id}/decide"><input type="hidden" name="token" value="${token}">
<input type="hidden" name="action" value="${action}">${extra}<input type="text" name="reason" placeholder="reason${reason === 'required' ? ' (required)' : ''}" ${reason === 'required' ? raw('required') : ''}>
<button type="submit">${label}</button></form>`;
    const gate = t.state === 'triage' || t.state === 'needs_human';
    return c.html(page(t.title, html`<h1>${t.title}</h1>
<p class="meta">${t.id} · ${t.state} · ${t.surface} · severity ${t.severity ?? '-'}${t.repro_script_uri ? html` · repro <code>${t.repro_script_uri}</code>` : ''}</p>
${err ? html`<p class="err">${err}</p>` : ''}
${f ? html`<h2>Finding</h2><table><tr><th>Kind</th><td>${f.source} / ${f.kind}</td></tr>
<tr><th>Label</th><td>${f.confidence_label ?? '-'} (${f.replays_present} of ${f.replays_total} replays)</td></tr>
${f.expected ? html`<tr><th>Expected</th><td>${f.expected}</td></tr>` : ''}<tr><th>Observed</th><td>${f.observed}</td></tr>
<tr><th>Steps</th><td><pre>${JSON.stringify(JSON.parse(f.repro_steps), null, 1).slice(0, EXCERPT)}</pre></td></tr></table>` : ''}
${gate ? html`<h2>Decide</h2>${decide('approve', 'Approve', 'optional')}${decide('wontfix', "Won't fix", 'optional')}
${decide('reject', 'Reject (false positive)', 'required')}
${decide('dup', 'Duplicate of', 'optional', html`<input type="text" name="duplicate_of" placeholder="ticket id" required>`)}` : ''}
<h2>Evidence</h2>${await Promise.all(ev.map(evidenceHtml))}
${msgs.length ? html`<h2>Captured messages</h2>${msgs.map((m) => html`<div class="ev"><div class="meta">${m.channel} to ${m.to_addr} · ${m.subject ?? ''} · ${m.received_at}</div></div>`)}` : ''}
<h2>History</h2><table>${events.map((e) => html`<tr><td>${e.created_at}</td><td>${e.from_state ?? '(none)'} → ${e.to_state}</td><td>${e.actor}</td><td>${e.reason ?? ''}</td></tr>`)}
${verdicts.map((v) => html`<tr><td>${v.created_at}</td><td>verdict ${v.verdict}</td><td>${v.decided_by} (${v.source})</td><td>${v.reason}</td></tr>`)}</table>`));
  });

  app.post('/tickets/:id/decide', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.parseBody();
    const origin = c.req.header('origin');
    if (body.token !== token || (origin && new URL(origin).hostname !== HOST && new URL(origin).hostname !== 'localhost')) {
      ctx.db.repos.audit.insert({ actor: opts.actor, action: 'review_ui.refused', subject: id, detail: { reason: 'bad token or origin' } });
      return c.text('forbidden', 403);
    }
    const action = String(body.action ?? '');
    const reason = String(body.reason ?? '').trim() || null;
    if (!['approve', 'reject', 'wontfix', 'dup'].includes(action)) return c.text('unknown action', 400);
    try {
      ctx.board.decide(id, action as 'approve', { actor: opts.actor, reason, duplicateOf: body.duplicate_of ? String(body.duplicate_of).trim() : undefined,
        source: 'ui' });
    } catch (e) {
      return c.redirect(`/tickets/${id}?error=${encodeURIComponent((e as Error).message)}`, 303);
    }
    const next = r.tickets.list({ state: 'triage', limit: 1 })[0];
    return c.redirect(next ? `/tickets/${next.id}` : '/', 303);
  });

  app.get('/evidence/:id', async (c) => {
    const e = r.evidence.get(c.req.param('id'));
    if (!e) return c.text('not found', 404);
    try {
      const data = await (await evidenceStore()).get(e.uri);
      return c.body(new Uint8Array(data), 200, { 'content-type': e.mime, 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'" });
    } catch { return c.text('evidence not readable', 404); }
  });

  return app;
}

export interface RunningReviewUi { url: string; port: number; close(): Promise<void> }

/** Serves the app on 127.0.0.1 (never another interface) through node:http, on Bun and Node alike. */
export async function serveReviewUi(ctx: CoreContext, opts: ReviewUiOptions & { port?: number }): Promise<RunningReviewUi> {
  const app = createReviewApp(ctx, opts);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v); else if (Array.isArray(v)) headers.set(k, v.join(', '));
      const body = chunks.length && req.method !== 'GET' && req.method !== 'HEAD' ? Buffer.concat(chunks) : undefined;
      const resp = await app.fetch(new Request(`http://${HOST}${req.url ?? '/'}`, { method: req.method, headers, body }));
      res.writeHead(resp.status, Object.fromEntries(resp.headers.entries()));
      res.end(Buffer.from(await resp.arrayBuffer()));
    })().catch((e: unknown) => { res.writeHead(500); res.end(String((e as Error).message)); });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(opts.port ?? 0, HOST, resolve); });
  const port = (server.address() as AddressInfo).port;
  return { url: `http://${HOST}:${port}`, port, close: () => new Promise((resolve) => server.close(() => resolve())) };
}
