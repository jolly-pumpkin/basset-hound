// Test accounts for the demo app. Fixture credentials only; never real.
export interface DemoUser {
  id: string; email: string; password: string; firstName: string; role: 'member' | 'admin';
  locale: 'en-US' | 'fr-FR'; phone: string | null;
}

export const USERS: DemoUser[] = [
  { id: 'u_member', email: 'member@sink.test', password: 'demo-member', firstName: 'Morgan', role: 'member',
    locale: 'en-US', phone: '+15005550006' },
  { id: 'u_admin', email: 'admin@sink.test', password: 'demo-admin', firstName: 'Alex', role: 'admin',
    locale: 'fr-FR', phone: null },
];

export function findUser(email: string, password: string): DemoUser | undefined {
  return USERS.find((u) => u.email === email && u.password === password);
}

export function userById(id: string | undefined): DemoUser | undefined {
  return USERS.find((u) => u.id === id);
}
