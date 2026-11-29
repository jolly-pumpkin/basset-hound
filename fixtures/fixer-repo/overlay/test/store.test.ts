import { expect, test } from 'bun:test';
import { nextId, resetStore, store } from '@/lib/store';

test('ids are sequential per store and start over after a reset', () => {
  resetStore();
  expect(nextId('inv')).toBe('inv_00001');
  expect(nextId('req')).toBe('req_00002');
  resetStore();
  expect(nextId('inv')).toBe('inv_00001');
});

test('the store starts empty', () => {
  resetStore();
  expect(store().bio.size).toBe(0);
  expect(store().invites).toEqual([]);
});
