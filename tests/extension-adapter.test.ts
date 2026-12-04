import { describe, it, expect } from 'vitest';
import { STAdapter } from '../packages/extension/src/stAdapter.js';
import { runStmpProbe } from '../packages/extension/src/probe.js';

describe('STAdapter & P0 Probe', () => {
  it('does not interfere with native ST when room is inactive', () => {
    const adapter = new STAdapter({});
    expect(adapter.shouldAllowNativeGenerate(false)).toBe(true);
    expect(adapter.shouldAllowNativeGenerate(true)).toBe(false);
  });

  it('applies committed turn idempotently with stmp marker and MVU variables', async () => {
    const pushed: any[] = [];
    let savedCount = 0;
    let replacedVars: any = null;

    const fakeRoot = {
      SillyTavern: {
        getContext: () => ({
          chat: pushed,
          addOneMessage: () => {},
          saveChat: async () => {
            savedCount += 1;
          },
        }),
      },
      Mvu: {
        replaceMvuData: async (vars: any, location: any) => {
          replacedVars = { vars, location };
        },
      },
    };

    const adapter = new STAdapter(fakeRoot);
    const turn = {
      userMessage: {
        messageId: 'msg_u1',
        roundId: 1,
        seq: 1,
        sceneId: 'scene_main',
        authorLabel: '全体玩家',
        content: '【玩家1 / Alice】你好',
        createdAt: Date.now(),
      },
      assistantMessage: {
        messageId: 'msg_a1',
        roundId: 1,
        seq: 2,
        sceneId: 'scene_main',
        authorLabel: 'AI',
        content: '欢迎来到酒馆！',
        createdAt: Date.now(),
      },
      variables: {
        data: { hp: 100 },
      },
    };

    const first = await adapter.applyCommittedTurn(turn);
    expect(first.applied).toBe(true);
    expect(pushed).toHaveLength(2);
    expect(pushed[1].extra.stmp.fromRemoteCommit).toBe(true);
    expect(replacedVars).toEqual({ vars: { hp: 100 }, location: { type: 'message', message_id: 1 } });
    expect(savedCount).toBe(1);

    // Second apply with same messageId must be ignored (idempotent)
    const second = await adapter.applyCommittedTurn(turn);
    expect(second.applied).toBe(false);
    expect(second.reason).toBe('already_applied');
    expect(pushed).toHaveLength(2);
  });

  it('runs P0 probe cleanly in mocked environment', () => {
    const probe = runStmpProbe({
      SillyTavern: {
        getContext: () => ({
          generate: () => {},
          addOneMessage: () => {},
          saveChat: () => {},
          eventSource: {},
          event_types: { MESSAGE_SENT: 'message_sent' },
        }),
      },
      TavernHelper: { version: '4.12.3', getVariables: () => {} },
    });

    expect(probe.sillyTavern.present).toBe(true);
    expect(probe.sillyTavern.hasGenerate).toBe(true);
    expect(probe.tavernHelper.present).toBe(true);
    expect(probe.tavernHelper.version).toBe('4.12.3');
  });
});
