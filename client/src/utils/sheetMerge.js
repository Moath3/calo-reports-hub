// Pivot sheet B's category->value per key and join it onto sheet A by key.
// B is long-format (many rows per key, e.g. payroll pay-items); each distinct
// category becomes a column. Duplicate (key, category) pairs are summed. Returns
// the merged rows plus match stats so the caller can surface coverage.
export function pivotMerge(aRows, bRows, { keyA, keyB, catCol, valCol }) {
  const num = (v) => {
    const n = Number(String(v ?? '').replace(/[,\s]/g, ''));
    return Number.isFinite(n) ? n : 0;
  };
  const byKey = new Map();   // key -> { category: summedAmount }
  const cats = new Set();
  for (const r of bRows) {
    const k = String(r[keyB] ?? '').trim();
    if (!k) continue;
    const cat = String(r[catCol] ?? '').trim() || '(blank)';
    cats.add(cat);
    const m = byKey.get(k) || {};
    m[cat] = (m[cat] || 0) + num(r[valCol]);
    byKey.set(k, m);
  }

  // A pay code that collides with an existing A header is suffixed so the join
  // never silently overwrites an A column.
  const aHeaders = new Set(aRows.length ? Object.keys(aRows[0]) : []);
  const catCols = [...cats].sort();
  const outName = new Map(catCols.map((c) => [c, aHeaders.has(c) ? `${c} (B)` : c]));

  const aKeys = new Set();
  const rows = aRows.map((r) => {
    const k = String(r[keyA] ?? '').trim();
    aKeys.add(k);
    const m = byKey.get(k) || {};
    const extra = {};
    for (const c of catCols) extra[outName.get(c)] = c in m ? m[c] : '';
    return { ...r, ...extra };
  });

  const matched = aRows.filter((r) => byKey.has(String(r[keyA] ?? '').trim())).length;
  const bOnlyKeys = [...byKey.keys()].filter((k) => !aKeys.has(k));
  return {
    rows,
    catCols: catCols.map((c) => outName.get(c)),
    matched,
    unmatchedA: aRows.length - matched,
    bOnlyKeys,
  };
}
