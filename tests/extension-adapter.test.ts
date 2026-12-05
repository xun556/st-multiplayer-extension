import { describe, it, expect } from 'vitest';
import { STAdapter } from '../packages/extension/src/stAdapter.js';
import { runStmpProbe } from '../packages/extension/src/probe.js';

describe('STAdapter & P0 Probe', () => {
  it('does not interfere with native ST when room is inactive', () => {
    const adapter = new STAdapter({});
    expect(adapter.shouldAllowNativeGenerate(false)).toBe(true);
    expect(adapter.shouldAllowNativeGenerate(true)).toBe(false);
  });

  it.each(['native', 'early hook', 'after open', 'no greeting'])('opens a room with the correct message 0 via %s', async (mode) => {
    const roomId = 'room_123456789abc';
    const greeting = '欢迎，{{user}}。';
    const events = { CHAT_CHANGED: 'changed', MESSAGE_RECEIVED: 'received', CHARACTER_MESSAGE_RENDERED: 'rendered' };
    const chat: any[] = [];
    const notifications: any[] = [];
    const rendered: any[] = [];
    let saved = 0;
    let beforeChatChanged: ((id: string) => void) | undefined;
    const eventSource = {
      ...(mode !== 'after open' && {
        makeFirst: (_event: string, listener: (id: string) => void) => { beforeChatChanged = listener; },
        removeListener: () => { beforeChatChanged = undefined; },
      }),
      emit: async (event: string, id: string | number, type?: string) => {
        if (event === events.CHAT_CHANGED) beforeChatChanged?.(String(id));
        notifications.push([event, id, type, chat[0]?.mes]);
      },
    };
    const ctx = {
      chatId: 'ordinary-chat',
      characterId: 0,
      characters: [{ avatar: 'fixture.png', name: '主持人', data: { first_mes: mode === 'no greeting' ? '' : greeting } }],
      chat,
      eventTypes: events,
      eventSource,
      addOneMessage: (message: unknown, options: unknown) => rendered.push([message, options]),
      saveChat: async () => { saved++; },
      openCharacterChat: async (name: string) => {
        ctx.chatId = name;
        if (mode === 'native') chat.push({ mes: greeting, extra: {} });
        if (mode === 'early hook') ctx.characters[0].data.first_mes = '';
        await eventSource.emit(events.CHAT_CHANGED, name);
        if (chat.length === 1) {
          await eventSource.emit(events.MESSAGE_RECEIVED, 0, 'first_message');
          await eventSource.emit(events.CHARACTER_MESSAGE_RENDERED, 0, 'first_message');
        }
      },
    };
    const adapter = new STAdapter({ SillyTavern: { getContext: () => ({ ...ctx }) } });
    await adapter.openRoomChat(roomId);
    await adapter.openRoomChat(roomId);

    expect(beforeChatChanged).toBeUndefined();
    const inserted = mode === 'early hook' || mode === 'after open';
    expect(saved).toBe(inserted ? 1 : 0);
    expect(rendered).toHaveLength(inserted ? 1 : 0);
    if (mode === 'no greeting') {
      expect(chat).toEqual([]);
    } else {
      expect(chat).toHaveLength(1);
      expect(chat[0]).toMatchObject({ mes: greeting, extra: {} });
      if (inserted) {
        expect(chat[0]).toMatchObject({ name: '主持人', is_user: false, is_system: false });
        expect(rendered[0][1]).toMatchObject({ forceId: 0 });
      }
      expect(notifications.at(mode === 'after open' ? 1 : 0)).toEqual(['changed', `STMP-${roomId}`, undefined, greeting]);
      expect(notifications.filter(([event]) => event === 'received')).toEqual([['received', 0, 'first_message', greeting]]);
      expect(await adapter.reconcileRoomChat([])).toBe(false);
    }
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
