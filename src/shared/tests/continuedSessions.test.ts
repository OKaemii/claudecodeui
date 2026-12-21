import { expect, test } from 'vitest';

import { followsOnce } from '@/shared/continuedSessions';

test('a device moves on from a chat once, so the old chat can still be opened', () => {
  localStorage.clear();
  expect([followsOnce('a'), followsOnce('a'), followsOnce('b')]).toEqual([true, false, true]);
});
