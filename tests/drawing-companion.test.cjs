const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { performance } = require('node:perf_hooks');

const script = fs.readFileSync(path.join(__dirname, '..', 'drawing-companion.js'), 'utf8');
const coreScope = { __BBI_COMPANION_TEST__: true };
vm.runInNewContext(script, coreScope);
const core = coreScope.BbiCompanionCore;
const plain = value => JSON.parse(JSON.stringify(value));
const header = '[CHAPTER_HEADER] 夜雨归来';
const first = '林星站在安静的书房窗前，望着院子里缓缓落下的细雨，手中捧着一本尚未读完的旧书。';
const second = '她将书放回桌面，认真整理自己的银色长发，随后穿上蓝色外套，准备和朋友一起前往楼下的大厅。';
const editedFirst = first.replace('安静的', '').replace('旧书。', '旧书！');
const editedSecond = second.replace('认真', '').replace('大厅。', '大厅！');
const image = '<bbi_image>no humans, study, medium shot<nl>A quiet study.</nl><characters>[]</characters><size>landscape</size></bbi_image>';
const raw = `${header}\n\n${first}\n${image}\n${second}${image}\n<bbi_changes>${JSON.stringify({ changes: [
  { name: '林星', field: 'hair', value: 'silver hair', after: second },
] })}</bbi_changes>`;
const receipt = core.extract(raw);
const latest = `${header}\n\n${editedFirst}\n\n${editedSecond}\n\n[小剧场]\n朋友在楼下喝茶，等待她整理完毕。`;
const segmentsFor = lines => lines.map((text, index) => ({ text, position: `P${index + 1}` }));
const currentSegments = segmentsFor([header, editedFirst, editedSecond, '[小剧场]', '朋友在楼下喝茶，等待她整理完毕。']);
const bodyFor = segments => ({ model: core.MODEL, messages: [{ role: 'user', content:
  `--- 目标正文｜assistant（林星） ---\n${segments.map(item => `${item.text} ⟦${item.position}⟧`).join('\n\n')}`,
}] });

function runtimeFor(source = script, saveChat = async () => {}, nativeApi = {}, setup = () => {}) {
  let id = 'chat-a';
  const listeners = new Map();
  const forwarded = [];
  const warnings = [];
  const context = {
    chat: [], getCurrentChatId: () => id,
    extensionSettings: { baibai_image: { enabled: true, autoTag: { enabled: true },
      assignments: { tagGen: core.CHANNEL_ID }, channels: [] } },
    eventTypes: Object.fromEntries(['GENERATION_STARTED', 'CHARACTER_MESSAGE_RENDERED', 'GENERATION_STOPPED',
      'GENERATION_ENDED', 'CHAT_CHANGED', 'MESSAGE_DELETED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED',
      'MESSAGE_SWIPED', 'CHAT_COMPLETION_PROMPT_READY'].map(name => [name, name])),
    eventSource: {
      on: (event, callback) => listeners.set(event, callback),
      makeFirst: (event, callback) => listeners.set(event, callback),
      removeListener: event => listeners.delete(event),
    },
    saveChat, saveSettingsDebounced() {}, setExtensionPrompt() {},
  };
  const win = {
    document: { body: null, querySelector: () => null },
    SillyTavern: { getContext: () => context },
    STBaiBaiImage: { apiVersion: 1, pluginVersion: '0.3.9', getCharacters: () => ({ characters: [] }), ...nativeApi },
    localStorage: { getItem: () => null, setItem() {} },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    DOMException, URL, Request, Response, performance,
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    fetch: async (...args) => { forwarded.push(args); return new Response('original'); },
  };
  win.parent = win;
  setup(win);
  vm.runInNewContext(source, { window: win, __BBI_COMPANION_TEST__: 'runtime',
    console: { info() {}, warn: (...args) => warnings.push(args) } });
  const owner = win.__bbiDrawingCompanion;
  assert.ok(owner && !owner._test.runtime.stopped, 'runtime initializes');
  return { win, context, owner, runtime: owner._test.runtime, forwarded, warnings,
    setChatId: value => { id = value; },
    emit: (event, ...args) => listeners.get(event)?.(...args),
    stage(text = raw) {
      const message = { mes: text, is_user: false, swipe_id: 0, extra: {}, swipes: [text], swipe_info: [{}] };
      context.chat.push(message);
      owner._test.runtime.generationSeq++;
      owner._test.runtime.pending = { chatId: id, type: 'normal' };
      owner._test.stageFloor(context.chat.length - 1, 'normal');
      return message;
    },
    request: body => win.fetch('/api/backends/chat-completions/generate', { body: JSON.stringify(body) }),
  };
}

test('version is consistent in header, runtime and panel title', () => {
  assert.equal(core.VERSION, '2.1.10');
  assert.match(script, /^\/\* 绘伴 2\.1\.10/);
  assert.ok(script.includes('id="companion-title">绘伴 ${VERSION} · 提示词'));
  assert.doesNotMatch(script, /RECENT_FLOORS|最近 16 楼|function sameFloor/);
});

test('custom prompt text is preserved and preset position updates do not mutate unrelated entries', () => {
  const config = core.normalize({ picturePrompt: '用户配图提示词', changesPrompt: '', afterEntry: 'chatHistory' });
  assert.equal(config.picturePrompt, '用户配图提示词');
  assert.equal(config.changesPrompt, '');
  const preset = {
    prompts: [{ identifier: 'main', content: '保留内容', injection_position: 0 },
      { identifier: 'chatHistory', content: '聊天历史', injection_position: 0 }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'chatHistory', enabled: true }] }],
    extensions: { unrelated: { keep: true } },
  };
  const before = plain(preset);
  const next = plain(core.patchedPreset(preset, config));
  assert.deepEqual(preset, before);
  assert.equal(next.prompts[0].content, '保留内容');
  assert.deepEqual(next.extensions.unrelated, { keep: true });
  assert.equal(next.prompts.find(item => item.identifier === core.PRESET_SLOT).content, '');
  assert.equal(next.prompts.find(item => item.identifier === core.PRESET_SLOT).enabled, false);
  assert.equal(next.prompt_order[0].order.at(-1).identifier, core.PRESET_SLOT);
  assert.equal(next.prompt_order[0].order.at(-1).enabled, false);
  assert.deepEqual(plain(core.patchedPreset(next, config)), next, 'repeated position updates keep one slot');
});

test('similarity tolerates small edits and rejects short or unrelated replacements', () => {
  assert.ok(core.similar(first, editedFirst) >= 0.8);
  assert.equal(core.similar('a', 'b'), 0);
  assert.equal(core.similar('同一行', ' 同 一 行 '), 1);
  assert.ok(core.similar(first, '列车穿过荒漠，乘客们在车厢里谈论旅行计划。') < 0.8);
});

test('short anchor lines tolerate punctuation changes without losing word distinctions', () => {
  const saved = core.extract(`她点头。\n${image}`);
  const plan = core.planFor(saved, segmentsFor(['她点头！']), '她点头！');
  assert.equal(plan.images[0].position, 'P1');
  assert.equal(core.similar('他说：“好。”', '他说「好」'), 1);
  assert.ok(core.similar('她点头。', '她摇头。') < 0.8);
  assert.ok(core.similar('-5', '5') < 0.8);
});

test('anchor safety accepts edited prefix plus appended scenes and normalizes whitespace/image tags', () => {
  assert.equal(core.planFor(receipt, currentSegments, latest).images.length, 2);
  const current = `${header}\r\n ${first} \r\n${image}\r\n${second}`;
  assert.equal(core.planFor(receipt, segmentsFor([header, first, second]), current).images.length, 2);
});

test('anchor safety rejects deletion, insertion, reordering and substantial rewrites', () => {
  for (const text of [
    `${header}\n${first}`,
    `${header}\n新插入的一整行正文。\n${first}\n${second}`,
    `${header}\n${second}\n${first}`,
    `${header}\n整个故事被替换成完全不同的内容。\n${second}`,
  ]) assert.throws(() => core.planFor(receipt, segmentsFor(text.split('\n')), text), /锚点/);
});

test('rewriting a non-anchor header does not invalidate the image plan', () => {
  const text = latest.replace(header, '本章标题被完全换成另一种格式');
  const segments = segmentsFor(text.split(/\n/).filter(Boolean));
  assert.deepEqual(plain(core.planFor(receipt, segments, text)).images.map(item => item.position), ['P2', 'P3']);
});

test('an excluded anchor line cannot move its image to an earlier paragraph', () => {
  assert.throws(() => core.planFor(receipt, segmentsFor([header, second])), /原文锚点行无法定位/);
});

test('mapping preserves original physical lines despite blank-line changes and appended scenes', () => {
  const mapped = plain(core.mapSegments(receipt.source, currentSegments, latest));
  assert.deepEqual(mapped.map(item => item.position), ['P1', 'P2', 'P3']);
  assert.deepEqual(mapped.map(item => item.line), [0, 2, 4]);
  assert.equal(mapped[1].src, first);
  assert.equal(mapped[2].src, second);
});

test('fuzzy matching stays on one physical line and keeps increasing order', () => {
  assert.equal(core.mapSegments(first, [{ text: editedFirst, position: 'P1' }])[0].src, first);
  assert.equal(core.mapSegments('alpha sentence\nbeta sentence', [{ text: 'alpha sentence beta sentence', position: 'P1' }]), null);
  assert.equal(core.mapSegments(`${first}\n${second}`, segmentsFor([second, first])), null);
});

test('image and after anchors use original lines, including an inline image tag', () => {
  const plan = plain(core.planFor(receipt, currentSegments, latest));
  assert.deepEqual(plan.images.map(item => item.position), ['P2', 'P3']);
  assert.equal(plan.changes[0].position, 'P3');
  assert.ok(plan.images.every(item => !('anchorOffset' in item)));
  assert.ok(plan.changes.every(item => !('after' in item)));
});

test('CRLF and whitespace before a tag preserve the preceding narrative anchor', () => {
  const saved = core.extract(`${first}\r\n \t${image}\r\n${second}\r\n${image}\r\n`);
  const plan = core.planFor(saved, segmentsFor([first, second]));
  assert.deepEqual(plain(plan).images.map(item => item.position), ['P1', 'P2']);
});

test('new-character snapshots without after use the first appearance before later changes', () => {
  const saved = core.extract(`${header}\n${first}\n${second}\n<bbi_changes>${JSON.stringify({ changes: [
    { name: '林星', field: 'new', fields: { hair: 'black hair', eyes: 'brown eyes' } },
    { name: '林星', field: 'hair', value: 'silver hair', after: second },
  ] })}</bbi_changes>`);
  assert.deepEqual(plain(core.planFor(saved, segmentsFor([header, first, second]))).changes.map(item => item.position), ['P2', 'P3']);
});

test('cleaned non-story lines may be skipped without losing original anchor positions', () => {
  const saved = core.extract(`${header}\n<think>备注</think>\n${first}\n${image}\n${second}`);
  const plan = core.planFor(saved, segmentsFor([header, first, second]));
  assert.equal(plan.images[0].position, 'P2');
});

test('duplicate after lines remain an error instead of choosing a position', () => {
  const saved = core.extract(`${first}\n${first}\n<bbi_changes>${JSON.stringify({ changes: [
    { name: '林星', field: 'hair', value: 'silver hair', after: first },
  ] })}</bbi_changes>`);
  assert.throws(() => core.planFor(saved, segmentsFor([first, first])), /无法唯一对应/);
});

test('malformed tags retain the existing extraction guard', () => {
  assert.throws(() => core.extract(`${first}\n<bbi_image>no humans`), /未闭合/);
  assert.throws(() => core.extract('x'.repeat(1024 * 1024 + 1)), /超过/);
  assert.throws(() => core.extract(`${first}\n<bbi_changes>{"changes":"wrong"}</bbi_changes>`), /changes 数组/);
});

test('real local fetch path returns 200 after regex edits, event invalidation and appended scenes', async () => {
  const app = runtimeFor();
  const message = app.stage();
  message.mes = latest;
  app.emit('MESSAGE_EDITED', 0);
  const response = await app.request(bodyFor(currentSegments));
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  const plan = JSON.parse(payload.choices[0].message.content);
  assert.deepEqual(plan.images.map(item => item.position), ['P2', 'P3']);
  assert.equal(plan.changes[0].position, 'P3');
  assert.equal(app.forwarded.length, 0);
  assert.equal(message.mes, latest, 'the adapter preserves the latest prose');
  assert.equal(message.extra[core.META].swipes['0'].source, receipt.source);
});

test('compatible capabilities work independently of release and API version numbers', async () => {
  for (const nativeApi of [
    { pluginVersion: '0.3.10' }, { pluginVersion: '0.4.0' }, { pluginVersion: '1.0.0', apiVersion: 2 },
    { pluginVersion: 'community-fork', apiVersion: 99 }, { pluginVersion: undefined, apiVersion: undefined },
  ]) {
    const app = runtimeFor(script, async () => {}, nativeApi);
    assert.equal(app.win.__bbiDrawingCompanion.version, '2.1.10');
    const message = app.stage(); message.mes = latest;
    const response = await app.request(bodyFor(currentSegments));
    assert.equal(response.status, 200, JSON.stringify(nativeApi));
    const plan = JSON.parse((await response.json()).choices[0].message.content);
    assert.deepEqual(plan.images.map(item => item.position), ['P2', 'P3']);
    assert.equal(app.forwarded.length, 0);
  }
});

test('missing character API and invalid returned structures have explicit errors', async () => {
  const missing = runtimeFor(script, async () => {}, { getCharacters: undefined });
  assert.match(JSON.stringify(missing.warnings), /未提供 getCharacters 接口/);
  await assert.rejects(() => missing.owner._test.localContent(bodyFor(currentSegments)), /未提供 getCharacters 接口/);
  const blocked = await missing.request(bodyFor(currentSegments));
  assert.equal(blocked.status, 422);
  assert.equal(missing.forwarded.length, 0);
  for (const library of [null, {}, { characters: 'changed-protocol' }, { characters: [null] }, { characters: [{}] }]) {
    const app = runtimeFor(script, async () => {}, { getCharacters: () => library });
    assert.throws(() => app.owner._test.buildPrompt('normal'), /getCharacters 返回结构无法识别/);
  }
});

test('malformed latest P identifiers never fall back to an earlier target', () => {
  const valid = bodyFor(segmentsFor([header, first, second])).messages[0];
  for (const ids of [['P0'], ['P2'], ['P1', 'P1'], ['P2', 'P1'], ['P1', 'P3']]) {
    const content = `--- 目标正文｜assistant ---\n${ids.map(id => `${first} ⟦${id}⟧`).join('\n')}`;
    assert.throws(() => core.targetSegments([valid, { role: 'user', content }]), /段落标记协议/);
  }
});

test('unrecognized target protocol remains a local error even with a newer release', async () => {
  const app = runtimeFor(script, async () => {}, { pluginVersion: '1.0.0', apiVersion: 2 });
  app.stage();
  const response = await app.request({ model: core.MODEL, messages: [{ role: 'user', content: 'a different request protocol' }] });
  assert.equal(response.status, 422);
  assert.match((await response.json()).error.message, /目标正文\/P 段落标记协议/);
  assert.equal(app.forwarded.length, 0);
});

test('receipt channel reads current source even when request messages are replaced', async () => {
  const app = runtimeFor();
  app.stage();
  const route = { url: `${core.BASE}/receipt/current`, chatId: 'chat-a', generationSeq: app.runtime.generationSeq };
  app.runtime.route = route;
  const response = await app.request({ model: core.MODEL, reverse_proxy: route.url,
    messages: [{ role: 'tool', content: '完全重写的工具正文：无 P 编号，无法还原原文' }] });
  assert.equal(response.status, 200);
  const plan = JSON.parse((await response.json()).choices[0].message.content);
  assert.deepEqual(plan.images.map(i => i.position), ['P2', 'P3']);
  assert.equal(route.delivered, true);
  assert.equal(app.forwarded.length, 0);
});

test('receipt channel rejects expired tickets and expires after native target updates', async () => {
  const app = runtimeFor();
  app.stage();
  const route = { url: `${core.BASE}/receipt/current`, chatId: 'chat-a', generationSeq: app.runtime.generationSeq };
  app.runtime.route = route;
  const body = { model: core.MODEL, reverse_proxy: `${core.BASE}/receipt/old`, messages: [] };
  let response = await app.request(body);
  assert.equal(response.status, 422);
  assert.match((await response.json()).error.message, /专属通道已过期/);
  body.reverse_proxy = route.url;
  response = await app.request(body);
  assert.equal(response.status, 200);
  app.emit('MESSAGE_UPDATED', 0);
  response = await app.request(body);
  assert.equal(response.status, 422);
  assert.equal(app.forwarded.length, 0);
});

test('receipt channel preserves save and anchor guards', async () => {
  const app = runtimeFor(script, async () => { throw new Error('save failure'); });
  app.stage();
  const route = { url: `${core.BASE}/receipt/current`, chatId: 'chat-a', generationSeq: app.runtime.generationSeq };
  app.runtime.route = route;
  const response = await app.request({ model: core.MODEL, reverse_proxy: route.url, messages: [] });
  assert.equal(response.status, 422);
  assert.equal(app.forwarded.length, 0);
  const changed = runtimeFor();
  const message = changed.stage();
  await changed.runtime.currentFloor.promise;
  message.mes = '完全无关的新段落。';
  changed.runtime.route = { ...route, generationSeq: changed.runtime.generationSeq };
  const mismatch = await changed.request({ model: core.MODEL, reverse_proxy: route.url, messages: [] });
  assert.equal(mismatch.status, 422);
  assert.match((await mismatch.json()).error.message, /锚点/);
});

test('identical historical floors do not participate in the current request', async () => {
  const app = runtimeFor();
  app.stage();
  await app.runtime.currentFloor.promise;
  app.stage();
  const response = await app.request(bodyFor(segmentsFor([header, first, second])));
  assert.equal(response.status, 200);
  app.runtime.currentFloor = null;
  const missing = await app.request(bodyFor(segmentsFor([header, first, second])));
  assert.equal(missing.status, 422);
  assert.match((await missing.json()).error.message, /没有本轮生成/);
});

test('token-count previews and quiet helper calls preserve the pending/current receipt', async () => {
  for (const [type, dryRun] of [['normal', true], ['quiet', false], ['impersonate', false]]) {
    const app = runtimeFor();
    const pending = { chatId: 'chat-a', type: 'normal' };
    app.runtime.pending = pending;
    await app.owner._test.beforeGeneration(type, {}, dryRun);
    assert.equal(app.runtime.pending, pending);
    app.stage();
    const current = app.runtime.currentFloor, seq = app.runtime.generationSeq;
    await app.owner._test.beforeGeneration(type, {}, dryRun);
    assert.equal(app.runtime.currentFloor, current);
    assert.equal(app.runtime.generationSeq, seq);
    assert.equal((await app.request(bodyFor(segmentsFor([header, first, second])))).status, 200);
  }
});

test('substantial edits produce a specific mismatch error', async () => {
  const app = runtimeFor();
  const message = app.stage();
  message.mes = `${header}\n整段剧情已改成其他人物在另一个地方进行不同的活动。\n${second}`;
  const response = await app.request(bodyFor(segmentsFor([header, '整段剧情已改成其他人物在另一个地方进行不同的活动。', second])));
  assert.equal(response.status, 422);
  assert.match((await response.json()).error.message, /原文第 \d+ 行，第 \d+ 字起不同/);
});

test('chat, swipe, message and record replacements cannot consume a stale receipt', async () => {
  for (const mutate of [
    app => app.setChatId('chat-b'),
    app => { app.context.chat[0].swipe_id = 1; },
    app => { app.context.chat[0] = { ...app.context.chat[0] }; },
    app => { app.context.chat[0].extra[core.META].swipes['0'] = {}; },
  ]) {
    const app = runtimeFor();
    app.stage();
    mutate(app);
    const response = await app.request(bodyFor(segmentsFor([header, first, second])));
    assert.equal(response.status, 422);
    assert.equal(app.forwarded.length, 0);
  }
});

test('failed saves and failed current extraction never reuse an older record', async () => {
  const failing = runtimeFor(script, async () => { throw new Error('test save failure'); });
  failing.stage();
  assert.equal((await failing.request(bodyFor(segmentsFor([header, first, second])))).status, 422);
  const app = runtimeFor();
  app.stage();
  await app.runtime.currentFloor.promise;
  app.stage('新正文没有输出绘伴标签。');
  assert.equal((await app.request(bodyFor(segmentsFor([header, first, second])))).status, 422);
});

test('an edit during an in-flight save cancels the request while completed earlier edits are supported', async () => {
  let finish;
  const app = runtimeFor(script, () => new Promise(resolve => { finish = resolve; }));
  app.stage();
  const pending = app.request(bodyFor(segmentsFor([header, first, second])));
  await new Promise(resolve => setImmediate(resolve));
  app.emit('MESSAGE_UPDATED', 0);
  finish();
  const response = await pending;
  assert.equal(response.status, 422);
  assert.match((await response.json()).error.message, /聊天、正文或保存状态已变化/);
});

test('80 concurrent local requests share persistence without network or position drift', async () => {
  let finish, saveCount = 0;
  const app = runtimeFor(script, () => { saveCount++; return new Promise(resolve => { finish = resolve; }); });
  app.stage();
  const body = bodyFor(segmentsFor([header, first, second]));
  const requests = Array.from({ length: 80 }, (_, i) => app.request({ ...body, stream: Boolean(i % 2) }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saveCount, 1);
  finish();
  for (const response of await Promise.all(requests)) {
    assert.equal(response.status, 200);
    if (response.headers.get('content-type') === 'text/event-stream') {
      const text = await response.text();
      assert.match(text, /data: \[DONE\]/);
      assert.deepEqual(JSON.parse(JSON.parse(text.split('\n')[0].slice(6)).choices[0].delta.content).images.map(x => x.position), ['P2', 'P3']);
    } else assert.deepEqual(JSON.parse((await response.json()).choices[0].message.content).images.map(x => x.position), ['P2', 'P3']);
  }
  assert.equal(app.forwarded.length, 0);
});

test('aborting one concurrent request does not cancel its siblings', async () => {
  let finish;
  const app = runtimeFor(script, () => new Promise(resolve => { finish = resolve; }));
  app.stage();
  const body = bodyFor(segmentsFor([header, first, second]));
  const controller = new AbortController();
  const cancelled = app.win.fetch('/api/backends/chat-completions/generate', { body: JSON.stringify(body), signal: controller.signal });
  const survivor = app.request(body);
  const rejected = assert.rejects(cancelled, { name: 'AbortError' });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(); finish();
  await rejected;
  assert.equal((await survivor).status, 200);
  assert.equal(app.forwarded.length, 0);
});

test('AbortSignal rejects promptly even when chat persistence never settles', async () => {
  const app = runtimeFor(script, () => new Promise(() => {})); app.stage();
  const controller = new AbortController();
  const request = app.win.fetch('/api/backends/chat-completions/generate', {
    body: JSON.stringify(bodyFor(segmentsFor([header, first, second]))), signal: controller.signal,
  });
  const rejected = assert.rejects(request, { name: 'AbortError' });
  await new Promise(resolve => setImmediate(resolve)); controller.abort();
  let timer;
  try {
    await Promise.race([rejected, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('abort was blocked by save')), 1000); })]);
  } finally { clearTimeout(timer); }
  assert.equal(app.forwarded.length, 0);
});

test('Request objects, init body overrides and pre-aborted signals preserve fetch semantics', async () => {
  const app = runtimeFor(); app.stage();
  const body = JSON.stringify(bodyFor(segmentsFor([header, first, second])));
  const request = new Request('http://127.0.0.1:8000/api/backends/chat-completions/generate', { method: 'POST', body });
  assert.equal((await app.win.fetch(request)).status, 200);
  assert.equal(request.bodyUsed, false);
  assert.equal((await app.win.fetch(request, { body })).status, 200);
  await assert.rejects(app.win.fetch(request, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(app.forwarded.length, 0);
});

test('other-floor updates during persistence do not invalidate the current receipt', async () => {
  let finish;
  const app = runtimeFor(script, () => new Promise(resolve => { finish = resolve; }));
  app.context.chat.push({ mes: '历史楼', is_user: false, extra: {}, swipe_id: 0 });
  app.stage();
  const response = app.request(bodyFor(segmentsFor([header, first, second])));
  await new Promise(resolve => setImmediate(resolve));
  for (const event of ['MESSAGE_UPDATED', 'MESSAGE_EDITED', 'MESSAGE_SWIPED']) app.emit(event, 0);
  finish();
  assert.equal((await response).status, 200);
});

test('target text changing during save cancels even without a render event', async () => {
  let finish;
  const app = runtimeFor(script, () => new Promise(resolve => { finish = resolve; }));
  const message = app.stage();
  const response = app.request(bodyFor(segmentsFor([header, first, second])));
  await new Promise(resolve => setImmediate(resolve));
  message.mes += '\n新插入的正文。'; finish();
  const result = await response;
  assert.equal(result.status, 422);
  assert.match((await result.json()).error.message, /正文或保存状态已变化/);
});

test('chat, generation, swipe and receipt replacement while saving never return stale success', async () => {
  for (const mutate of [
    app => app.setChatId('chat-b'),
    app => app.runtime.generationSeq++,
    app => { app.context.chat[0].swipe_id++; },
    app => { app.context.chat[0].extra[core.META].swipes['0'] = {}; },
    app => { app.context.chat.splice(0, 1); },
  ]) {
    let finish;
    const app = runtimeFor(script, () => new Promise(resolve => { finish = resolve; }));
    app.stage();
    const response = app.request(bodyFor(segmentsFor([header, first, second])));
    await new Promise(resolve => setImmediate(resolve));
    mutate(app); finish();
    assert.equal((await response).status, 422);
    assert.equal(app.forwarded.length, 0);
  }
});

test('failed persistence rolls back all owned active-swipe containers and retains unrelated extras', async () => {
  const app = runtimeFor(script, async () => { throw new Error('disk full'); });
  const message = { mes: raw, is_user: false, swipe_id: 1, extra: { untouched: { keep: true } },
    swipes: ['old swipe', raw], swipe_info: [{ extra: { old: true } }, { extra: { unrelated: true } }] };
  const before = JSON.stringify(message);
  app.context.chat.push(message);
  app.runtime.generationSeq++;
  app.runtime.pending = { chatId: 'chat-a', type: 'normal' };
  app.owner._test.stageFloor(0, 'normal');
  await app.runtime.currentFloor.promise;
  assert.equal(JSON.stringify(message), before);
  assert.equal((await app.request(bodyFor(segmentsFor([header, first, second])))).status, 422);
  assert.match(JSON.stringify(app.warnings), /disk full/);
  assert.equal(app.forwarded.length, 0);
});

test('failed save cannot overwrite a newer user edit during rollback', async () => {
  let fail;
  const app = runtimeFor(script, () => new Promise((_, reject) => { fail = reject; }));
  const message = app.stage();
  await new Promise(resolve => setImmediate(resolve));
  message.mes = '用户刚刚写的新正文';
  fail(new Error('save failed')); await app.runtime.currentFloor.promise;
  assert.equal(message.mes, '用户刚刚写的新正文');
  assert.equal((await app.request(bodyFor(segmentsFor([header, first, second])))).status, 422);
});

test('60 later fetch wrappers do not translate local bodies and still process ordinary traffic', async () => {
  const app = runtimeFor(); app.stage();
  let calls = 0;
  for (let i = 0; i < 60; i++) {
    const old = app.win.fetch;
    app.win.fetch = (...args) => { calls++; return old(...args); };
  }
  assert.equal((await app.request(bodyFor(segmentsFor([header, first, second])))).status, 200);
  assert.equal(calls, 0);
  assert.equal(await (await app.win.fetch('/api/chats/save', { body: '{}' })).text(), 'original');
  assert.equal(calls, 60);
  app.owner.cleanup();
  assert.equal(Object.getOwnPropertyDescriptor(app.win, 'fetch').get, undefined);
  assert.equal(await (await app.win.fetch('/')).text(), 'original');
  assert.equal(calls, 120);
});

test('reloading five times leaves one owner and restores the latest foreign fetch delegate', async () => {
  const app = runtimeFor();
  let foreignCalls = 0;
  for (let i = 0; i < 5; i++) {
    const previous = app.win.__bbiDrawingCompanion;
    const oldFetch = app.win.fetch;
    const foreign = (...args) => { foreignCalls++; return oldFetch(...args); };
    app.win.fetch = foreign;
    vm.runInNewContext(script, { window: app.win, __BBI_COMPANION_TEST__: 'runtime', console: { info() {}, warn() {} } });
    assert.equal(previous._test.runtime.stopped, true);
    assert.notEqual(app.win.__bbiDrawingCompanion, previous);
    assert.equal(await (await app.win.fetch('/')).text(), 'original');
  }
  assert.equal(foreignCalls, 15);
  app.win.__bbiDrawingCompanion.cleanup();
  assert.equal(await (await app.win.fetch('/')).text(), 'original');
  assert.equal(foreignCalls, 20);
});

test('an existing fetch accessor guard is not replaced or removed by cleanup', async () => {
  let get, set;
  const app = runtimeFor(script, async () => {}, {}, win => {
    let delegate = win.fetch;
    get = () => delegate; set = value => { delegate = value; };
    Object.defineProperty(win, 'fetch', { configurable: true, enumerable: true, get, set });
  });
  app.stage();
  assert.equal(Object.getOwnPropertyDescriptor(app.win, 'fetch').get, get);
  assert.equal((await app.request(bodyFor(segmentsFor([header, first, second])))).status, 200);
  app.owner.cleanup();
  assert.equal(Object.getOwnPropertyDescriptor(app.win, 'fetch').get, get);
  assert.equal(Object.getOwnPropertyDescriptor(app.win, 'fetch').set, set);
  assert.equal(await (await app.win.fetch('/')).text(), 'original');
});

test('untyped refreshes, old-floor typed events and unchanged previous messages cannot steal pending', () => {
  const app = runtimeFor(); const old = app.stage();
  const pending = { chatId: 'chat-a', type: 'normal', previous: old, previousText: old.mes, previousSwipe: old.swipe_id };
  app.runtime.pending = pending;
  app.owner._test.stageFloor(0);
  app.owner._test.stageFloor(0, 'normal');
  assert.equal(app.runtime.pending, pending);
  app.context.chat.push({ mes: raw, is_user: false, swipe_id: 0, extra: {} });
  app.owner._test.stageFloor(0, 'normal');
  assert.equal(app.runtime.pending, pending);
  app.owner._test.stageFloor(1, 'normal');
  assert.equal(app.runtime.pending, null);
  assert.equal(app.runtime.currentFloor.floor, 1);
});

test('regenerate accepts the final normal event while swipe requires its own type', () => {
  for (const type of ['regenerate', 'swipe']) {
    const app = runtimeFor();
    app.context.chat.push({ mes: raw, is_user: false, swipe_id: 2, extra: {} });
    const pending = { chatId: 'chat-a', type };
    app.runtime.pending = pending;
    app.owner._test.stageFloor(0, 'normal');
    if (type === 'swipe') {
      assert.equal(app.runtime.pending, pending);
      app.owner._test.stageFloor(0, 'swipe');
    }
    assert.equal(app.runtime.pending, null);
    assert.equal(app.runtime.currentFloor.swipe, 2);
  }
});

test('adversarial unterminated comments and JSON strings finish without catastrophic parsing', () => {
  const noise = '<!--' + '中'.repeat(800000);
  const text = noise + '\n' + first + '\n' + image + '\n<bbi_changes>{"changes":[]}</bbi_changes>';
  const start = performance.now();
  const record = core.extract(text);
  const plan = core.planFor(record, segmentsFor([noise, first]));
  assert.equal(plan.images[0].position, 'P2');
  assert.ok(performance.now() - start < 10000);
  assert.throws(() => core.targetSegments([{ content: '"' + 'a'.repeat(800000) }]), /无法识别/);
});

test('ordinary requests are forwarded and reserved requests never reach the network', async () => {
  const app = runtimeFor();
  assert.equal(await (await app.win.fetch('/api/chats/save', { body: '{}' })).text(), 'original');
  assert.equal((await app.win.fetch(core.BASE, { body: '{}' })).status, 422);
  assert.equal(app.forwarded.length, 1);
});

test('main-model requests mentioning the local channel remain ordinary requests', async () => {
  const app = runtimeFor();
  const response = await app.request({ model: 'main-model', messages: [{ role: 'user', content: core.MODEL }] });
  assert.equal(await response.text(), 'original');
  assert.equal(app.forwarded.length, 1);
});

test('configuration saving retains unrelated script variables', async () => {
  const app = runtimeFor();
  const writes = [];
  app.win.getVariables = () => ({ unrelated: { keep: '原有变量' } });
  app.win.replaceVariables = async (value, options) => writes.push({ value: plain(value), options: plain(options) });
  app.owner._test.persistConfig();
  await app.owner._test.flushConfigSave();
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].value.unrelated, { keep: '原有变量' });
  assert.equal(writes[0].value.bbiDrawingCompanionPrompts.picturePrompt, core.DEFAULTS.picturePrompt);
  assert.deepEqual(writes[0].options, { type: 'script' });
});

test('cleanup restores the original fetch and preserves wrappers installed later', async () => {
  const app = runtimeFor();
  const original = app.runtime.originalFetch;
  app.owner.cleanup();
  assert.equal(app.win.fetch, original);
  assert.equal(app.win.__bbiDrawingCompanion, undefined);
  const chained = runtimeFor();
  const companion = chained.win.fetch;
  const outer = (...args) => companion(...args);
  chained.win.fetch = outer;
  chained.owner.cleanup();
  assert.equal(chained.win.fetch, outer);
  const local = await chained.request(bodyFor(currentSegments));
  assert.equal(local.status, 422);
  assert.equal(chained.forwarded.length, 0);
  assert.equal(await (await chained.win.fetch('/api/chats/save', { body: '{}' })).text(), 'original');
});

test('the local streaming response and abort guard retain their existing behavior', async () => {
  const app = runtimeFor();
  app.stage();
  const response = await app.request({ ...bodyFor(segmentsFor([header, first, second])), stream: true });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const text = await response.text();
  assert.ok(text.endsWith('data: [DONE]\n\n'));
  const plan = JSON.parse(JSON.parse(text.split('\n')[0].slice(6)).choices[0].delta.content);
  assert.deepEqual(plan.images.map(item => item.position), ['P2', 'P3']);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => app.win.fetch('/api/backends/chat-completions/generate', {
    body: JSON.stringify(bodyFor(currentSegments)), signal: controller.signal,
  }), { name: 'AbortError' });
});

test('long-prose mapping preserves all output anchors and reports measured elapsed time', () => {
  for (const count of [1000, 4000]) {
    const lines = Array.from({ length: count }, (_, index) => `段落${index}：${first}${second}`);
    const source = lines.join('\n');
    const current = lines.map(text => text.replace('安静的', '')).concat(['[小剧场]', '朋友们在楼下喝茶。']);
    const saved = { source, images: [{ tag: 'no humans', anchorOffset: source.length }], changes: [] };
    const timings = [];
    for (let run = 0; run < 5; run++) {
      const start = performance.now();
      const plan = core.planFor(saved, segmentsFor(current), current.join('\n'));
      timings.push(performance.now() - start);
      assert.equal(plan.images[0].position, `P${count}`);
    }
    timings.sort((a, b) => a - b);
    console.log(`${source.length} characters / ${count} lines: median ${timings[2].toFixed(1)} ms`);
  }
});

test('many image and appearance anchors preserve every position and report measured elapsed time', () => {
  for (const count of [1000, 4000]) {
    const lines = Array.from({ length: count }, (_, index) => `段落${index}：${first}${second}`);
    const source = lines.join('\n');
    let offset = 0;
    const images = lines.map(text => { offset += text.length; const image = { tag: 'no humans', anchorOffset: offset }; offset++; return image; });
    const changes = lines.map(text => ({ name: '林星', field: 'hair', value: 'silver hair', after: text }));
    const start = performance.now();
    const plan = core.planFor({ source, images, changes }, segmentsFor(lines));
    const elapsed = performance.now() - start;
    assert.equal(plan.images.length, count);
    assert.equal(plan.changes.length, count);
    for (let index = 0; index < count; index++) {
      assert.equal(plan.images[index].position, `P${index + 1}`);
      assert.equal(plan.changes[index].position, `P${index + 1}`);
    }
    console.log(`${source.length} characters / ${count} images + ${count} changes: ${elapsed.toFixed(1)} ms`);
  }
});
