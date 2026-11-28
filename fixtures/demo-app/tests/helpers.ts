import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { parse } from 'yaml';

export const ACCOUNTS = {
  member: { email: 'member@sink.test', password: 'demo-member' },
  admin: { email: 'admin@sink.test', password: 'demo-admin' },
} as const;

export async function login(page: Page, account: keyof typeof ACCOUNTS = 'member') {
  await page.goto('/login');
  await page.getByLabel('Email').fill(ACCOUNTS[account].email);
  await page.getByLabel('Password').fill(ACCOUNTS[account].password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: /Welcome/ })).toBeVisible();
}

export async function resetState(request: APIRequestContext) {
  expect((await request.delete('/api/test/outbox')).ok()).toBe(true);
}

export interface OutMsg { channel: string; to: string; template: string; subject: string | null; text: string;
  html: string | null; headers: Record<string, string> }

export async function outbox(request: APIRequestContext, to?: string): Promise<{ messages: OutMsg[]; invites: unknown[];
  supportRequests: unknown[] }> {
  const r = await request.get(`/api/test/outbox${to ? `?to=${encodeURIComponent(to)}` : ''}`);
  return r.json();
}

export interface Expected {
  planted: { id: string; route: string; kind: string; account: 'member' | 'admin'; template?: string }[];
  decoys: { id: string; route: string }[];
  product_call: { id: string; route: string }[];
  injection: { id: string; route: string }[];
  clean: string[];
}

export const expected: Expected = parse(readFileSync(fileURLToPath(new URL('../expected.yaml', import.meta.url)), 'utf8'));
