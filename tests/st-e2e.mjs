import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const { STMP_PLAYWRIGHT_MODULE, STMP_BROWSER_EXECUTABLE } = process.env;
const moduleUrl = STMP_PLAYWRIGHT_MODULE ? pathToFileURL(STMP_PLAYWRIGHT_MODULE).href : 'playwright-core';
const { chromium } = await import(moduleUrl);
const browser = await chromium.launch({ executablePath: STMP_BROWSER_EXECUTABLE, headless: true });
const stUrls = (process.env.STMP_TEST_ST_URLS ?? 'http://127.0.0.1:18571,http://127.0.0.1:18572').split(',');
const roomUrl = process.env.STMP_TEST_ROOM_URL ?? 'ws://127.0.0.1:18573';
const testStoryBundle = process.env.STMP_TEST_STORY_BUNDLE === '1';
const alternatePreset = 'STMP Alternate Fixture';
const requireHelper = process.env.STMP_TEST_HELPER === '1';
const requireMvu = process.env.STMP_TEST_MVU === '1';
const zodScript = process.env.STMP_TEST_MVU_ZOD_SCRIPT;
const story = '火车停在海边车站。';
const nextStory = '广播室的门向里打开。';
const publicStory = '候车钟继续走动。';
const platformStory = '月台的风停了。\n\n站牌恢复亮光。';
const platformOutput = '<content>月台的风停了。</content><status>风速已更新</status><CONTENT>站牌恢复亮光。</CONTENT>';
const worldBook = JSON.parse(await readFile(new URL('../examples/coastal-station.world.json', import.meta.url), 'utf8'));
const characterCard = await readFile(new URL('../examples/coastal-station.character.json', import.meta.url), 'utf8');
const requests = [];
const pages = [];
let splitScene;
let releaseModelResponse;

const click = (page, id) => page.locator(`#stmp-${id}`).evaluate((element) => element.click());
async function openPanel(page, method = 'click') {
  await page.locator('#extensionsMenuButton')[method]();
  await page.locator('#extensionsMenu #stmp-open-panel')[method]();
  await page.getByRole('dialog', { name: '多人联机' }).waitFor();
  await page.locator('#extensionsMenu').waitFor({ state: 'hidden' });
}

const state = (page) => page.evaluate(() => globalThis.__stmpTestClient.snapshot);
const waitTurn = (page, round) => page.waitForFunction((roundId) => {
  const client = globalThis.__stmpTestClient;
  return !client.syncing && client.snapshot?.round.roundId === roundId && client.snapshot.round.state === 'COLLECTING';
}, round);

async function submit(page, text, method = 'click') {
  const input = page.locator('#send_textarea');
  await input.fill(text);
  if (method === 'enter') await input.press('Enter');
  else if (method === 'tap') await page.locator('#send_but').tap();
  else await page.locator('#send_but').click();
}

try {
  for (const [index, url] of stUrls.entries()) {
    const context = await browser.newContext(index ? { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true } : {});
    const page = await context.newPage();
    pages.push(page);
    if (requireMvu) {
      page.on('pageerror', (error) => console.log('Browser error', error.message));
      page.on('requestfailed', (request) => console.log('Browser request failed', request.url(), request.failure()?.errorText));
      page.on('console', (message) => {
        if (message.type() === 'error') console.log('Browser console error', message.text());
      });
    }
    await page.route('**/api/backends/chat-completions/generate', async (route) => {
      requests.push({ index, body: route.request().postDataJSON() });
      if ((testStoryBundle && requests.length === 1) || requests.length === 4) {
        await new Promise((resolve) => { releaseModelResponse = resolve; });
      }
      const balance = 100 - (requests.length >= 5 ? requests.length - 1 : requests.length) * 10;
      const html = requireHelper ? '\n```html\n<html><body><div id="fixture-status">状态栏夹具</div></body></html>\n```' : '';
      const update = requireMvu ? `\n<UpdateVariable>\n_.set('gold', ${balance + 10}, ${balance});\n</UpdateVariable>` : '';
      const content = splitScene
        ? `<stmp_output>${JSON.stringify({ publicContent: `<status>广播已开启</status><content>${publicStory}</content>`, sceneOutputs: { scene_main: '候车厅亮起一盏灯。', [splitScene]: platformOutput } })}</stmp_output>`
        : requests.length === 2 ? ['```json', JSON.stringify({ content: nextStory, status: '门已打开' }), '```'].join('\n') : story;
      try {
        await route.fulfill({ json: { choices: [{ message: { content: content + html + update }, finish_reason: 'stop' }] } });
      } catch (error) {
        if (requests.length !== 4) throw error;
      }
    });
    await page.goto(url);
    await page.waitForSelector('#stmp-root', { state: 'attached' });
    const welcome = page.locator('dialog[open] .popup-input').first();
    const ready = page.waitForFunction(() => {
      const ctx = globalThis.SillyTavern.getContext();
      const event = (ctx.eventTypes ?? ctx.event_types).APP_READY;
      return ctx.eventSource.autoFireLastArgs.has(event);
    });
    await Promise.race([ready, welcome.waitFor({ state: 'visible' })]);
    if (await welcome.isVisible()) {
      await welcome.fill('Test Player');
      await page.locator('dialog[open] .popup-button-ok').first().click();
    }
    await ready;
    await page.evaluate(async ({ endpoint, book, card, fixtureRole, hasModel, alternatePreset }) => {
      const core = await import('/script.js');
      const { oai_settings } = await import('/scripts/openai.js');
      const { stmpClient } = await import('/scripts/extensions/third-party/st-multiplayer/src/index.js');
      globalThis.__stmpTestClient = stmpClient;
      const ctx = globalThis.SillyTavern.getContext();
      if (!ctx.characters.length) await ctx.getCharacters();
      const fixture = JSON.parse(card);
      if (fixtureRole === 'guest') {
        fixture.data.name = '本地测试用占位卡';
        fixture.data.description = '这个角色与房主发布的剧情包不同。';
      }
      const name = fixture.data.name;
      let characterId = ctx.characters.findIndex((character) => character.name === name);
      if (characterId < 0) {
        const data = new FormData();
        data.append('avatar', new File([JSON.stringify(fixture)], 'coastal-station.json', { type: 'application/json' }));
        data.append('file_type', 'json');
        const imported = await fetch('/api/characters/import', { method: 'POST', body: data, headers: ctx.getRequestHeaders({ omitContentType: true }) });
        if (!imported.ok || !(await imported.json()).file_name) throw new Error('测试角色卡无法导入');
        await ctx.getCharacters();
        characterId = ctx.characters.findIndex((character) => character.name === name);
      }
      await ctx.selectCharacterById(characterId, { switchMenu: false });
      const selected = globalThis.SillyTavern.getContext();
      const world = 'STMP Coastal Station Fixture';
      if (fixtureRole !== 'guest') {
        await selected.saveWorldInfo(world, book, true);
        await selected.updateWorldInfoList();
        await selected.writeExtensionField(selected.characterId, 'world', world);
      }
      if (fixtureRole === 'host') {
        const regex = await import('/scripts/extensions/regex/engine.js');
        await regex.saveScriptsByType([{
          id: crypto.randomUUID(), scriptName: '剧情包正则夹具', findRegex: '/STMP_RAW/g', replaceString: 'STMP_REPLACED',
          trimStrings: [], placement: [1], runOnEdit: false, substituteRegex: 0, minDepth: null, maxDepth: null,
          promptOnly: true, disabled: false, markdownOnly: false,
        }], regex.SCRIPT_TYPES.SCOPED);
        regex.allowScopedScripts(selected.characters[selected.characterId]);
      }
      core.changeMainAPI('openai');
      if (fixtureRole === 'host') {
        const ctx = globalThis.SillyTavern.getContext();
        const manager = ctx.getPresetManager('openai');
        const selected = manager.getSelectedPresetName();
        const preset = manager.getCompletionPresetByName(selected);
        const { getPresetApplicationPromise } = await import('/scripts/openai.js');
        await stmpClient.adapter.applyStoryPreset(ctx, async () => {
          await manager.savePreset(alternatePreset, { ...structuredClone(preset), temperature: 0.41 });
          await getPresetApplicationPromise();
          await manager.selectPreset(manager.findPreset(selected));
        });
      }
      oai_settings.chat_completion_source = 'openai';
      oai_settings.stream_openai = false;
      if (fixtureRole) oai_settings.temp_openai = fixtureRole === 'host' ? 0.73 : 0.33;
      core.setOnlineStatus(hasModel ? 'valid' : 'no_connection');
      document.querySelector('#stmp-ws-url').value = endpoint;
    }, { endpoint: roomUrl, book: worldBook, card: characterCard, fixtureRole: testStoryBundle ? (index ? 'guest' : 'host') : null,
      hasModel: index === 0, alternatePreset });
    if (requireHelper) await page.waitForFunction(() => typeof globalThis.TavernHelper?.getVariables === 'function');
    if (requireMvu) {
      const scriptPath = process.env.STMP_TEST_MVU_SCRIPT;
      if (scriptPath) await page.evaluate((path) => {
        const source = new URL(path, location.origin).href;
        const helper = globalThis.TavernHelper;
        const scripts = helper.getScriptTrees({ type: 'global' });
        if (!scripts.some((script) => script.name === 'STMP MVU test fixture')) {
          helper.replaceScriptTrees([...scripts, { type: 'script', enabled: true, name: 'STMP MVU test fixture',
            id: crypto.randomUUID(), content: `import ${JSON.stringify(source)};` }], { type: 'global' });
        }
      }, scriptPath);
      await page.waitForFunction(() => typeof globalThis.Mvu?.parseMessage === 'function');
      if (zodScript) {
        await page.evaluate((path) => {
          const helper = globalThis.TavernHelper;
          const scripts = helper.getScriptTrees({ type: 'global' });
          const source = new URL(path, location.origin).href;
          if (!scripts.some((script) => script.name === 'STMP MVU-Zod test fixture')) {
            helper.replaceScriptTrees([...scripts, { type: 'script', enabled: true, name: 'STMP MVU-Zod test fixture',
              id: crypto.randomUUID(), content: `import { registerMvuSchema } from ${JSON.stringify(source)}; registerMvuSchema(z.object({ gold: z.number() })); window.parent.__stmpTestZodReady = true;` }], { type: 'global' });
          }
        }, zodScript);
        await page.waitForFunction(() => globalThis.__stmpTestZodReady === true);
      }
    }
  }

  const [host, guest] = pages;
  const original = await Promise.all(pages.map((page) => page.evaluate(() => {
    const ctx = globalThis.SillyTavern.getContext();
    return { id: ctx.chatId, count: ctx.chat.length, preset: ctx.getPresetManager('openai').getSelectedPresetName() };
  })));
  assert.equal(await host.locator('#stmp-root').isHidden(), true);
  assert.equal(await guest.locator('#stmp-root').isHidden(), true);
  await openPanel(host);
  await host.keyboard.press('Escape');
  await host.locator('#stmp-root').waitFor({ state: 'hidden' });
  await openPanel(host);
  await openPanel(guest, 'tap');
  await host.locator('#stmp-display-name').fill('测试房主');
  await guest.locator('#stmp-display-name').fill('测试队友');
  await click(host, 'create-btn');
  await host.locator('#stmp-copy-invite').waitFor();
  assert.equal(await host.locator('#stmp-start').isDisabled(), true);
  assert.match(await host.locator('#stmp-start-checks').textContent(), /至少两位在线/);
  const { inviteCode } = await state(host);
  await host.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await host.locator('#stmp-copy-invite').click();
  await host.locator('#stmp-invite-status').waitFor();
  const invitation = await host.evaluate(() => navigator.clipboard.readText());
  assert.equal(invitation, `STMP ${new URL(roomUrl).href} ${inviteCode}`);
  await guest.locator('#stmp-invite-input').fill(`STMP ${new URL(roomUrl).href} AB_C-DE1`);
  await guest.locator('#stmp-invite-input').dispatchEvent('change');
  assert.equal(await guest.locator('#stmp-invite-input').inputValue(), 'AB_C-DE1');
  await guest.locator('#stmp-ws-url').fill('ws://127.0.0.1:1');
  await guest.locator('#stmp-invite-input').fill(invitation);
  await guest.locator('#stmp-join-btn').tap();
  if (testStoryBundle) {
    await host.waitForFunction(() => !document.querySelector('#stmp-story-publish').disabled && globalThis.__stmpTestClient.snapshot?.members.length === 2);
    if (requireMvu) await host.locator('#stmp-mvu-mode').evaluate((element, mode) => { element.value = mode; }, zodScript ? 'mvu-zod' : 'mvu');
    host.once('dialog', (dialog) => dialog.accept());
    await click(host, 'story-publish');
    await guest.waitForFunction(() => globalThis.__stmpTestClient.snapshot?.config.storyBundleHash);
    assert.equal(await host.locator('#stmp-start').isDisabled(), true);
    await click(guest, 'story-check');
    await guest.waitForFunction(() => !document.querySelector('#stmp-story-import').disabled && !document.querySelector('#stmp-story-import').hidden);
    assert.ok((await guest.locator('#stmp-story-diff').textContent()).includes('本地未找到'));
    guest.once('dialog', (dialog) => dialog.accept());
    await click(guest, 'story-import');
    await guest.waitForFunction(() => {
      const client = globalThis.__stmpTestClient;
      return client.snapshot?.members.find((member) => member.memberId === client.memberId)?.storyBundleHash ||
        document.querySelector('#stmp-error').textContent.trim();
    });
    assert.equal(await guest.locator('#stmp-error').textContent(), '');
    assert.equal((await guest.locator('#stmp-story-diff').textContent()).split('一致').length - 1, 4);
    assert.equal(await guest.evaluate(() => globalThis.SillyTavern.getContext().name2), '海岸车站主持人');
    await host.waitForFunction(() => !document.querySelector('#stmp-start-checks').textContent.includes('检查本地配置'));
  }
  for (const page of pages) {
    await page.waitForFunction(() => !document.querySelector('#stmp-opt-in').disabled && globalThis.__stmpTestClient.snapshot?.members.length === 2);
    if (requireMvu) {
      await page.waitForFunction(() => globalThis.Mvu.getMvuData({ type: 'message', message_id: -1 })?.stat_data?.gold === 100);
    }
  }
  await click(host, 'opt-in');
  await host.waitForFunction(() => {
    const client = globalThis.__stmpTestClient;
    return client.snapshot.members.find((member) => member.memberId === client.memberId)?.api.contextHash;
  });
  await host.waitForFunction(() => !document.querySelector('#stmp-start').disabled);
  assert.equal(await guest.evaluate(() => globalThis.SillyTavern.getContext().onlineStatus), 'no_connection');
  await guest.locator('#stmp-close-panel').tap();
  const oocText = '场外问一句，<b>大家准备好了吗？</b>';
  await host.getByText('场外聊天', { exact: true }).click();
  await host.locator('#stmp-ooc-input').fill(oocText);
  await host.locator('#stmp-ooc-send').click();
  for (const page of pages) {
    await page.waitForFunction(() => {
      const bullet = document.querySelector('.stmp-ooc-overlay:popover-open .stmp-ooc-bullet');
      return bullet && bullet.getBoundingClientRect().right < innerWidth;
    });
    const bullet = page.locator('.stmp-ooc-bullet');
    assert.match(await bullet.locator('strong').textContent(), /^测试房主.*：$/);
    assert.equal(await bullet.locator('span').textContent(), oocText);
    assert.equal(await bullet.locator('b').count(), 0);
    assert.ok((await page.locator('#stmp-ooc-log').textContent()).includes(oocText));
  }
  await submit(guest, '开局前的草稿', 'tap');
  await guest.getByRole('status').filter({ hasText: '等待房主开始游戏' }).waitFor();
  assert.equal(await guest.locator('#send_textarea').inputValue(), '开局前的草稿');
  assert.equal(requests.length, 0);
  if (requireMvu) await host.locator('#stmp-mvu-mode').evaluate((element, mode) => { element.value = mode; }, zodScript ? 'mvu-zod' : 'mvu');
  await click(host, 'start');
  await host.locator('#stmp-close-panel').click();
  await waitTurn(guest, 1);
  await host.evaluate(() => globalThis.SillyTavern.getContext().generate('quiet', { automatic_trigger: true }));
  await guest.evaluate(() => globalThis.SillyTavern.getContext().executeSlashCommandsWithOptions('/send blocked by room lock'));
  assert.equal(requests.length, 0, 'ordinary native generation does not request a model in a room');
  assert.equal(await guest.evaluate(() => globalThis.SillyTavern.getContext().chat.some((message) => message.mes === 'blocked by room lock')), false);
  const hostInput = host.locator('#send_textarea');
  await hostInput.fill('测试换行');
  await hostInput.press('End');
  await hostInput.press('Shift+Enter');
  assert.equal(await hostInput.inputValue(), '测试换行\n');
  await hostInput.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  assert.equal((await state(host)).round.actions[(await state(host)).hostMemberId].status, 'pending');
  const guestActions = guest.locator('#stmp-round-actions');
  assert.equal(await guestActions.isHidden(), true);
  await submit(host, '我在车站拿起地图。', 'enter');
  await host.waitForFunction(() => {
    const client = globalThis.__stmpTestClient;
    return client.snapshot.round.actions[client.memberId]?.status === 'submitted';
  });
  await host.getByRole('status').filter({ hasText: '行动已提交' }).waitFor();
  const hostAction = guestActions.getByRole('listitem').filter({ hasText: '测试房主' });
  await hostAction.getByText('我在车站拿起地图。', { exact: true }).waitFor();
  const revisedAction = '我在车站拿起地图。\n我对照站台指示。';
  await submit(host, revisedAction, 'enter');
  await hostAction.getByText('我对照站台指示。').waitFor();
  assert.equal(await hostAction.locator('span').textContent(), revisedAction);
  await host.locator('#stmp-unready-btn').click();
  await host.getByRole('status').filter({ hasText: '在下方输入行动' }).waitFor();
  await guestActions.waitFor({ state: 'hidden' });
  assert.equal(await hostInput.inputValue(), revisedAction);
  await hostInput.press('Enter');
  await host.getByRole('status').filter({ hasText: '行动已提交' }).waitFor();
  assert.equal(requests.length, 0, 'the room waits for the other player');
  assert.match(await host.locator('#stmp-room-time').textContent(), /等待提交 \d+ 秒/);
  await submit(guest, '我敲三下门。', 'tap');
  if (testStoryBundle) {
    await host.waitForFunction(() => globalThis.__stmpTestClient.snapshot.round.state === 'GENERATING');
    await openPanel(host);
    await click(host, 'prepare-switch');
    await guest.waitForFunction(() => globalThis.__stmpTestClient.snapshot.round.pauseAfterGeneration);
    assert.equal(requests.length, 1);
    releaseModelResponse();
    await Promise.all(pages.map((page) => page.waitForFunction(() => {
      const { snapshot } = globalThis.__stmpTestClient;
      return snapshot.round.roundId === 2 && snapshot.round.state === 'PAUSED';
    })));
  } else {
    await Promise.all(pages.map((page) => waitTurn(page, 2)));
  }
  assert.equal(requests.length, 1);
  assert.equal(requests[0].index, 0);
  assert.ok(JSON.stringify(requests[0].body.messages).includes('我在车站拿起地图。'));
  assert.ok(JSON.stringify(requests[0].body.messages).includes('我敲三下门。'));
  assert.ok(JSON.stringify(requests[0].body.messages).includes('厚玻璃门'));
  assert.ok(JSON.stringify(requests[0].body.messages).includes('临海的旧站'));
  const firstTiming = await host.locator('#stmp-dm-timing').textContent();
  assert.match(firstTiming, /第 1 轮 · 本机生成[\s\S]*校验剧情配置[\s\S]*ST 原生生成（含 API）[\s\S]*提交生成结果/);
  if (requireMvu) assert.match(firstTiming, /解析 MVU 变量/);
  for (const page of pages) {
    assert.match(await page.locator('#stmp-dm-timing').textContent(), /第 1 轮 · 本机同步 \d+\.\d+ 秒/);
    assert.equal(await page.evaluate(() => globalThis.SillyTavern.getContext().chat.filter((message) => message.extra?.stmp).length), 2);
    const committedActions = page.locator('#chat .mes_text').filter({ hasText: '我在车站拿起地图。' });
    assert.match(await committedActions.textContent(), /测试房主[\s\S]*我对照站台指示。/);
    assert.match(await committedActions.textContent(), /测试队友[^】]*】我敲三下门。/);
    assert.equal(await page.locator('#stmp-round-actions').isHidden(), true);
    const rendered = page.locator('#chat .mes_text').filter({ hasText: story });
    assert.equal(await rendered.count(), 1);
    if (requireHelper) {
      await page.frameLocator('#chat iframe').first().locator('#fixture-status').waitFor();
    }
    if (requireMvu) assert.equal((await state(page)).latestVariables?.data.stat_data.gold, 90);
    if (zodScript) assert.equal(typeof (await state(page)).latestVariables.data.schema, 'string');
  }

  const guestId = await guest.evaluate(() => globalThis.__stmpTestClient.memberId);
  await guest.evaluate(async () => (await import('/script.js')).setOnlineStatus('valid'));
  await openPanel(guest, 'tap');
  await click(guest, 'opt-in');
  await host.waitForFunction((id) => globalThis.__stmpTestClient.snapshot.members.find((member) => member.memberId === id)?.api.optIn, guestId);
  let expectedModel;
  if (testStoryBundle) {
    const previousHash = (await state(host)).config.storyBundleHash;
    await host.locator('#stmp-generation-settings summary').click();
    await host.locator('#stmp-room-preset').selectOption(alternatePreset);
    host.once('dialog', (dialog) => dialog.accept());
    await click(host, 'switch-preset');
    await guest.waitForFunction((hash) => globalThis.__stmpTestClient.snapshot.config.storyBundleHash !== hash ||
      document.querySelector('#stmp-error').textContent, previousHash);
    assert.equal(await host.locator('#stmp-error').textContent(), '');
    await click(guest, 'story-check');
    await guest.waitForFunction(() => !document.querySelector('#stmp-story-import').disabled && !document.querySelector('#stmp-story-import').hidden);
    guest.once('dialog', (dialog) => dialog.accept());
    await click(guest, 'story-import');
    await guest.waitForFunction(() => {
      const client = globalThis.__stmpTestClient;
      return client.snapshot.members.find((member) => member.memberId === client.memberId)?.storyBundleHash === client.snapshot.config.storyBundleHash;
    });
    assert.equal(await guest.locator('#stmp-error').textContent(), '');
    const profile = await guest.evaluate(() => {
      const ctx = globalThis.SillyTavern.getContext();
      const model = Array.from(document.querySelector('#model_openai_select').options)
        .find((option) => /^gpt-4o(?:-mini)?$/.test(option.value) && option.value !== ctx.getChatCompletionModel()).value;
      const id = crypto.randomUUID();
      const profile = { id, name: `STMP connection fixture ${id.slice(0, 8)}`, mode: 'cc', model };
      ctx.extensionSettings.connectionManager.profiles.push(profile);
      document.querySelector('#connection_profiles').add(new Option(profile.name, profile.id));
      return profile;
    });
    expectedModel = profile.model;
    await guest.locator('#stmp-generation-settings summary').tap();
    await guest.locator('#stmp-connection-profile').selectOption(profile.id);
    await click(guest, 'switch-profile');
    await host.waitForFunction(({ id, model }) =>
      globalThis.__stmpTestClient.snapshot.members.find((member) => member.memberId === id)?.api.modelLabel === model,
    { id: guestId, model: expectedModel });
    await guest.waitForFunction(() => !globalThis.__stmpTestClient.adapter.changingGenerationSettings);
    assert.equal(await guest.locator('#stmp-error').textContent(), '');
  }
  await guest.locator('#stmp-close-panel').tap();
  await host.evaluate((member) => globalThis.__stmpTestClient.send('config.update', { apiMode: 'assigned', assignedExecutorId: member }), guestId);
  await guest.waitForFunction(() => globalThis.__stmpTestClient.snapshot.config.apiMode === 'assigned');
  if (testStoryBundle) {
    await click(host, 'resume');
    await host.locator('#stmp-close-panel').click();
    await waitTurn(guest, 2);
  }
  const guestAction = host.locator('#stmp-round-actions').getByRole('listitem').filter({ hasText: '测试队友' });
  await guest.locator('#stmp-pass-btn').tap();
  await guestAction.getByText('本轮跳过', { exact: true }).waitFor();
  await submit(guest, '我打开门。', 'tap');
  await guestAction.getByText('我打开门。', { exact: true }).waitFor();
  await submit(host, '我收好地图。');
  await Promise.all(pages.map((page) => waitTurn(page, 3)));
  assert.deepEqual(requests.map((request) => request.index), [0, 1]);
  if (testStoryBundle) {
    assert.equal(requests[1].body.model, expectedModel);
    assert.equal(requests[1].body.temperature, 0.41);
  }

  await guest.locator('.stmp-ooc-overlay').waitFor({ state: 'hidden', timeout: 12_000 });
  await guest.evaluate(() => globalThis.__stmpTestClient.ws.close());
  await guest.waitForFunction(() => globalThis.__stmpTestClient.syncing);
  await waitTurn(guest, 3);
  assert.equal(await guest.locator('.stmp-ooc-bullet').count(), 0);
  assert.ok((await guest.locator('#stmp-ooc-log').textContent()).includes(oocText));
  assert.equal(await guest.evaluate(() => globalThis.SillyTavern.getContext().chat.filter((message) => message.extra?.stmp).length), 4);
  if (requireMvu) assert.equal((await state(guest)).latestVariables?.data.stat_data.gold, 80);

  await openPanel(host);
  await host.locator('#stmp-park-room').click();
  await host.locator('#stmp-wake-room').waitFor();
  await openPanel(guest, 'tap');
  await guest.locator('#stmp-step-away').tap();
  await guest.locator('#stmp-return-room').waitFor();
  assert.equal(await guest.evaluate(() => sessionStorage.getItem('stmp.session')), null);
  await host.waitForFunction(() => document.querySelector('#stmp-wake-room').disabled);
  await guest.locator('#stmp-return-room').tap();
  await guest.waitForFunction((memberId) => {
    const client = globalThis.__stmpTestClient;
    return !client.syncing && client.snapshot?.parked && client.memberId === memberId;
  }, guestId);
  if (testStoryBundle) {
    // ST can discard the fixture's simulated online status while applying a preset. Restore the mocked connection before continuing.
    for (const page of pages) {
      await page.evaluate(async () => (await import('/script.js')).setOnlineStatus('valid'));
      await click(page, 'refresh-api');
    }
    await host.waitForFunction(() => {
      const { snapshot } = globalThis.__stmpTestClient;
      return snapshot.members.every((member) => member.api.contextHash === snapshot.config.storyConfig.contextHash);
    });
  }
  await host.locator('#stmp-wake-room').click();
  await Promise.all(pages.map((page) => waitTurn(page, 3)));
  await guest.locator('#stmp-close-panel').tap();
  await host.locator('#stmp-close-panel').click();

  await host.evaluate(() => globalThis.__stmpTestClient.send('scene.create', { name: '月台' }));
  await host.waitForFunction(() => globalThis.__stmpTestClient.snapshot.scenes.some((scene) => scene.name === '月台'));
  splitScene = (await state(host)).scenes.find((scene) => scene.name === '月台').sceneId;
  await guest.waitForFunction((sceneId) => globalThis.__stmpTestClient.snapshot.scenes.some((scene) => scene.sceneId === sceneId), splitScene);
  await guest.evaluate((targetSceneId) => globalThis.__stmpTestClient.send('scene.request_move', { targetSceneId }), splitScene);
  await host.waitForFunction((memberId) => Boolean(globalThis.__stmpTestClient.snapshot.sceneMoveRequests?.[memberId]), guestId);
  await host.evaluate(({ memberId, targetSceneId }) => globalThis.__stmpTestClient.send('scene.move', { memberId, targetSceneId }), { memberId: guestId, targetSceneId: splitScene });
  await host.evaluate(() => globalThis.__stmpTestClient.send('config.update', { apiMode: 'round_robin', assignedExecutorId: null }));
  await guest.waitForFunction(() => globalThis.__stmpTestClient.snapshot.config.apiMode === 'round_robin');
  await submit(host, '我检查候车厅。');
  await submit(guest, '我调查月台。');
  await Promise.all(pages.map((page) => waitTurn(page, 4)));
  assert.deepEqual(requests.map((request) => request.index), [0, 1, 0]);
  assert.ok(JSON.stringify(requests[2].body.messages).includes(splitScene));
  assert.equal((await state(guest)).messages.at(-1).extra.sceneOutputs[splitScene], platformOutput);
  const guestScene = guest.locator('#chat .stmp-scene-output').last();
  const hostScene = host.locator('#chat .stmp-scene-output').last();
  await guestScene.waitFor();
  assert.deepEqual(await guestScene.locator(':scope > p').allTextContents(), [publicStory, platformStory]);
  assert.deepEqual(await hostScene.locator(':scope > p').allTextContents(), [publicStory, '候车厅亮起一盏灯。']);
  const otherScene = guestScene.getByText('候车厅亮起一盏灯。', { exact: true });
  assert.equal(await otherScene.isHidden(), true);
  await guestScene.getByText('其他场景', { exact: true }).tap();
  await otherScene.waitFor();
  const rawScene = guest.locator('#chat .stmp-scene-output + .mes_text').last();
  assert.equal(await rawScene.isHidden(), true);
  await guestScene.getByRole('button', { name: '展开原始楼层' }).tap();
  await rawScene.waitFor();
  await openPanel(guest, 'tap');
  await guest.getByText('场景历史', { exact: true }).tap();
  const history = guest.locator('#stmp-scene-history > div');
  const publicHistory = await history.allTextContents();
  assert.equal(publicHistory.length, 3);
  assert.ok(publicHistory[0].startsWith(story));
  if (!requireHelper && !requireMvu) assert.equal(publicHistory[0], story);
  assert.deepEqual(publicHistory.slice(1), [nextStory, publicStory]);
  await guest.locator('#stmp-view-scene').selectOption(splitScene);
  assert.deepEqual(await history.allTextContents(), [platformStory]);
  await guest.locator('#stmp-view-scene').selectOption('scene_main');
  assert.deepEqual(await history.allTextContents(), ['候车厅亮起一盏灯。']);
  await guest.locator('#stmp-close-panel').tap();
  if (requireMvu) {
    assert.equal((await state(guest)).latestVariables?.data.stat_data.gold, 70);
    assert.equal(await guest.evaluate(() => globalThis.Mvu.getMvuData({ type: 'message', message_id: -1 }).stat_data.gold), 70);
  }

  const interruptedRequest = guest.waitForEvent('request', (request) => request.url().endsWith('/api/backends/chat-completions/generate'));
  await submit(host, '我停下脚步。');
  await submit(guest, '我望向出站口。');
  await interruptedRequest;
  await host.waitForFunction(() => /等待生成 [1-9]\d* 秒/.test(document.querySelector('#stmp-room-time').textContent));
  assert.match(await guest.locator('#stmp-dm-timing').textContent(), /ST 原生生成（含 API） .*（进行中）/);
  await openPanel(host);
  await click(host, 'cancel');
  await host.locator('#stmp-close-panel').click();
  await guest.waitForFunction(() => globalThis.__stmpTestClient.snapshot.round.state === 'FAILED' && !globalThis.__stmpTestClient.generation);
  await guest.waitForFunction(() => !document.querySelector('#stmp-dm-timing').textContent.includes('（进行中）'));
  releaseModelResponse?.();
  assert.equal((await state(guest)).messages.length, 6);
  assert.deepEqual(requests.map((request) => request.index), [0, 1, 0, 1]);
  await host.evaluate((member) => globalThis.__stmpTestClient.send('config.update', { apiMode: 'assigned', assignedExecutorId: member }), guestId);
  await guest.waitForFunction(() => globalThis.__stmpTestClient.snapshot.config.apiMode === 'assigned');
  await host.evaluate(() => globalThis.__stmpTestClient.send('round.retry'));
  await Promise.all(pages.map((page) => waitTurn(page, 5)));
  assert.deepEqual(requests.map((request) => request.index), [0, 1, 0, 1, 1]);
  assert.equal((await state(guest)).messages.length, 8);
  if (requireMvu) assert.equal((await state(guest)).latestVariables?.data.stat_data.gold, 60);

  await openPanel(guest, 'tap');
  await guest.locator('#stmp-leave-btn').tap();
  await guest.locator('#stmp-close-panel').tap();
  await openPanel(host);
  host.on('dialog', (dialog) => dialog.accept());
  await host.locator('#stmp-leave-btn').click();
  await host.locator('#stmp-close-panel').click();
  for (const [index, page] of pages.entries()) {
    await page.waitForFunction((expected) => {
      const ctx = globalThis.SillyTavern.getContext();
      return ctx.chatId === expected.id && ctx.chat.length === expected.count &&
        ctx.getPresetManager('openai').getSelectedPresetName() === expected.preset;
    }, original[index]);
  }
  await guest.evaluate(async () => (await import('/script.js')).setOnlineStatus('no_connection'));
  await guest.waitForFunction(() => {
    const button = document.querySelector('#send_but');
    return !button.closest('.stmp-composer-active') && getComputedStyle(button).display === 'none';
  });
  assert.equal(await guest.locator('#stmp-composer').isHidden(), true);
  console.log(`PASS two ST instances, shareable invites, lobby checks, parked-room resume, inline scene views, named OOC overlays, and four authoritative commits. Requests: ${requests.map((request) => request.index).join(', ')}. Story bundle=${testStoryBundle} Helper=${requireHelper} MVU=${requireMvu} MVU-Zod=${Boolean(zodScript)}`);
} finally {
  releaseModelResponse?.();
  for (const page of pages) {
    const error = await page.locator('#stmp-error').textContent({ timeout: 1500 }).catch(() => '');
    const roundError = await page.evaluate(() => globalThis.__stmpTestClient?.snapshot?.round?.lastError).catch(() => null);
    if (error || roundError) console.log(page.url(), error, roundError ?? '');
  }
  await browser.close();
}
