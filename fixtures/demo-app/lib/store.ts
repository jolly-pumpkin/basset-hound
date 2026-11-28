// In-memory state shared across route handlers (kept on globalThis so dev reloads keep it).
export interface Invite { id: string; email: string; invitedBy: string; at: string }
export interface Outbound {
  id: string; channel: 'email' | 'sms'; to: string; from: string; subject: string | null;
  template: string; text: string; html: string | null; headers: Record<string, string>; at: string;
}

export interface Address { street: string; city: string }

interface Store {
  displayName: Map<string, string>;
  address: Map<string, Address>;
  supportRequests: { id: string; userId: string; subject: string; at: string }[];
  bio: Map<string, string>;
  timezone: Map<string, string>;
  invites: Invite[];
  unsubscribed: Set<string>;
  resetTokens: Map<string, string>;
  outbox: Outbound[];
  seq: number;
}

const g = globalThis as unknown as { __demoStore?: Store };

export function store(): Store {
  g.__demoStore ??= {
    displayName: new Map(), address: new Map(), supportRequests: [], bio: new Map(), timezone: new Map(), invites: [], unsubscribed: new Set(),
    resetTokens: new Map(), outbox: [], seq: 0,
  };
  return g.__demoStore;
}

export function nextId(prefix: string): string {
  const s = store();
  s.seq += 1;
  return `${prefix}_${s.seq.toString().padStart(5, '0')}`;
}

export function resetStore(): void {
  delete g.__demoStore;
}
