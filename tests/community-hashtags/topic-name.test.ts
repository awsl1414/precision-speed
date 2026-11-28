import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与仓库的纯规则测试共用 Node 原生运行器。
import { test } from 'node:test'
import { topicUnicodeVersion, validateTopicName } from '../../shared/community/topic-name.ts'

function name(text: string, displayName: string, normalizedName = displayName) {
  assert.deepEqual(validateTopicName(text), { ok: true, displayName, normalizedName })
}

test('按固定 Unicode White_Space 规范化，并且只移除一个开头井号', () => {
  assert.equal(topicUnicodeVersion, '18.0.0')
  name('　#\u0085 网络\t\n 测速\u202F', '网络 测速')
  name('#替换', '替换')
  for (const text of ['##网络', '网络#测速', '＃网络', '\uFEFF网络', '网络\u200B测速']) {
    assert.deepEqual(validateTopicName(text), { ok: false, reason: 'characters' })
  }
})

test('显示名采用 NFC，比较键采用完整的默认拉丁大小写折叠', () => {
  name('Cafe\u0301', 'Café', 'café')
  name('CAFÉ', 'CAFÉ', 'café')
  name('A\u030A\u0301 线', 'Ǻ 线', 'ǻ 线')
  name('Straße', 'Straße', 'strasse')
  name('STRASSE', 'STRASSE', 'strasse')
  name('İT ΣЯ', 'İT ΣЯ', 'i\u0307t ΣЯ')
  name('각나', '각나')
  name('ＡＢ', 'ＡＢ', 'ａｂ')
})

test('以扩展字素计数，涵盖补充平面文字、组合标记和 Indic 连写', () => {
  for (const cluster of ['𠀀', 'q\u0301', 'क्ष', 'ᬅ᭄ᬓ']) {
    assert.deepEqual(validateTopicName(cluster), { ok: false, reason: 'length' })
    name(cluster.repeat(2), cluster.repeat(2))
    name(cluster.repeat(20), cluster.repeat(20))
    assert.deepEqual(validateTopicName(cluster.repeat(21)), { ok: false, reason: 'length' })
  }
  name('か\u3099く', 'がく')
  name('字\u{E0100}形', '字\u{E0100}形')
  name('၁２', '၁２')
})

test('至少一个文字或十进制数字，组合标记只能紧随文字', () => {
  name(' - 8 ', '- 8')
  for (const text of ['', ' #　', '---', '- -']) {
    assert.deepEqual(validateTopicName(text), { ok: false, reason: 'required' })
  }
  for (const text of ['😀猫', 'a_b', 'a—b', '2²', '\u0301ab', 'a-\u0301b', 'a \u0301b', '2\u0301b', 'a\u200Db', 'a\uD800', 'a\u3164']) {
    assert.deepEqual(validateTopicName(text), { ok: false, reason: 'characters' }, JSON.stringify(text))
  }
  assert.deepEqual(validateTopicName(null), { ok: false, reason: 'characters' })
})
