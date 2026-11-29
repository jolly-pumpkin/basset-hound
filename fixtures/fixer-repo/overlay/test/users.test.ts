import { expect, test } from 'bun:test';
import { findUser, userById } from '@/lib/users';

test('signs in with the right password only', () => {
  expect(findUser('member@sink.test', 'demo-member')?.id).toBe('u_member');
  expect(findUser('member@sink.test', 'wrong')).toBeUndefined();
});

test('finds users by id', () => {
  expect(userById('u_admin')?.role).toBe('admin');
  expect(userById(undefined)).toBeUndefined();
});
