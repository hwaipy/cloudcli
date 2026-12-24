import { afterEach, expect, test, vi } from 'vitest';

import { executeCodexGoalCommand } from '@/modules/chat/utils/codexGoalCommand';
import { api } from '@/shared/api';

vi.mock('@/shared/api', () => ({ api: { continuousTask: { get: vi.fn(), start: vi.fn(), action: vi.fn() } } }));
afterEach(() => vi.clearAllMocks());
const response = (data: unknown) => Promise.resolve({ ok: true, json: async () => ({ data }) } as Response);

test('goal objective preserves multiline criteria and does not invent a token budget', async () => {
  vi.mocked(api.continuousTask.start).mockImplementation(() => response({ accepted: true }));
  await executeCodexGoalCommand('/goal Improve parsing\nAll baselines must pass', 'session');
  expect(api.continuousTask.start).toHaveBeenCalledWith('session', { objective: 'Improve parsing\nAll baselines must pass' });
});
for (const action of ['pause', 'resume', 'clear'] as const) {
  test(`/goal ${action} calls the native control endpoint`, async () => {
    vi.mocked(api.continuousTask.action).mockImplementation(() => response({ accepted: true }));
    await executeCodexGoalCommand(`/goal ${action}`, 'session');
    expect(api.continuousTask.action).toHaveBeenCalledWith('session', action);
    expect(api.continuousTask.start).not.toHaveBeenCalled();
  });
}
test('bare goal reports native state and usage', async () => {
  vi.mocked(api.continuousTask.get).mockImplementation(() => response({ supported: true, busy: false, goal: { objective: 'Fixture', status: 'paused', tokensUsed: 20, tokenBudget: 100, timeUsedSeconds: 3 } }));
  const result = await executeCodexGoalCommand('/goal', 'session');
  expect(result).toContain('已暂停'); expect(result).toContain('20 / 100');
});
test('failed controls surface errors and missing sessions never call an API', async () => {
  await expect(executeCodexGoalCommand('/goal pause', null)).rejects.toThrow('会话');
  expect(api.continuousTask.action).not.toHaveBeenCalled();
  vi.mocked(api.continuousTask.action).mockResolvedValue({ ok: false, json: async () => ({ message: 'native error' }) } as Response);
  await expect(executeCodexGoalCommand('/goal pause', 'session')).rejects.toThrow('native error');
});

test('goal elapsed time uses the same compact duration as the live timer', async () => {
  vi.mocked(api.continuousTask.get).mockImplementation(() => response({ supported: true, busy: false, goal: { objective: 'Fixture', status: 'paused', tokensUsed: 20, tokenBudget: 100, timeUsedSeconds: 3661 } }));
  const result = await executeCodexGoalCommand('/goal', 'session');
  expect(result).toContain('1h 01min 01s');
  expect(result).not.toContain('3661 秒');
});
