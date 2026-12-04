/**
 * 原生 SillyTavern 上下文适配器与回声抑制层
 * 优先调用 SillyTavern.getContext() 公开接口，未加入房间时完全不干预 ST 原生行为。
 */
export class STAdapter {
  constructor(root = globalThis) {
    this.root = root;
    this.isApplyingRemoteCommit = false;
    this.authorizedGenerationId = null;
    this.roomChat = null;
    this.previousChat = null;
    this.allowInterceptor = false;
    this.slashGuards = new Map();
  }

  getContext() {
    if (this.root.SillyTavern && typeof this.root.SillyTavern.getContext === 'function') {
      return this.root.SillyTavern.getContext();
    }
    return null;
  }

  detectCapabilities() {
    const ctx = this.getContext();
    const th = this.root.TavernHelper;
    const hasMvu = typeof this.root.Mvu?.parseMessage === 'function';
    const stVersion = ctx?.version ?? this.root.document?.querySelector('#version_display')?.textContent?.match(/\d+\.\d+\.\d+/)?.[0];
    return {
      stVersion,
      tavernHelperVersion: th ? String(th.getTavernHelperVersion?.() ?? th.version ?? th.VERSION ?? 'detected') : undefined,
      mvuVersion: hasMvu ? 'detected' : undefined,
      mvuMode: hasMvu ? 'mvu' : 'none',
    };
  }

  readCurrentPersona() {
    const ctx = this.getContext();
    const name = ctx?.name1 || '玩家';
    const description = ctx?.powerUserSettings?.persona_description || '';
    return { name, description };
  }

  readApiCapability(optIn) {
    const ctx = this.getContext();
    if (optIn && (!ctx || ctx.onlineStatus === 'no_connection')) throw new Error('请先连接本地模型，再授权房间生成');
    const safeLabel = (value, limit) => typeof value === 'string' && /^[\w .:/-]+$/.test(value) && !value.includes('://')
      ? value.slice(0, limit)
      : undefined;
    return {
      optIn,
      providerLabel: safeLabel(ctx?.mainApi === 'openai' ? ctx.chatCompletionSettings?.chat_completion_source : ctx?.mainApi, 80),
      modelLabel: optIn && ctx?.mainApi === 'openai' ? safeLabel(ctx.getChatCompletionModel?.(), 120) : undefined,
    };
  }

  async hash(value) {
    const digest = await this.root.crypto?.subtle?.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
    if (!digest) throw new Error('同步配置和变量需要 HTTPS 或本机 ST 页面');
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async readStoryContext() {
    const ctx = this.assertChatAvailable();
    // Internal read-only imports for ST 1.19.1. Refuse assignment when the interfaces are absent.
    const [{ getWorldInfoSettings, getSortedEntries }, { getRegexScripts }] = await Promise.all([
      import('/scripts/world-info.js'),
      import('/scripts/extensions/regex/engine.js'),
    ]);
    const character = ctx.characters[ctx.characterId];
    const fields = character.data ?? character;
    const { world_info: worldInfo, ...worldSettings } = getWorldInfoSettings();
    const characterBooks = worldInfo.charLore?.find((item) => item.name === character.avatar?.replace(/\.png$/i, ''))?.extraBooks ?? [];
    const books = new Set([fields.extensions?.world, ...characterBooks, ...(worldInfo.globalSelect ?? []), ctx.chatMetadata?.world_info,
      ctx.powerUserSettings?.persona_description_lorebook].filter(Boolean));
    for (const book of books) {
      if (!(await ctx.loadWorldInfo(book))) throw new Error(`叙事配置缺少世界书：${book}`);
    }
    const settings = ctx.chatCompletionSettings;
    const previewFields = (source, keys) => Object.fromEntries(keys.map((key) => [key, source?.[key]]));
    const relevantRegex = getRegexScripts({ allowedOnly: true }).filter((script) => !script.disabled && !script.markdownOnly)
      .map((script) => previewFields(script, ['findRegex', 'replaceString', 'trimStrings', 'placement', 'runOnEdit', 'substituteRegex', 'minDepth', 'maxDepth', 'promptOnly']));
    const characterName = (fields.name ?? ctx.name2).slice(0, 120);
    const card = {
      fields: previewFields(fields, ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example', 'system_prompt', 'post_history_instructions']),
      depthPrompt: fields.extensions?.depth_prompt,
    };
    const preset = ctx.mainApi === 'openai'
      ? previewFields(settings, ['prompts', 'prompt_order', 'names_behavior', 'squash_system_messages', 'continue_prefill', 'send_if_empty',
        'temp_openai', 'top_p_openai', 'freq_pen_openai', 'pres_pen_openai', 'openai_max_tokens', 'openai_max_context'])
      : previewFields(ctx.powerUserSettings, ['context', 'instruct', 'sysprompt']);
    const contextHashes = {
      card: await this.hash(card),
      lore: await this.hash({ settings: worldSettings, entries: await getSortedEntries() }),
      regex: await this.hash(relevantRegex),
      preset: await this.hash({ format: ctx.mainApi, preset }),
    };
    return { characterName, contextHashes, contextHash: await this.hash(contextHashes) };
  }

  assertChatAvailable() {
    const ctx = this.getContext();
    if (!ctx?.chatId || ctx.groupId || ctx.characterId == null || typeof ctx.openCharacterChat !== 'function') {
      throw new Error('请先打开叙事角色的普通单人聊天');
    }
    return ctx;
  }

  isRoomChatCurrent() {
    const ctx = this.getContext();
    return Boolean(this.roomChat && ctx?.chatId === this.roomChat.name && !ctx.groupId &&
      ctx.characters?.[ctx.characterId]?.avatar === this.roomChat.avatar);
  }

  async openRoomChat(roomId) {
    if (!/^room_[a-f0-9]{12}$/.test(roomId)) throw new Error('房间标识无效');
    const ctx = this.assertChatAvailable();
    const avatar = ctx.characters?.[ctx.characterId]?.avatar;
    const name = `STMP-${roomId}`;
    if (!avatar || (this.roomChat && this.roomChat.avatar !== avatar)) {
      throw new Error('请切回加入房间时选择的叙事角色');
    }
    if (!this.roomChat && !this.previousChat && ctx.chatId !== name) this.previousChat = { avatar, name: ctx.chatId };
    this.roomChat = { avatar, name };
    if (ctx.chatId !== name) await ctx.openCharacterChat(name);
    if (!this.isRoomChatCurrent()) throw new Error('无法打开联机专用聊天');
    this.guardSlashCommands();
  }

  async closeRoomChat() {
    const current = this.isRoomChatCurrent();
    const previous = this.previousChat;
    this.roomChat = null;
    this.previousChat = null;
    for (const [command, { original, guard }] of this.slashGuards) {
      if (command.callback === guard) command.callback = original;
    }
    this.slashGuards.clear();
    if (current && previous) await this.getContext().openCharacterChat(previous.name);
  }

  guardSlashCommands() {
    const commands = this.getContext()?.SlashCommandParser?.commands;
    const adapter = this;
    const roomCommands = ['send', 'sendas', 'sys', 'del', 'delete', 'trigger', 'ask', 'gen', 'genraw', 'continue', 'impersonate', 'regenerate', 'swipe'];
    for (const name of roomCommands) {
      const command = commands?.[name];
      if (typeof command?.callback !== 'function' || this.slashGuards.has(command)) continue;
      const original = command.callback;
      const guard = function (...args) {
        if (!adapter.isRoomChatCurrent()) return original.apply(this, args);
        adapter.root.toastr?.warning('联机聊天由房间维护，请从联机面板提交行动');
        return '';
      };
      this.slashGuards.set(command, { original, guard });
      command.callback = guard;
    }
  }

  async reconcileRoomChat(records) {
    if (!this.isRoomChatCurrent()) throw new Error('请切回联机聊天后同步历史');
    const ctx = this.getContext();
    const start = ctx.chat.length && !ctx.chat[0].extra?.stmp ? 1 : 0;
    const matches = ctx.chat.slice(start).every((message, index) => {
      const record = records[index];
      return record && record.messageId === message.extra?.stmp?.messageId && this.renderableText(record.content) === message.mes;
    });
    if (matches) return false;
    if (typeof ctx.clearChat !== 'function' || typeof ctx.printMessages !== 'function') throw new Error('当前 ST 版本无法重建联机历史');
    ctx.chat.splice(start);
    await ctx.clearChat();
    if (!this.isRoomChatCurrent()) throw new Error('已切换聊天，请重新同步');
    await ctx.printMessages();
    return true;
  }

  cancelGeneration() {
    if (!this.abortController) return;
    this.abortController.abort();
    this.getContext()?.stopGeneration?.();
  }

  renderableText(text) {
    return text.replace(/^([\x60~]{3,})[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm, (block, fence, content) => {
      if (!/<(?:!doctype\s+html|html|head|body)\b/i.test(content)) return block;
      const purifier = this.root.DOMPurify;
      if (!purifier?.sanitize) return '[此楼层的 HTML 预览需要 SillyTavern 的 DOMPurify]';
      const safe = purifier.sanitize(content, {
        USE_PROFILES: { html: true },
        FORBID_TAGS: ['iframe', 'object', 'embed', 'link', 'meta', 'base', 'form', 'style', 'template'],
        FORBID_ATTR: ['style', 'src', 'srcset', 'href', 'action', 'formaction', 'background', 'poster', 'ping', 'xlink:href'],
        ALLOW_DATA_ATTR: false,
      });
      return `${fence}html\n<html><body>${safe}</body></html>\n${fence}`;
    });
  }

  /**
   * 仅在已加入房间且非本插件授权的生成时拦截原生生成
   */
  shouldAllowNativeGenerate(isRoomActive) {
    if (!isRoomActive) return true;
    return this.allowInterceptor;
  }

  consumeGenerationPermission(type) {
    if (type !== 'quiet' || !this.allowInterceptor) return false;
    this.allowInterceptor = false;
    return true;
  }

  /**
   * 写入权威提交的聊天消息，带事务锁与 extra.stmp 标记以防止回声触发
   */
  async applyCommittedTurn({ userMessage, assistantMessage, variables }, { persist = true } = {}) {
    const ctx = this.getContext();
    if (!ctx || !Array.isArray(ctx.chat) || (this.roomChat && !this.isRoomChatCurrent())) {
      return { applied: false, reason: 'ST context unavailable' };
    }

    const alreadyApplied = [userMessage, assistantMessage].every((record) =>
      ctx.chat.some((message) => message?.extra?.stmp?.messageId === record.messageId),
    );
    if (alreadyApplied) {
      if (variables?.hash && this.root.Mvu?.getMvuData) {
        const messageId = ctx.chat.findIndex((message) => message.extra?.stmp?.messageId === assistantMessage.messageId);
        const local = this.root.Mvu.getMvuData({ type: 'message', message_id: messageId });
        const projection = Object.fromEntries(Object.keys(variables.data).map((key) => [key, local?.[key]]));
        if (await this.hash(projection) !== variables.hash) {
          await this.applyVariables(variables, messageId);
          if (persist) await ctx.saveChat?.();
          return { applied: true };
        }
      }
      return { applied: false, reason: 'already_applied' };
    }

    this.isApplyingRemoteCommit = true;
    try {
      const appendMsg = (record, isUser) => {
        if (ctx.chat.some((message) => message?.extra?.stmp?.messageId === record.messageId)) return;
        const msgObj = {
          name: record.authorLabel,
          is_user: isUser,
          is_system: false,
          send_date: new Date(record.createdAt).toLocaleString(),
          mes: this.renderableText(record.content),
          extra: {
            stmp: {
              messageId: record.messageId,
              roundId: record.roundId,
              seq: record.seq,
              sceneId: record.sceneId,
              fromRemoteCommit: true,
            },
          },
        };
        ctx.chat.push(msgObj);
        return msgObj;
      };

      const length = ctx.chat.length;
      const user = appendMsg(userMessage, true);
      const assistant = appendMsg(assistantMessage, false);
      try {
        if (variables) await this.applyVariables(variables, ctx.chat.findIndex((message) => message.extra?.stmp?.messageId === assistantMessage.messageId));
        ctx.updateChatMetadata?.({ tainted: true });
        if (persist) await ctx.saveChat?.();
      } catch (error) {
        ctx.chat.splice(length);
        throw error;
      }
      const events = ctx.eventTypes ?? ctx.event_types;
      for (const message of [user, assistant].filter(Boolean)) {
        const messageId = ctx.chat.indexOf(message);
        ctx.addOneMessage?.(message, { forceId: messageId, showSwipes: false });
        const rendered = message.is_user ? events?.USER_MESSAGE_RENDERED : events?.CHARACTER_MESSAGE_RENDERED;
        if (rendered) await ctx.eventSource?.emit(rendered, messageId, 'normal');
      }
      return { applied: true };
    } finally {
      this.isApplyingRemoteCommit = false;
    }
  }

  async applyVariables(snapshot, messageId) {
    const mvu = this.root.Mvu;
    if (!mvu?.replaceMvuData) throw new Error('本地未加载联机存档所需的 MVU 接口');
    if (snapshot.hash && snapshot.hash !== await this.hash(snapshot.data)) throw new Error('MVU 权威变量摘要校验失败');
    const location = { type: 'message', message_id: messageId };
    const local = mvu.getMvuData?.(location) ?? {};
    await mvu.replaceMvuData({ ...local, ...structuredClone(snapshot.data) }, location);
  }

  /**
   * 由被授权的执行者调用 ST 原生生成管线
   */
  async runAuthorizedGeneration({ generationId, roundId, revision, combinedUserPrompt, latestVariables, config, signal }) {
    signal?.throwIfAborted();
    const ctx = this.getContext();
    if (!this.isRoomChatCurrent() || typeof ctx?.generate !== 'function' || ctx.onlineStatus === 'no_connection') {
      throw new Error('请打开联机专用聊天并确认 SillyTavern 已连接本地 API');
    }
    if (this.authorizedGenerationId) throw new Error('本地已有生成任务');
    const localStory = await this.readStoryContext();
    if (!config?.storyConfig?.contextHash || localStory.contextHash !== config.storyConfig.contextHash) {
      const labels = { card: '角色卡', lore: '世界书', regex: '生成正则', preset: '生成预设' };
      const differing = Object.keys(labels).filter((key) => config?.storyConfig?.contextHashes?.[key] !== localStory.contextHashes[key]);
      throw new Error('本地剧情配置与房主公布的版本不一致' + (differing.length ? `（${differing.map((key) => labels[key]).join('、')}）` : ''));
    }
    const variableMode = latestVariables?.mvuMode ?? config.storyConfig.mvuMode ?? 'none';
    const mvu = variableMode === 'none' ? undefined : this.root.Mvu;
    if (variableMode !== 'none' && !mvu?.parseMessage) throw new Error('本地未加载房间所需的 MVU 解析接口');
    if (latestVariables && !mvu?.parseMessage) throw new Error('本地未加载房间所需的 MVU 解析接口');
    const pickMvuData = (data) => Object.fromEntries(['stat_data', 'initialized_lorebooks', 'display_data', 'delta_data', 'schema']
      .filter((key) => Object.hasOwn(data ?? {}, key)).map((key) => [key, data[key]]));
    let mvuData = latestVariables?.data ?? pickMvuData(mvu?.getMvuData?.({ type: 'message', message_id: -1 }));
    if (mvu && !mvuData?.stat_data) throw new Error('MVU 尚未在联机会话中完成变量初始化');
    if (latestVariables) {
      const index = ctx.chat.findLastIndex((message) => !message.is_user && message.extra?.stmp?.roundId === latestVariables.roundId);
      if (index < 0) throw new Error('本地缺少最新变量快照对应的权威楼层');
      const local = pickMvuData(mvu.getMvuData({ type: 'message', message_id: index }));
      const localProjection = Object.fromEntries(Object.keys(latestVariables.data).map((key) => [key, local[key]]));
      if (await this.hash(localProjection) !== latestVariables.hash) await this.applyVariables(latestVariables, index);
      mvuData = latestVariables.data;
    }
    signal?.throwIfAborted();
    if (!this.isRoomChatCurrent()) throw new Error('生成前已切换联机聊天');

    const staged = { name: '全体玩家', is_user: true, is_system: false, mes: combinedUserPrompt, extra: {} };
    const abortController = new AbortController();
    this.abortController = abortController;
    ctx.chat.push(staged);

    this.authorizedGenerationId = generationId;
    this.allowInterceptor = true;
    try {
      // ST 1.19.1 creates a fresh native controller when no external signal is passed.
      const result = await ctx.generate('quiet', { automatic_trigger: true });
      const rawText = typeof result === 'string' || result instanceof String ? String(result) : '';
      if (!rawText.trim() || abortController.signal.aborted || !this.isRoomChatCurrent()) {
        throw new Error('生成已取消、切换了聊天或返回空内容');
      }
      let variables;
      if (mvu?.parseMessage && mvuData) {
        const input = JSON.parse(JSON.stringify(mvuData));
        const data = pickMvuData(await mvu.parseMessage(rawText, input) ?? input);
        if (!data?.stat_data) throw new Error('MVU 解析未返回可提交的状态');
        const hash = await this.hash(data);
        variables = { data, hash, roundId, revision, initialized: true, mvuMode: variableMode };
      }
      return { rawText, variables };
    } finally {
      const index = ctx.chat.indexOf(staged);
      if (index >= 0) ctx.chat.splice(index, 1);
      this.abortController = null;
      this.authorizedGenerationId = null;
      this.allowInterceptor = false;
    }
  }
}
