import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, test, vi } from 'vitest';

import type { Project, RecentConversationListItem } from '@/shared/types';

/**
 * The Conversations list is ordered by the server when it is fetched. Live
 * `session_upserted` events only patch `projects`, so the list has to re-read
 * itself when a conversation gets new activity, or it keeps the order it had
 * when its tab opened.
 */

const recentConversationsResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    recentConversations: (options: unknown) => recentConversationsResponse(options),
    archivedProjects: () => Promise.resolve({ ok: true, json: async () => ({ data: { projects: [] } }) }),
    getArchivedSessions: () => Promise.resolve({ ok: true, json: async () => ({ data: { sessions: [] } }) }),
  },
}));

const { useSidebarController } = await import('@/modules/sidebar/hooks/useSidebarController');

const t = ((key: string) => key) as unknown as TFunction;

const conversation = (sessionId: string, lastActivity: string): RecentConversationListItem => ({
  sessionId,
  provider: 'claude',
  projectId: 'project-1',
  projectDisplayName: 'repo',
  sessionTitle: sessionId,
  lastActivity,
});

const respondWith = (conversations: RecentConversationListItem[]) => ({
  ok: true,
  json: async () => ({ data: { conversations, total: conversations.length, hasMore: false } }),
});

const buildProject = (activityBySessionId: Record<string, string>): Project => ({
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'repo',
  isStarred: false,
  sessions: Object.entries(activityBySessionId).map(([id, lastActivity]) => ({
    id,
    summary: id,
    lastActivity,
    __provider: 'claude' as const,
  })),
  sessionMeta: { hasMore: false, total: Object.keys(activityBySessionId).length },
});

const OLDER = '2026-12-02T15:00:00.000Z';
const OLD = '2026-12-02T16:00:00.000Z';

const openConversationsTab = async (initialProjects: Project[]) => {
  const rendered = renderHook(
    ({ projects }: { projects: Project[] }) => useSidebarController({
      projects,
      selectedProject: null,
      selectedSession: null,
      activeSessions: new Set<string>(),
      backgroundSessionIds: new Set<string>(),
      isLoading: false,
      isMobile: false,
      t,
      onRefresh: vi.fn(),
      onProjectSelect: vi.fn(),
      onSessionSelect: vi.fn(),
      setCurrentProject: vi.fn(),
      setSidebarVisible: vi.fn(),
      sidebarVisible: true,
    }),
    { initialProps: { projects: initialProjects } },
  );
  act(() => {
    rendered.result.current.setSearchMode('conversations');
  });
  await waitFor(() => {
    assert.equal(rendered.result.current.recentConversations.length, 2);
  });
  return rendered;
};

beforeEach(() => {
  localStorage.clear();
  recentConversationsResponse.mockReset();
  recentConversationsResponse.mockResolvedValue(
    respondWith([conversation('session-1', OLD), conversation('session-2', OLDER)]),
  );
});

test('new activity in a lower conversation re-reads the list quietly and moves it up', async () => {
  const { result, rerender } = await openConversationsTab([
    buildProject({ 'session-1': OLD, 'session-2': OLDER }),
  ]);
  assert.equal(recentConversationsResponse.mock.calls.length, 1);

  const NOW = '2026-12-02T16:52:00.000Z';
  recentConversationsResponse.mockResolvedValue(
    respondWith([conversation('session-2', NOW), conversation('session-1', OLD)]),
  );
  rerender({ projects: [buildProject({ 'session-1': OLD, 'session-2': NOW })] });
  // The rows stay on screen; no skeleton replaces them while re-reading.
  assert.equal(result.current.isRecentConversationsLoading, false);

  await waitFor(() => {
    assert.deepEqual(result.current.recentConversations.map((row) => row.sessionId), ['session-2', 'session-1']);
  }, { timeout: 3000 });
  assert.equal(recentConversationsResponse.mock.calls.length, 2);
  assert.deepEqual(recentConversationsResponse.mock.calls[1][0], { limit: 40, offset: 0 });
  assert.equal(result.current.isRecentConversationsLoading, false);
});

test('a burst of activity is re-read once, and activity after it is re-read again', async () => {
  const { rerender } = await openConversationsTab([
    buildProject({ 'session-1': OLD, 'session-2': OLDER }),
  ]);

  for (const second of ['01', '02', '03']) {
    rerender({ projects: [buildProject({ 'session-1': `2026-12-02T16:50:${second}.000Z`, 'session-2': OLDER })] });
  }
  await waitFor(() => {
    assert.equal(recentConversationsResponse.mock.calls.length, 2);
  }, { timeout: 3000 });

  rerender({ projects: [buildProject({ 'session-1': '2026-12-02T16:51:00.000Z', 'session-2': OLDER })] });
  await waitFor(() => {
    assert.equal(recentConversationsResponse.mock.calls.length, 3);
  }, { timeout: 3000 });
});

test('activity while the Projects tab is shown does not fetch the Conversations list', async () => {
  const { result, rerender } = await openConversationsTab([
    buildProject({ 'session-1': OLD, 'session-2': OLDER }),
  ]);
  act(() => {
    result.current.setSearchMode('projects');
  });

  rerender({ projects: [buildProject({ 'session-1': '2026-12-02T16:52:00.000Z', 'session-2': OLDER })] });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(recentConversationsResponse.mock.calls.length, 1);
});
