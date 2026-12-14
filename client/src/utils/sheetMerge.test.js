import test from 'node:test';
import assert from 'node:assert/strict';
import { pivotMerge } from './sheetMerge.js';

test('pivotMerge pivots pay codes, sums duplicates, joins by key', () => {
  const a = [{ id: 'E1', name: 'Alice' }, { id: 'E2', name: 'Bob' }, { id: 'E3', name: 'Cara' }];
  const b = [
    { id: 'E1', code: 'BASIC', amt: '1,000' },
    { id: 'E1', code: 'OT', amt: '200' },
    { id: 'E1', code: 'OT', amt: '50' },   // duplicate (key, cat) -> summed
    { id: 'E2', code: 'BASIC', amt: '900' },
    { id: 'E9', code: 'BASIC', amt: '5' },  // B-only key
  ];
  const out = pivotMerge(a, b, { keyA: 'id', keyB: 'id', catCol: 'code', valCol: 'amt' });
  assert.deepEqual(out.catCols, ['BASIC', 'OT']);
  assert.equal(out.rows[0].BASIC, 1000);
  assert.equal(out.rows[0].OT, 250);
  assert.equal(out.rows[1].OT, '');        // Bob has no OT
  assert.equal(out.rows[2].BASIC, '');     // Cara unmatched
  assert.equal(out.matched, 2);
  assert.equal(out.unmatchedA, 1);
  assert.deepEqual(out.bOnlyKeys, ['E9']);
});

test('pivotMerge suffixes a pay code that collides with an A column', () => {
  const a = [{ id: 'E1', BASIC: 'keep-me' }];
  const b = [{ id: 'E1', code: 'BASIC', amt: '10' }];
  const out = pivotMerge(a, b, { keyA: 'id', keyB: 'id', catCol: 'code', valCol: 'amt' });
  assert.deepEqual(out.catCols, ['BASIC (B)']);
  assert.equal(out.rows[0]['BASIC (B)'], 10);
  assert.equal(out.rows[0].BASIC, 'keep-me');
});
