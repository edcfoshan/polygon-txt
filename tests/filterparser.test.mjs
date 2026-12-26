import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FP, quoteToken, quoteField } from '../src/filterparser.js';
const { parse, evalRow } = FP;

test('前导零字符串按原值匹配', () => {
  const w = `DLBM = ${quoteToken('0101')}`;
  const ast = parse(w);
  assert.equal(evalRow(ast, { DLBM: '0101' }), true);
  assert.equal(evalRow(ast, { DLBM: '101' }), false);
  assert.equal(evalRow(parse(`DLBM IN (${quoteToken('0101')}, ${quoteToken('00123')})`), { DLBM: '00123' }), true);
});

test('引号与反斜杠往返不丢字符', () => {
  for (const v of ["O'Brien", 'a"b', 'C:\\Users\\x', "a\\'b"]) {
    assert.equal(evalRow(parse(`NAME = ${quoteToken(v)}`), { NAME: v }), true, v);
  }
  assert.equal(evalRow(parse(`${quoteField('a"b')} = ${quoteToken('x')}`), { 'a"b': 'x' }), true);
});
