// Client-side payroll sheet merge: pivot sheet B's pay codes to columns and join
// onto sheet A by a chosen key (XLOOKUP, done for you). Files never leave the
// browser. Restricted to admins + users an admin grants (tool_access 'sheet-merge').
import { useState, useEffect } from 'react';
import { api } from '../utils/api';
import { useAuth } from '../contexts/AuthContext';
import { Btn, Icon } from '../components/ui';
import { pivotMerge } from '../utils/sheetMerge';

const TOOL_KEY = 'sheet-merge';
const norm = (s) => String(s || '').toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]/g, '');
const headersOf = (rows) => (rows.length ? Object.keys(rows[0]) : []);

async function parseFile(file) {
  const XLSX = await import('xlsx');
  const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
  return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
}

function guessKey(aH, bH) {
  const bByNorm = new Map(bH.map((h) => [norm(h), h]));
  const common = aH.filter((h) => bByNorm.has(norm(h)));
  const idLike = common.find((h) => /employeeid|empid|iqama|national|^id$/.test(norm(h))) || common[0] || aH[0];
  return { keyA: idLike, keyB: bByNorm.get(norm(idLike)) || bH[0] };
}
function guessCat(bH, keyB) {
  const c = bH.filter((h) => h !== keyB);
  return c.find((h) => /code|item|type|component|element|paycode/.test(norm(h))) || c.find((h) => !/amount|date|sum|value|total/.test(norm(h))) || c[0];
}
function guessVal(bH, keyB, bRows) {
  const c = bH.filter((h) => h !== keyB);
  const byName = c.find((h) => /amount|value|sum|pay|net|gross|total/.test(norm(h)));
  if (byName) return byName;
  const numeric = c.find((h) => bRows.slice(0, 20).filter((r) => r[h] !== '' && Number.isFinite(Number(String(r[h]).replace(/[,\s]/g, '')))).length > 3);
  return numeric || c[c.length - 1];
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click(); URL.revokeObjectURL(a.href);
}
async function exportXlsx(rows, cols, name) {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Merged');
  ws.addRow(cols); ws.getRow(1).font = { bold: true };
  for (const r of rows) ws.addRow(cols.map((c) => r[c] ?? ''));
  ws.columns.forEach((col) => { col.width = 16; });
  download(new Blob([await wb.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), name);
}
function exportCsv(rows, cols, name) {
  const esc = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const csv = [cols.map(esc).join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
  download(new Blob([csv], { type: 'text/csv;charset=utf-8' }), name);
}

const selectStyle = { padding: '8px 10px', borderRadius: 10, border: '1px solid var(--ink-200)', fontSize: 13, fontFamily: 'inherit', background: '#fff', maxWidth: '100%' };

function Dropzone({ label, data, onFile }) {
  return (
    <label style={{ flex: 1, minWidth: 220, border: '1.5px dashed var(--ink-200)', borderRadius: 14, padding: 16, cursor: 'pointer', background: data ? 'var(--calo-50)' : '#fff', display: 'block' }}>
      <div style={{ fontSize: 12, color: 'var(--ink-500)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>{label}</div>
      <div style={{ marginTop: 6, fontSize: 14, color: data ? 'var(--calo-800)' : 'var(--ink-400)' }}>
        {data ? `${data.name} · ${data.rows.length} rows` : 'Drop or choose a .csv / .xlsx'}
      </div>
      <input type="file" accept=".csv,.xlsx,.xls" style={{ display: 'none' }} onChange={(e) => onFile(e.target.files?.[0])} />
    </label>
  );
}

function AccessPanel() {
  const [users, setUsers] = useState([]);
  const [granted, setGranted] = useState([]);
  const [pick, setPick] = useState('');
  useEffect(() => {
    api.getUsers().then((r) => setUsers((r.users || r || []).filter((u) => u.is_active))).catch(() => {});
    api.toolAccessList(TOOL_KEY).then((r) => setGranted(r.granted || [])).catch(() => {});
  }, []);
  const byId = new Map(users.map((u) => [u.id, u]));
  const ungranted = users.filter((u) => !granted.includes(u.id) && u.role !== 'admin');
  const grant = async () => { if (!pick) return; const r = await api.toolAccessGrant(TOOL_KEY, pick); setGranted(r.granted || []); setPick(''); };
  const revoke = async (id) => { const r = await api.toolAccessRevoke(TOOL_KEY, id); setGranted(r.granted || []); };
  return (
    <div style={{ marginTop: 20, background: '#fff', border: '1px solid var(--ink-200)', borderRadius: 14, padding: 16 }}>
      <div style={{ fontSize: 13, fontWeight: 800, display: 'flex', alignItems: 'center', gap: 8 }}><Icon name="Lock" size={15} /> Who can use this tool</div>
      <p style={{ color: 'var(--ink-500)', fontSize: 12.5, margin: '6px 0 12px' }}>Admins always have access. Grant specific people below.</p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <select value={pick} onChange={(e) => setPick(e.target.value)} style={selectStyle}>
          <option value="">Add a person…</option>
          {ungranted.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.email})</option>)}
        </select>
        <Btn size="sm" icon="Plus" onClick={grant} disabled={!pick}>Grant access</Btn>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
        {granted.length === 0 && <span style={{ fontSize: 12.5, color: 'var(--ink-400)' }}>No one granted yet (admins still have access).</span>}
        {granted.map((id) => (
          <span key={id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'var(--ink-50)', borderRadius: 'var(--r-pill)', padding: '4px 6px 4px 12px', fontSize: 12.5 }}>
            {byId.get(id)?.name || id}
            <button onClick={() => revoke(id)} title="Remove" style={{ border: 'none', background: 'var(--ink-200)', borderRadius: '50%', width: 18, height: 18, cursor: 'pointer', lineHeight: 1 }}>×</button>
          </span>
        ))}
      </div>
    </div>
  );
}

export default function SheetMergePage() {
  const { user } = useAuth();
  const admin = user?.role === 'admin';
  const allowed = admin || (user?.tools || []).includes(TOOL_KEY);

  const [a, setA] = useState(null);
  const [b, setB] = useState(null);
  const [sel, setSel] = useState({ keyA: '', keyB: '', catCol: '', valCol: '' });
  const [result, setResult] = useState(null);
  const [err, setErr] = useState('');

  async function onFile(which, file) {
    if (!file) return;
    setErr(''); setResult(null);
    try {
      const rows = await parseFile(file);
      if (!rows.length) { setErr(`${file.name} has no rows.`); return; }
      const data = { name: file.name, rows, headers: headersOf(rows) };
      const nextA = which === 'a' ? data : a;
      const nextB = which === 'b' ? data : b;
      if (which === 'a') setA(data); else setB(data);
      if (nextA && nextB) {
        const { keyA, keyB } = guessKey(nextA.headers, nextB.headers);
        setSel({ keyA, keyB, catCol: guessCat(nextB.headers, keyB), valCol: guessVal(nextB.headers, keyB, nextB.rows) });
      }
    } catch (e) { setErr(`Could not read ${file.name}: ${e.message}`); }
  }

  function doMerge() {
    if (!a || !b) return;
    setErr('');
    try {
      const out = pivotMerge(a.rows, b.rows, sel);
      setResult({ ...out, cols: [...a.headers, ...out.catCols] });
    } catch (e) { setErr(e.message); }
  }

  if (!allowed) {
    return (
      <div style={{ maxWidth: 560, margin: '60px auto', textAlign: 'center', padding: '0 16px' }}>
        <Icon name="Lock" size={28} color="var(--ink-300)" />
        <h2 style={{ fontSize: 18, fontWeight: 800, marginTop: 10 }}>No access to Sheet Merge</h2>
        <p style={{ color: 'var(--ink-500)', fontSize: 14 }}>This tool is restricted. Ask an admin to grant you access.</p>
      </div>
    );
  }

  const sels = (headers, k, on) => (
    <select value={sel[k]} onChange={(e) => on(e.target.value)} style={selectStyle}>
      {headers.map((h) => <option key={h} value={h}>{h}</option>)}
    </select>
  );

  return (
    <div style={{ maxWidth: 1000, margin: '0 auto', padding: '0 16px' }}>
      <div style={{ padding: '20px 0 12px' }}>
        <h1 style={{ fontSize: 24, fontWeight: 800, letterSpacing: '-0.02em', margin: 0, display: 'flex', alignItems: 'center', gap: 10 }}>
          <Icon name="GitMerge" size={22} color="var(--calo-500)" /> Sheet Merge
        </h1>
        <p style={{ color: 'var(--ink-500)', margin: '6px 0 0', fontSize: 14 }}>
          Join two payroll sheets on a key and pivot the second sheet's pay codes into columns. Runs in your browser — files are never uploaded.
        </p>
      </div>

      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        <Dropzone label="Sheet A — base (one row per person)" data={a} onFile={(f) => onFile('a', f)} />
        <Dropzone label="Sheet B — pay items (many rows per person)" data={b} onFile={(f) => onFile('b', f)} />
      </div>

      {a && b && (
        <div style={{ marginTop: 14, background: '#fff', border: '1px solid var(--ink-200)', borderRadius: 14, padding: 16 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 }}>
            <div><div style={{ fontSize: 11, color: 'var(--ink-500)', marginBottom: 4 }}>A key (match on)</div>{sels(a.headers, 'keyA', (v) => setSel((s) => ({ ...s, keyA: v })))}</div>
            <div><div style={{ fontSize: 11, color: 'var(--ink-500)', marginBottom: 4 }}>B key (match on)</div>{sels(b.headers, 'keyB', (v) => setSel((s) => ({ ...s, keyB: v })))}</div>
            <div><div style={{ fontSize: 11, color: 'var(--ink-500)', marginBottom: 4 }}>B category → columns</div>{sels(b.headers, 'catCol', (v) => setSel((s) => ({ ...s, catCol: v })))}</div>
            <div><div style={{ fontSize: 11, color: 'var(--ink-500)', marginBottom: 4 }}>B value (summed)</div>{sels(b.headers, 'valCol', (v) => setSel((s) => ({ ...s, valCol: v })))}</div>
          </div>
          <div style={{ marginTop: 14 }}>
            <Btn icon="GitMerge" onClick={doMerge} disabled={!sel.keyA || !sel.keyB || !sel.catCol || !sel.valCol}>Merge</Btn>
          </div>
        </div>
      )}

      {err && <div style={{ marginTop: 12, background: '#FDF3F3', border: '1px solid #F5D5D5', color: 'var(--danger)', borderRadius: 12, padding: '10px 14px', fontSize: 13 }}>{err}</div>}

      {result && (
        <div style={{ marginTop: 14, background: '#fff', border: '1px solid var(--ink-200)', borderRadius: 14, overflow: 'hidden' }}>
          <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--ink-100)', display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ fontSize: 13, color: 'var(--ink-700)' }}>
              <b>{result.matched}</b> matched · <b>{result.unmatchedA}</b> in A with no pay items · <b>{result.bOnlyKeys.length}</b> pay-item keys not in A
              {result.catCols.length > 0 && <span style={{ color: 'var(--ink-500)' }}> · added columns: {result.catCols.join(', ')}</span>}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <Btn size="sm" variant="secondary" icon="Download" onClick={() => exportXlsx(result.rows, result.cols, 'merged.xlsx')}>Excel</Btn>
              <Btn size="sm" variant="secondary" icon="FileText" onClick={() => exportCsv(result.rows, result.cols, 'merged.csv')}>CSV</Btn>
            </div>
          </div>
          {result.bOnlyKeys.length > 0 && (
            <div style={{ padding: '8px 16px', background: '#FFFBEB', borderBottom: '1px solid var(--ink-100)', fontSize: 12, color: '#92400E' }}>
              ⚠ {result.bOnlyKeys.length} key(s) in B had no match in A (pay items for people not in the base sheet): {result.bOnlyKeys.slice(0, 15).join(', ')}{result.bOnlyKeys.length > 15 ? '…' : ''}
            </div>
          )}
          <div style={{ overflowX: 'auto', maxHeight: 440 }}>
            <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 12.5 }}>
              <thead>
                <tr>{result.cols.map((c) => (
                  <th key={c} style={{ textAlign: 'left', padding: '7px 12px', borderBottom: '2px solid var(--ink-100)', color: 'var(--ink-500)', fontWeight: 700, whiteSpace: 'nowrap', position: 'sticky', top: 0, background: '#fff' }}>{c}</th>
                ))}</tr>
              </thead>
              <tbody>
                {result.rows.slice(0, 50).map((row, ri) => (
                  <tr key={ri} style={{ background: ri % 2 ? '#fff' : 'var(--ink-25, #FAFAFA)' }}>
                    {result.cols.map((c) => <td key={c} style={{ padding: '6px 12px', borderBottom: '1px solid var(--ink-50)', whiteSpace: 'nowrap' }}>{String(row[c] ?? '')}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {result.rows.length > 50 && <div style={{ padding: '8px 16px', fontSize: 12, color: 'var(--ink-500)' }}>Showing first 50 of {result.rows.length} rows — the export has them all.</div>}
        </div>
      )}

      {admin && <AccessPanel />}
    </div>
  );
}
