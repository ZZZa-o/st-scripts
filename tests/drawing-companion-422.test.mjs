import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';

const box = { __BBI_COMPANION_TEST__: true };
vm.createContext(box);
vm.runInContext(fs.readFileSync(new URL('../drawing-companion.js', import.meta.url), 'utf8'), box);
const core = box.BbiCompanionCore;
const plain = value => JSON.parse(JSON.stringify(value));
const image = '<bbi_image>1girl, solo, room<nl>An adult woman in a room.</nl><characters>[{"name":"宁禧昀","tag":"girl, black hair, blue coat"}]</characters><size>portrait</size></bbi_image>';
const changes = value => `<bbi_changes>${JSON.stringify({ changes: value })}</bbi_changes>`;
const heading = '--- 目标正文｜assistant（测试） ---\n';
const rows = ['<content>', '宁禧昀站在窗边，黑色长发落在蓝色外套上。她看见桌上的花瓶。', '她坐下来，翻开桌上的书。', '</content>'];
const target = rows.map((text, index) => `${text} ⟦P${index + 1}⟧`).join('\n\n');
const expected = rows.map((text, index) => ({ text, position: `P${index + 1}` }));
const parse = content => plain(core.targetSegments([{ role: 'tool', content }]));

const wrappers = {
  plain: text => text,
  toolJSON: text => JSON.stringify({ status: 'ok', source: 'latest_task_input', read_only: true, input: text }),
  quotedJSON: text => JSON.stringify(text),
  nestedJSON: text => JSON.stringify({ result: JSON.stringify({ input: text }) }),
  textParts: text => [{ type: 'text', text }],
  contentParts: text => [{ type: 'text', content: text }],
  objectParts: text => ({ parts: [{ text }] }),
  nestedParts: text => ({ content: [{ parts: [{ text }] }] }),
};
for (const [name, wrap] of Object.entries(wrappers)) {
  for (const [format, text] of Object.entries({ headed: heading + target, headerless: target, crlf: (heading + target).replaceAll('\n', '\r\n') })) {
    test(`protocol: ${name}/${format}`, () => assert.deepEqual(parse(wrap(text)), expected));
  }
}
test('literal backslashes, escaped quotes and Unicode survive JSON decoding', () => {
  const text = '路径 C:\\new\\notes；原样显示 \\n 和 "引号" 😀';
  assert.deepEqual(parse(JSON.stringify({ input: heading + text + ' ⟦P1⟧' })), [{ text, position: 'P1' }]);
});
test('latest heading wins over historical P groups', () => {
  assert.deepEqual(parse(heading + '旧正文 ⟦P1⟧\n' + heading + target), expected);
});
test('latest message wins over historical targets', () => {
  assert.deepEqual(plain(core.targetSegments([{ content: heading + '旧正文 ⟦P1⟧' }, { content: heading + target }])), expected);
});
for (const [name, bad] of Object.entries({
  missing: target.replace('P2', 'P9'), duplicate: target.replace('P2', 'P1'),
  startsAtTwo: target.replace('P1', 'P2'), reversed: target.split('\n\n').reverse().join('\n'),
  badLastTail: target + '"}', zero: '正文 ⟦P0⟧', missingRow: target.replace(rows[1] + ' ', ''),
  noProtocol: '没有段落协议', latestMalformed: heading + target + '\n' + heading + '新正文 ⟦P2⟧',
})) test(`reject malformed protocol: ${name}`, () => assert.throws(() => parse(bad), /无法识别/));
test('malformed latest message never falls back to older valid text', () => {
  assert.throws(() => core.targetSegments([{ content: heading + target }, { content: heading + '坏正文 ⟦P2⟧' }]), /无法识别/);
});
test('JSON recursion is bounded', () => {
  let value = heading + target;
  for (let i = 0; i < 12; i++) value = { input: value };
  assert.throws(() => parse(value), /8 层/);
});
test('request size is bounded', () => assert.throws(() => parse('a'.repeat(1048577)), /1,048,576/));
test('extract retains positions and strips only owned payloads', () => {
  const record = core.extract(rows[0] + '\n' + rows[1] + '\n' + image + '\n' + rows[2] + '\n' + rows[3] + '\n' + changes([]));
  const plan = plain(core.planFor(record, expected));
  assert.equal(plan.images[0].position, 'P2');
  assert.equal(plan.images[0].characters[0].name, '宁禧昀');
  assert.deepEqual(plan.changes, []);
});
test('unique exact after prefix is mapped without guessing', () => {
  const record = core.extract(rows.join('\n') + '\n' + changes([{ name: '宁禧昀', field: 'outfit', value: 'white coat', after: rows[1].slice(0, 20) }]));
  assert.equal(core.planFor(record, expected).changes[0].position, 'P2');
});
test('short incomplete after is rejected', () => {
  const record = core.extract(rows.join('\n') + '\n' + changes([{ name: '宁禧昀', field: 'outfit', value: 'white coat', after: '宁禧昀' }]));
  assert.throws(() => core.planFor(record, expected), /after/);
});
test('ambiguous after prefix is rejected', () => {
  const repeated = rows[1];
  const record = core.extract(repeated + '\n' + repeated + '\n' + changes([{ name: '宁禧昀', field: 'outfit', value: 'white coat', after: repeated.slice(0, 20) }]));
  assert.throws(() => core.planFor(record, [{ text: repeated, position: 'P1' }, { text: repeated, position: 'P2' }]), /after/);
});
for (const [name, raw] of Object.entries({ noTags: rows.join('\n'), unclosed: rows[1] + image.replace('</bbi_image>', ''), badCharacters: rows[1] + image.replace('"girl, black hair, blue coat"', 'null'), badJSON: rows[1] + changes([]).replace('{', '{bad'), repeatedOpen: '<bbi_image><bbi_image>x</bbi_image>' })) {
  test(`reject malformed extraction: ${name}`, () => assert.throws(() => core.extract(raw)));
}

// Use the installed plugin's unmodified pure preparation code as the oracle.
// Set BBI_NATIVE_CLEAN_PATH to run these compatibility cases on another install.
const nativePath = process.env.BBI_NATIVE_CLEAN_PATH;
if (nativePath) {
  const native = await import(pathToFileURL(nativePath));
  const cases = {
    comments: '<!-- preface\n' + rows[1] + '\n-->\n' + rows[1] + '\n' + image,
    inlineComment: '前文宁禧昀站在窗边。<!--' + '噪声'.repeat(100) + '-->她翻开一本书。\n' + image,
    thinking: '<think>\n' + rows[1] + '\n</think>\n' + rows[1] + '\n' + image,
    horae: '<horae>\n' + rows[1] + '\n</horae>\n' + rows[1] + '\n' + image,
    custom: '<muse_memory>\n' + rows[1] + '\n</muse_memory>\n' + rows[1] + '\n' + image,
    timeCrop: '格式示例\n<bbs_start>上午</bbs_start>\n' + rows[1] + '\n' + image + '\n<bbs_end>中午</bbs_end>\n不要编号的尾注',
    long: Array.from({ length: 43 }, (_, i) => `第 ${i + 1} 段，宁禧昀看着窗外不同的第 ${i + 1} 棵树。${[0, 21, 42].includes(i) ? '\n' + image : ''}`).join('\n\n'),
  };
  for (const [name, raw] of Object.entries(cases)) test(`native prepareTargetText compatibility: ${name}`, () => {
    const tags = name === 'custom' ? ['muse_memory'] : [];
    const record = core.extract(raw + '\n' + changes([]));
    const prepared = native.prepareTargetText(record.source, tags);
    const segments = parse(JSON.stringify({ input: heading + prepared.promptText }));
    const plan = core.planFor(record, segments, record.source, tags);
    assert.equal(plan.images.length, record.images.length);
    for (let i = 0; i < record.images.length; i++) {
      const prefix = record.source.slice(0, record.images[i].anchorOffset);
      const lines = prefix.split(/\r\n|\n|\r/);
      let line = lines.length - 1;
      while (line >= 0 && !lines[line].trim()) line--;
      const expectedPosition = prepared.segments.find(s => s.sourceLine === line)?.id;
      assert.equal(plan.images[i].position, expectedPosition);
    }
  });
  test('300 generated JSON/physical-row combinations match native positions', () => {
    for (let i = 0; i < 300; i++) {
      const count = 3 + i % 43;
      const at = i % count;
      const raw = '<!--序言\n忽略-->\n' + Array.from({ length: count }, (_, j) => `第${j}段独立正文，宁禧昀记录第${j}次观察。${j === at ? '\n' + image : ''}`).join(i % 2 ? '\r\n\r\n' : '\n\n') + '\n' + changes([]);
      const record = core.extract(raw), prepared = native.prepareTargetText(record.source, []);
      const segments = parse(Object.values(wrappers)[i % 8](heading + prepared.promptText));
      assert.equal(core.planFor(record, segments).images[0].position, `P${at + 1}`);
    }
  });
}
