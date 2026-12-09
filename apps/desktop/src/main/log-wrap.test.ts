import assert from 'node:assert/strict';
import test from 'node:test';
import { countWrappedRows, wrapMessage } from '../renderer/lib/log-wrap.ts';

test('wraps long lines at the column count and keeps short ones', () => {
  assert.deepEqual(wrapMessage('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
  assert.deepEqual(wrapMessage('abcd', 4), ['abcd']);
  assert.deepEqual(wrapMessage('one\n\n  two', 10), ['one', '', '  two']);
});

test('counts wide characters as two columns and never splits a pair', () => {
  assert.deepEqual(wrapMessage('日本語テキスト', 6), ['日本語', 'テキス', 'ト']);
  assert.deepEqual(wrapMessage('ab😀cd', 3), ['ab', '😀c', 'd']);
  assert.deepEqual(wrapMessage('şğıİ', 4), ['şğıİ']);
});

test('expands tabs so widths stay predictable', () => {
  assert.deepEqual(wrapMessage('\tat x', 20), ['    at x']);
});

test('countWrappedRows agrees with wrapMessage', () => {
  const samples = ['', 'short', 'x'.repeat(95), 'a\nb\n' + 'y'.repeat(41), '\t\tdeep', '日本語 mixed 😀 text '.repeat(9)];
  for (const cols of [1, 7, 20, 80]) {
    for (const sample of samples) {
      assert.equal(countWrappedRows(sample, cols), wrapMessage(sample, cols).length, `${cols}:${sample.slice(0, 12)}`);
    }
  }
});
