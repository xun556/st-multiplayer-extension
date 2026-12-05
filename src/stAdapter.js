/**
 * 原生 SillyTavern 上下文适配器与回声抑制层
 * 优先调用 SillyTavern.getContext() 公开接口，未加入房间时完全不干预 ST 原生行为。
 */
const storyParts = { card: '角色卡', lore: '世界书', regex: '生成正则', preset: '生成预设' };
const cardFields = ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example', 'system_prompt', 'post_history_instructions'];
const cardMetadata = { creator: '', creator_notes: '', character_version: '', alternate_greetings: [], tags: [] };
const regexFields = ['findRegex', 'replaceString', 'trimStrings', 'placement', 'runOnEdit', 'substituteRegex', 'minDepth', 'maxDepth', 'promptOnly'];
const presetFields = ['prompts', 'prompt_order', 'names_behavior', 'squash_system_messages', 'continue_prefill', 'send_if_empty',
  'temp_openai', 'top_p_openai', 'freq_pen_openai', 'pres_pen_openai', 'openai_max_tokens', 'openai_max_context'];
const nativePresetKeys = { temp_openai: 'temperature', top_p_openai: 'top_p',
  freq_pen_openai: 'frequency_penalty', pres_pen_openai: 'presence_penalty' };

const pickFields = (source, keys) => Object.fromEntries(keys.map((key) => [key, source?.[key]]));
const enabledRegex = (scripts) => scripts.filter((script) => !script.disabled && !script.markdownOnly);
const regexContext = (scripts) => enabledRegex(scripts).map((script) => pickFields(script, regexFields));

function readStoryCard(character) {
  const fields = character.data ?? character;
  return { fields: pickFields(fields, cardFields), depthPrompt: fields.extensions?.depth_prompt };
}

export function sceneHistoryBody(content) {
  if (typeof content !== 'string') return '';
  let body = content.trim();
  const json = body.match(/^```json\s*([\s\S]*?)\r?\n[ \t]*```(?=\s|$)/i)?.[1]?.trim() ?? body;
  if (json.startsWith('{') && json.endsWith('}')) {
    try {
      const parsed = JSON.parse(json);
      if (typeof parsed?.content === 'string') body = parsed.content.trim();
    } catch { /* Plain story text can start with a brace. */ }
  }
  const sections = [...body.matchAll(/<content(?:\s[^>]*)?>([\s\S]*?)<\/content\s*>/gi)];
  return sections.length ? sections.map(([, text]) => text.trim()).filter(Boolean).join('\n\n') : body;
}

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

  getRoomPanelMenu() {
    // ST 1.19.1 wand menu. Fall back to extension settings on builds without it.
    const doc = this.root.document;
    const menu = doc?.getElementById('extensionsMenu');
    const trigger = doc?.getElementById('extensionsMenuButton');
    return menu && trigger
      ? { parent: menu, trigger }
      : { parent: doc?.getElementById('extensions_settings2') ?? doc?.body };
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

  readGenerationChoices() {
    const ctx = this.getContext();
    const profiles = typeof ctx?.SlashCommandParser?.commands?.profile?.callback === 'function'
      ? ctx.extensionSettings?.connectionManager?.profiles ?? [] : [];
    const manager = ctx?.mainApi === 'openai' ? ctx.getPresetManager?.('openai') : undefined;
    return {
      profiles: profiles.map(({ id, name }) => [id, name]),
      presets: manager?.getAllPresets?.() ?? [],
      currentPreset: manager?.getSelectedPresetName(),
    };
  }

  async switchConnectionProfile(id, assertCurrent) {
    const ctx = this.assertChatAvailable();
    const manager = ctx.mainApi === 'openai' ? ctx.getPresetManager?.('openai') : undefined;
    const before = manager?.getSelectedPresetName();
    const connections = ctx.extensionSettings?.connectionManager;
    const profile = connections?.profiles.find((entry) => entry.id === id);
    const command = ctx.SlashCommandParser?.commands?.profile;
    if (!profile || typeof command?.callback !== 'function') throw new Error('请先在 SillyTavern 保存连接配置');
    assertCurrent();
    // Call the registered ST 1.19.1 command directly so profile names stay literal.
    await command.callback({ await: 'true', timeout: '8000' }, profile.name);
    assertCurrent();
    if (connections.selectedProfile !== id) throw new Error('SillyTavern 未选中所请求的连接配置');
    if (before && this.getContext()?.mainApi === 'openai' && manager.getSelectedPresetName() !== before) {
      const value = manager.findPreset(before);
      if (value != null) await this.applyStoryPreset(this.getContext(), () => manager.selectPreset(value));
    }
    assertCurrent();
    this.readApiCapability(true);
  }

  async hash(value) {
    const digest = await this.root.crypto?.subtle?.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
    if (!digest) throw new Error('同步配置和变量需要 HTTPS 或本机 ST 页面');
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async readStoryContext() {
    return (await this.readStoryDetails()).storyConfig;
  }

  async readStoryDetails({ allowMissingBooks = false } = {}) {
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
    const boundBook = fields.extensions?.world;
    const bookNames = new Set([boundBook, ...characterBooks, ...(worldInfo.globalSelect ?? []), ctx.chatMetadata?.world_info,
      ctx.powerUserSettings?.persona_description_lorebook].filter(Boolean));
    const books = new Map(await Promise.all([...bookNames].map(async (name) => {
      const book = await ctx.loadWorldInfo(name);
      if (!book && !allowMissingBooks) throw new Error(`叙事配置缺少世界书：${name}`);
      return [name, book];
    })));
    const regex = enabledRegex(getRegexScripts({ allowedOnly: true }));
    const card = readStoryCard(character);
    const characterName = (fields.name ?? ctx.name2).slice(0, 120);
    const preset = ctx.mainApi === 'openai' ? pickFields(ctx.chatCompletionSettings, presetFields)
      : pickFields(ctx.powerUserSettings, ['context', 'instruct', 'sysprompt']);
    const contextHashes = {
      card: await this.hash(card),
      lore: await this.hash({ settings: worldSettings, entries: await getSortedEntries() }),
      regex: await this.hash(regexContext(regex)),
      preset: await this.hash({ format: ctx.mainApi, preset }),
    };
    const storyConfig = { characterName, contextHashes, contextHash: await this.hash(contextHashes) };
    return { storyConfig, card, boundBook, books, regex, preset };
  }

  async buildStoryBundle(mvuMode) {
    if (this.assertChatAvailable().mainApi !== 'openai') throw new Error('剧情包目前支持聊天补全预设，请先在 ST 选择聊天补全');
    const { storyConfig, card, boundBook, books, regex, preset } = await this.readStoryDetails();
    if ([...books.keys()].some((name) => name !== boundBook)) {
      throw new Error('首版剧情包支持单本角色绑定世界书。请把要共享的条目整理到角色绑定世界书后再发布');
    }
    return structuredClone({
      formatVersion: 1,
      storyConfig: { ...storyConfig, mvuMode },
      card: { ...card.fields, depthPrompt: card.depthPrompt },
      book: boundBook ? { name: boundBook, entries: books.get(boundBook).entries } : null,
      regex: regex.map((script) => ({ scriptName: script.scriptName || '生成正则', ...pickFields(script, regexFields) })),
      preset,
    });
  }

  async inspectStoryBundle(bundle) {
    const ctx = this.assertChatAvailable();
    const local = await this.readStoryDetails({ allowMissingBooks: true });
    const missingBook = bundle.book && !ctx.getWorldInfoNames?.().includes(bundle.book.name);
    const missingCard = !ctx.characters.some((character) => (character.data?.name ?? character.name) === bundle.card.name);
    const descriptions = {
      card: bundle.card.name,
      lore: bundle.book ? bundle.book.name + ' · ' + Object.keys(bundle.book.entries).length + ' 条' : '无绑定世界书',
      regex: bundle.regex.length ? bundle.regex.map((script) => script.scriptName).join('、') : '无生成正则',
      preset: '聊天补全',
    };
    const mismatched = Object.keys(storyParts).filter((key) => local.storyConfig.contextHashes[key] !== bundle.storyConfig.contextHashes[key]);
    const rows = Object.entries(storyParts).map(([key, label]) => {
      const missing = key === 'card' ? missingCard : key === 'lore' && missingBook;
      const status = mismatched.includes(key) ? (missing ? '本地未找到' : '与当前配置不同') : '一致';
      return `${label} · ${descriptions[key]} ｜ ${status}`;
    });
    return { matched: mismatched.length === 0 && local.storyConfig.contextHash === bundle.storyConfig.contextHash, mismatched, rows };
  }

  async installStoryBook(ctx, book, hash) {
    if (!book) return undefined;
    const original = ctx.getWorldInfoNames().includes(book.name) && await ctx.loadWorldInfo(book.name);
    if (original && await this.hash(original.entries) === await this.hash(book.entries)) return book.name;

    const name = 'STMP ' + hash.slice(0, 20);
    // ST 1.19.1 uses the effective world name in its entry digest. Keep it when storing a local copy.
    const entries = Object.fromEntries(Object.entries(book.entries).map(([id, entry]) => [
      id, { ...entry, world: Object.hasOwn(entry, 'world') ? entry.world : book.name },
    ]));
    if (ctx.getWorldInfoNames().includes(name)) {
      const installed = await ctx.loadWorldInfo(name);
      if (installed && await this.hash(installed.entries) === await this.hash(entries)) return name;
      throw new Error('本地同名剧情包世界书已被修改，请在 ST 中为它改名后重试');
    }
    await ctx.saveWorldInfo(name, { entries }, true);
    await ctx.updateWorldInfoList();
    if (!ctx.getWorldInfoNames().includes(name)) throw new Error('SillyTavern 未能保存剧情包世界书');
    return name;
  }

  async installStoryCard(ctx, card, world, scripts, hash, metadata = {}) {
    const { depthPrompt, ...fields } = card;
    const marker = await this.hash({ hash, world, regex: regexContext(scripts) });
    for (const [index, existing] of ctx.characters.entries()) {
      const extensions = existing.data?.extensions;
      if (extensions?.stmp_story_bundle !== marker || extensions.world !== world) continue;
      if (await this.hash(readStoryCard(existing)) === await this.hash({ fields: pickFields(fields, cardFields), depthPrompt }) &&
          await this.hash(regexContext(extensions.regex_scripts ?? [])) === await this.hash(regexContext(scripts))) return index;
    }

    // Native ST 1.19.1 JSON import generates a new character file.
    const extensions = { world, depth_prompt: depthPrompt, regex_scripts: scripts, stmp_story_bundle: marker };
    const data = new FormData();
    data.append('avatar', new File([JSON.stringify({
      spec: 'chara_card_v2', spec_version: '2.0',
      data: { ...cardMetadata, ...metadata, ...fields, extensions },
    })], 'stmp-story.json', { type: 'application/json' }));
    data.append('file_type', 'json');
    const response = await this.root.fetch('/api/characters/import', {
      method: 'POST', body: data, headers: ctx.getRequestHeaders({ omitContentType: true }),
    });
    if (!response.ok) throw new Error('SillyTavern 无法导入剧情包角色卡');
    const { file_name: fileName } = await response.json();
    if (typeof fileName !== 'string' || !fileName) throw new Error('SillyTavern 拒绝了剧情包角色卡');
    const avatar = fileName.endsWith('.png') ? fileName : fileName + '.png';
    await ctx.getCharacters();
    const characterId = this.getContext().characters.findIndex((character) => character.avatar === avatar);
    if (characterId < 0) throw new Error('SillyTavern 未返回已导入的角色卡');
    return characterId;
  }

  async installBuiltInScenario({ card, book }, assertCurrent) {
    const ctx = this.getContext();
    if (typeof ctx?.selectCharacterById !== 'function' || typeof ctx.getWorldInfoNames !== 'function') {
      throw new Error('该 SillyTavern 版本暂不支持导入内置剧本');
    }
    const name = card?.data?.extensions?.world;
    if (card?.spec !== 'chara_card_v2' || !card.data.name || !name || !book?.entries || Array.isArray(book.entries)) {
      throw new Error('内置剧本资料不完整，请检查扩展文件后重试');
    }
    const hash = await this.hash({ card, book });
    assertCurrent();
    const world = await this.installStoryBook(ctx, { name, entries: book.entries }, hash);
    const { fields, depthPrompt } = readStoryCard(card);
    const metadata = pickFields(card.data, Object.keys(cardMetadata));
    const characterId = await this.installStoryCard(ctx, { ...fields, depthPrompt }, world, [], hash, metadata);
    assertCurrent();
    await ctx.selectCharacterById(characterId, { switchMenu: false });
    if (String(this.assertChatAvailable().characterId) !== String(characterId)) {
      throw new Error('SillyTavern 未能打开剧本聊天，请重试');
    }
  }

  async applyStoryPreset(ctx, apply) {
    const settings = ctx.chatCompletionSettings;
    const binding = settings.bind_preset_to_connection;
    // ST 1.19.1 can reconnect the selected provider when applying a preset, even with only prompt settings.
    settings.bind_preset_to_connection = false;
    try {
      await apply();
    } finally {
      settings.bind_preset_to_connection = binding;
      ctx.saveSettingsDebounced?.();
    }
  }

  async applyBundlePreset(ctx, manager, bundle, hash) {
    const name = 'STMP ' + hash.slice(0, 20);
    const preset = Object.fromEntries(Object.entries(pickFields(bundle.preset, presetFields))
      .filter(([, value]) => value !== undefined).map(([key, value]) => [nativePresetKeys[key] ?? key, value]));
    const stored = manager.findPreset(name);
    if (stored != null && await this.hash(manager.getCompletionPresetByName(name)) !== await this.hash(preset)) {
      throw new Error('本地同名剧情包预设已被修改，请在 ST 中为它改名后重试');
    }
    await this.applyStoryPreset(ctx, async () => {
      if (stored != null) {
        await manager.selectPreset(stored);
      } else {
        const { getPresetApplicationPromise } = await import('/scripts/openai.js');
        await manager.savePreset(name, preset);
        await getPresetApplicationPromise();
      }
    });
  }

  async changeRoomPreset(ctx, name, apply, verify) {
    const manager = ctx.mainApi === 'openai' ? ctx.getPresetManager?.('openai') : undefined;
    if (!manager) throw new Error('请在 SillyTavern 启用聊天补全');
    const original = manager.getSelectedPresetName();
    try {
      await apply(manager);
      const result = await verify();
      this.storyPreset ??= { original, active: name };
      this.storyPreset.active = name;
      return result;
    } catch (error) {
      const value = manager.findPreset(original);
      if (manager.getSelectedPresetName() === name && name !== original && value != null) {
        await this.applyStoryPreset(ctx, () => manager.selectPreset(value));
      }
      throw error;
    }
  }

  async selectRoomPreset(name, verify) {
    const ctx = this.assertChatAvailable();
    return this.changeRoomPreset(ctx, name, async (manager) => {
      const value = manager.findPreset(name);
      if (value == null) throw new Error('所选预设已不存在，请重新选择');
      await this.applyStoryPreset(ctx, () => manager.selectPreset(value));
    }, verify);
  }

  async installUpdatedRoomPreset(bundle, hash, assertCurrent) {
    const ctx = this.assertChatAvailable();
    const current = await this.inspectStoryBundle(bundle);
    if (current.mismatched.some((part) => part !== 'preset')) {
      throw new Error('局内导入预设需要先匹配房间的角色卡、世界书和生成正则');
    }
    assertCurrent();
    if (current.matched) return current;
    return this.changeRoomPreset(ctx, 'STMP ' + hash.slice(0, 20),
      (manager) => this.applyBundlePreset(ctx, manager, bundle, hash), async () => {
        const result = await this.inspectStoryBundle(bundle);
        if (!result.matched) throw new Error('应用后生成预设仍与房间配置不同');
        assertCurrent();
        return result;
      });
  }

  async installStoryBundle(bundle, hash, roomId, assertCurrent) {
    const ctx = this.assertChatAvailable();
    const manager = ctx.getPresetManager?.('openai');
    if (ctx.mainApi !== 'openai' || !manager) throw new Error('请在 ST 启用聊天补全后导入剧情包');
    const previousRoomChat = this.roomChat;
    const originalPreset = manager.getSelectedPresetName();
    const oldAvatar = ctx.characters[ctx.characterId].avatar;
    const regex = await import('/scripts/extensions/regex/engine.js');
    const globalScripts = regexContext(regex.getScriptsByType(regex.SCRIPT_TYPES.GLOBAL, { allowedOnly: true }));
    if (await this.hash(globalScripts) !== await this.hash(regexContext(bundle.regex).slice(0, globalScripts.length))) {
      throw new Error('本地启用的全局生成正则与剧情包顺序不同。请在 ST 调整全局正则后重试');
    }
    const scripts = bundle.regex.slice(globalScripts.length).map((script) => ({
      ...script, id: this.root.crypto.randomUUID(), disabled: false, markdownOnly: false,
    }));
    const presetName = 'STMP ' + hash.slice(0, 20);

    assertCurrent();
    const world = await this.installStoryBook(ctx, bundle.book, hash);
    const characterId = await this.installStoryCard(ctx, bundle.card, world, scripts, hash);
    assertCurrent();
    try {
      // The import confirmation covers this card's scoped regex. Apply the allowance before ST opens its chat.
      if (scripts.length) regex.allowScopedScripts(this.getContext().characters[characterId]);
      await ctx.selectCharacterById(characterId, { switchMenu: false });
      assertCurrent();
      const selected = this.assertChatAvailable();
      if (String(selected.characterId) !== String(characterId)) throw new Error('SillyTavern 还在保存聊天，请稍后重试');
      this.roomChat = null;
      await this.openRoomChat(roomId);
      assertCurrent();
      await this.applyBundlePreset(ctx, manager, bundle, hash);
      const result = await this.inspectStoryBundle(bundle);
      if (!result.matched) {
        throw new Error('导入后配置仍有差异：' + result.mismatched.map((key) => storyParts[key]).join('、') +
          '。请检查本地世界书设置和预设，再重新校验');
      }
      assertCurrent();
      this.storyPreset ??= { original: originalPreset, active: presetName };
      this.storyPreset.active = presetName;
      return result;
    } catch (error) {
      try {
        const originalValue = manager.findPreset(originalPreset);
        if (manager.getSelectedPresetName() === presetName && originalValue != null) {
          await this.applyStoryPreset(ctx, () => manager.selectPreset(originalValue));
        }
        if (previousRoomChat && this.roomChat?.name === previousRoomChat.name && !this.isRoomChatCurrentFor(previousRoomChat)) {
          await this.getContext().saveChat?.();
          const oldCharacterId = this.getContext().characters.findIndex((character) => character.avatar === oldAvatar);
          await ctx.selectCharacterById(oldCharacterId, { switchMenu: false });
          this.roomChat = previousRoomChat;
          await this.openRoomChat(roomId);
        }
      } catch (restoreError) {
        throw new Error(error.message + '；恢复联机聊天失败：' + restoreError.message, { cause: error });
      }
      throw error;
    }
  }

  assertChatAvailable() {
    const ctx = this.getContext();
    if (!ctx?.chatId || ctx.groupId || ctx.characterId == null || typeof ctx.openCharacterChat !== 'function') {
      throw new Error('请先打开叙事角色的普通单人聊天');
    }
    return ctx;
  }

  isRoomChatCurrent() {
    return this.isRoomChatCurrentFor(this.roomChat);
  }

  isRoomChatCurrentFor(chat) {
    const ctx = this.getContext();
    return Boolean(chat && ctx?.chatId === chat.name && !ctx.groupId && ctx.characters?.[ctx.characterId]?.avatar === chat.avatar);
  }

  async openRoomChat(roomId, preferredAvatar = this.roomChat?.avatar) {
    if (!/^room_[a-f0-9]{12}$/.test(roomId)) throw new Error('房间标识无效');
    const name = `STMP-${roomId}`;
    const previous = this.getContext();
    const previousAvatar = previous?.characters?.[previous.characterId]?.avatar;
    if (!this.roomChat && !this.previousChat && !previous?.groupId && previousAvatar && previous.chatId && previous.chatId !== name) {
      this.previousChat = { avatar: previousAvatar, name: previous.chatId };
    }
    if (preferredAvatar && (preferredAvatar !== previousAvatar || previous?.groupId)) {
      const target = previous?.characters?.findIndex((character) => character.avatar === preferredAvatar);
      if (!(target >= 0) || typeof previous.selectCharacterById !== 'function') throw new Error('找不到之前联机使用的角色卡');
      await previous.selectCharacterById(target, { switchMenu: false });
    }
    const ctx = this.assertChatAvailable();
    const character = ctx.characters?.[ctx.characterId];
    const avatar = character?.avatar;
    const initialGreeting = character?.first_mes || character?.data?.first_mes;
    if (!avatar || (preferredAvatar && preferredAvatar !== avatar)) {
      throw new Error('请切回加入房间时选择的叙事角色');
    }
    const roomChat = { avatar, name };
    this.roomChat = roomChat;
    const events = ctx.eventTypes ?? ctx.event_types;
    const { eventSource } = ctx;
    const isCurrent = () => this.roomChat === roomChat && this.isRoomChatCurrentFor(roomChat);
    const seedGreeting = () => {
      if (!isCurrent()) return false;
      const current = this.getContext();
      if (current.chat.length !== 0) return false;
      const selected = current.characters[current.characterId];
      const greeting = selected.first_mes || selected.data?.first_mes || initialGreeting;
      if (typeof greeting !== 'string' || !greeting.trim()) return false;
      const message = {
        name: current.name2 || selected.name || selected.data?.name,
        is_user: false,
        is_system: false,
        send_date: new Date().toISOString(),
        mes: greeting,
        extra: {},
      };
      current.chat.push(message);
      current.addOneMessage?.(message, { forceId: 0, showSwipes: false });
      return true;
    };
    let inserted = false;
    if (ctx.chatId !== name) {
      // MVU reads message 0 during CHAT_CHANGED, before openCharacterChat returns.
      const seedBeforeListeners = (chatId) => {
        if (chatId === name && seedGreeting()) inserted = true;
      };
      const canObserve = events?.CHAT_CHANGED && eventSource?.makeFirst && eventSource?.removeListener;
      if (canObserve) eventSource.makeFirst(events.CHAT_CHANGED, seedBeforeListeners);
      try {
        await ctx.openCharacterChat(name);
      } finally {
        if (canObserve) eventSource.removeListener(events.CHAT_CHANGED, seedBeforeListeners);
      }
    }
    if (!isCurrent()) throw new Error('无法打开联机专用聊天');
    if (seedGreeting()) {
      inserted = true;
      // Hosts without the early hook still need the native first-message notifications.
      if (events?.CHAT_CHANGED) await eventSource?.emit(events.CHAT_CHANGED, name);
      if (isCurrent() && events?.MESSAGE_RECEIVED) await eventSource?.emit(events.MESSAGE_RECEIVED, 0, 'first_message');
      if (isCurrent() && events?.CHARACTER_MESSAGE_RENDERED) await eventSource?.emit(events.CHARACTER_MESSAGE_RENDERED, 0, 'first_message');
    }
    if (!isCurrent()) throw new Error('无法打开联机专用聊天');
    if (inserted) await this.getContext().saveChat?.();
    this.guardSlashCommands();
  }

  async restoreRoomPreset() {
    if (!this.storyPreset) return;
    const ctx = this.getContext();
    const manager = ctx?.mainApi === 'openai' ? ctx.getPresetManager?.('openai') : undefined;
    const original = manager?.getSelectedPresetName();
    if (!original || original === this.storyPreset.active) return;
    const value = manager.findPreset(this.storyPreset.active);
    if (value == null) return;
    await this.applyStoryPreset(ctx, () => manager.selectPreset(value));
    this.storyPreset.original = original;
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
    const ctx = this.getContext();
    const preset = this.storyPreset;
    this.storyPreset = null;
    if (current && previous) {
      if (ctx.characters?.[ctx.characterId]?.avatar !== previous.avatar) {
        const id = ctx.characters.findIndex((character) => character.avatar === previous.avatar);
        if (id < 0) throw new Error('找不到进入房间前打开的叙事角色');
        await ctx.selectCharacterById(id, { switchMenu: false });
      }
      await this.getContext().openCharacterChat(previous.name);
    }
    const manager = ctx?.getPresetManager?.('openai');
    if (preset?.original && manager?.getSelectedPresetName() === preset.active) {
      const value = manager.findPreset(preset.original);
      if (value != null) await this.applyStoryPreset(ctx, () => manager.selectPreset(value));
    }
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
        adapter.root.toastr?.warning('联机聊天由房间维护，请用原生输入框提交行动');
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

  renderSceneMessages(snapshot, memberId) {
    const doc = this.root.document;
    if (!doc) return;
    const member = snapshot?.members.find((item) => item.memberId === memberId);
    if (!member || !this.isRoomChatCurrent()) {
      for (const element of doc.querySelectorAll('#chat .stmp-scene-output')) element.remove();
      return;
    }
    const records = snapshot.messages;
    const localChat = this.getContext().chat;
    const names = new Map([...snapshot.scenes, ...(snapshot.mergedScenes ?? [])].map((scene) => [scene.sceneId, scene.name]));
    const textElement = (tag, value) => {
      const element = doc.createElement(tag);
      element.textContent = value;
      return element;
    };
    const appendScene = (container, name, body) => {
      if (body) container.append(textElement('h4', name), textElement('p', body));
    };

    // ST 1.19.1 supplies stable message indices on its rendered chat rows. Leave the raw message available to ST and plugins.
    for (const row of doc.querySelectorAll('#chat .mes[mesid]')) {
      const local = localChat[Number(row.getAttribute('mesid'))]?.extra?.stmp;
      const recordIndex = local && records[local.seq - 1]?.messageId === local.messageId
        ? local.seq - 1 : local ? records.findIndex((record) => record.messageId === local.messageId) : -1;
      const record = records[recordIndex];
      const raw = row.querySelector('.mes_text');
      if (!raw) continue;
      const current = raw.parentElement.querySelector(':scope > .stmp-scene-output');
      const sceneOutputs = record?.extra?.sceneOutputs;
      const outputs = sceneOutputs && typeof sceneOutputs === 'object' && !Array.isArray(sceneOutputs)
        ? Object.entries(sceneOutputs).filter(([, content]) => typeof content === 'string' && content.trim()) : [];
      if (record?.role !== 'assistant' || !outputs.length) {
        current?.remove();
        continue;
      }

      const { publicContent, memberScenes, sceneNames } = record.extra;
      const actions = records[recordIndex - 1]?.extra?.actions;
      const ownScene = memberScenes ? memberScenes[memberId] :
        (Array.isArray(actions) && actions.find((action) => action?.memberId === memberId)?.sceneId) || member.sceneId;
      const nameOf = (id) => typeof sceneNames?.[id] === 'string' ? sceneNames[id] : names.get(id) ?? id;
      const key = JSON.stringify([record.messageId, ownScene, outputs.map(([id]) => nameOf(id))]);
      if (current?.dataset.key === key) {
        if (current.nextElementSibling !== raw) raw.before(current);
        continue;
      }

      const panel = doc.createElement('section');
      panel.className = 'stmp-scene-output';
      panel.dataset.key = key;
      appendScene(panel, '公共剧情', sceneHistoryBody(publicContent));
      const own = outputs.find(([id]) => id === ownScene);
      if (own) appendScene(panel, nameOf(ownScene), sceneHistoryBody(own[1]));
      const other = outputs.filter(([id]) => id !== ownScene);
      if (other.length) {
        const details = doc.createElement('details');
        details.append(textElement('summary', '其他场景'));
        for (const [id, content] of other) appendScene(details, nameOf(id), sceneHistoryBody(content));
        panel.append(details);
      }
      const original = textElement('button', '展开原始楼层');
      original.type = 'button';
      original.className = 'stmp-original-toggle';
      original.setAttribute('aria-expanded', 'false');
      original.addEventListener('click', () => {
        const expanded = panel.classList.toggle('stmp-original-open');
        original.setAttribute('aria-expanded', String(expanded));
        original.textContent = expanded ? '收起原始楼层' : '展开原始楼层';
      });
      panel.append(original);
      current?.remove();
      raw.before(panel);
    }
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
  async runAuthorizedGeneration({ generationId, roundId, revision, combinedUserPrompt, latestVariables, config, signal, onStage }) {
    signal?.throwIfAborted();
    if (this.changingGenerationSettings) throw new Error('本地正在切换 API 或预设，请切换完成后重试');
    const ctx = this.getContext();
    if (!this.isRoomChatCurrent() || typeof ctx?.generate !== 'function' || ctx.onlineStatus === 'no_connection') {
      throw new Error('请打开联机专用聊天并确认 SillyTavern 已连接本地 API');
    }
    if (this.authorizedGenerationId) throw new Error('本地已有生成任务');
    onStage?.('校验剧情配置');
    const localStory = await this.readStoryContext();
    if (!config?.storyConfig?.contextHash || localStory.contextHash !== config.storyConfig.contextHash) {
      const differing = Object.keys(storyParts).filter((key) => config?.storyConfig?.contextHashes?.[key] !== localStory.contextHashes[key]);
      throw new Error('本地剧情配置与房主公布的版本不一致' + (differing.length ? `（${differing.map((key) => storyParts[key]).join('、')}）` : ''));
    }
    const variableMode = latestVariables?.mvuMode ?? config.storyConfig.mvuMode ?? 'none';
    const mvu = variableMode === 'none' ? undefined : this.root.Mvu;
    if (mvu) onStage?.('准备 MVU 变量');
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
      onStage?.('ST 原生生成（含 API）');
      // ST 1.19.1 creates a fresh native controller when no external signal is passed.
      const result = await ctx.generate('quiet', { automatic_trigger: true });
      const rawText = typeof result === 'string' || result instanceof String ? String(result) : '';
      if (!rawText.trim() || abortController.signal.aborted || !this.isRoomChatCurrent()) {
        throw new Error('生成已取消、切换了聊天或返回空内容');
      }
      let variables;
      if (mvu?.parseMessage && mvuData) {
        onStage?.('解析 MVU 变量');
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
