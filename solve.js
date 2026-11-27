// Fast drop-in for makefun-diff 1.0.0 (MIT).
//
// Returns exactly make.fun's own patch of { old, new } (two texts) as one
// JSON string, following the rule in makefun-diff's header: lines are cut
// after every "\n" (a "\r" is part of its line; a last line with no "\n" is
// a line too); the common prefix is kept, then the common suffix of what is
// left; between them Myers's greedy search runs from the first lines,
// keeping on each diagonal the path furthest into the old text, the deletion
// when a deletion and an insertion reach the same point, never moving past
// either text's end, pruning no edge diagonal, and following every run of
// equal lines as far as it goes; the first path to reach both ends is the
// script. The patch writes one header line, then hunks with 3 kept lines of
// context, deletions before insertions in each change run, runs at most 6
// kept lines apart sharing a hunk, and a "%" line after a line that ends
// its text with no newline.
//
// Speed comes from interning lines to small integer ids (so every line
// comparison is one integer compare), a typed-array Myers search that
// stores the whole V trace in one flat Int32Array (so the exact greedy
// path is recovered by backtracking), and a patch builder that joins whole
// runs of lines at once instead of pushing one string per line.

/** No path on a diagonal yet (oldPos is never below -1). */
const SENT = -2;

/** The V trace, one flat Int32Array reused across cases in a process. */
let TR = null;
let TRCAP = 0;

/**
 * Initial trace entries: 2^25 covers an edit distance up to 5792, past
 * this generator's worst case (about 4500 over 160 drawn sets); beyond
 * that the trace doubles, so a larger distance still works.
 */
const TRACE_INIT_ENTRIES = 1 << 25;

/** Grow (or first allocate) the trace so it holds at least `need` entries. */
function getTrace(need) {
  if (need > TRCAP) {
    let nc = TRCAP || TRACE_INIT_ENTRIES;
    while (nc < need) nc *= 2;
    const nt = new Int32Array(nc);
    if (TR) nt.set(TR);
    TR = nt;
    TRCAP = nc;
  }
  return TR;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}

export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldT = input.old;
  const newT = input.new;
  if (oldT === newT) {
    const n = oldT === '' ? 0 : oldT.split('\n').length - (oldT.endsWith('\n') ? 1 : 0);
    return `makefun-diff/1 old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }

  // Lines, each with its "\n" (the last one without, when the text does not
  // end in one). A text's parts are its lines without their "\n"; a line's
  // id is its part's interned id shifted left one, with the low bit set
  // when the line is the bare last line, so equal parts with different
  // endings are different lines and equal lines are the same id.
  const pa = oldT.split('\n');
  const pb = newT.split('\n');
  const n = pa.length - (pa[pa.length - 1] === '' ? 1 : 0);
  const m = pb.length - (pb[pb.length - 1] === '' ? 1 : 0);
  const map = new Map();
  let nextId = 0;
  const ia = new Int32Array(n);
  const ib = new Int32Array(m);
  const lastA = pa.length - 1;
  const lastB = pb.length - 1;
  for (let i = 0; i < n; i++) {
    let id = map.get(pa[i]);
    if (id === undefined) { id = nextId++; map.set(pa[i], id); }
    ia[i] = (id << 1) | (i === lastA ? 1 : 0);
  }
  for (let i = 0; i < m; i++) {
    let id = map.get(pb[i]);
    if (id === undefined) { id = nextId++; map.set(pb[i], id); }
    ib[i] = (id << 1) | (i === lastB ? 1 : 0);
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && ia[prefix] === ib[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && ia[n - 1 - suffix] === ib[m - 1 - suffix]) suffix++;
  const N = n - prefix - suffix;
  const M = m - prefix - suffix;

  // The edit script's runs: [kind, count], kind 0 kept, 1 deleted, 2 inserted.
  const runs = [];
  if (prefix > 0) runs.push([0, prefix]);
  if (N > 0 || M > 0) myersRuns(ia.subarray(prefix, prefix + N), ib.subarray(prefix, prefix + M), N, M, runs);
  if (suffix > 0) runs.push([0, suffix]);

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let ri = 0; ri < runs.length; ri++) {
    const kind = runs[ri][0];
    const count = runs[ri][1];
    if (kind === 0) { o += count; p += count; continue; }
    let c = changes.length ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.d !== o || c.p + c.i !== p) { c = { o, p, d: 0, i: 0 }; changes.push(c); }
    if (kind === 1) { c.d += count; o += count; deleted += count; }
    else { c.i += count; p += count; inserted += count; }
  }

  // The hunks: change runs at most 2 * 3 kept lines apart share one.
  const hunks = [];
  for (let ci = 0; ci < changes.length; ci++) {
    const c = changes[ci];
    const h = hunks.length ? hunks[hunks.length - 1] : undefined;
    const prev = h ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.d) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  // One contiguous run of lines under one op, joined at once. The bare last
  // line of a text is written with a newline and followed by a "%" line.
  const pushRun = (op, parts, from, to, lastIdx) => {
    if (from >= to) return;
    const last = to - 1;
    if (last === lastIdx) {
      if (from < last) out.push(op + parts.slice(from, last).join('\n' + op) + '\n');
      out.push(op + parts[last] + '\n%\n');
    } else {
      out.push(op + parts.slice(from, to).join('\n' + op) + '\n');
    }
  };
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.d));
    const oldEnd = last.o + last.d + after;
    const newEnd = last.p + last.i + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      pushRun('=', pa, at, c.o, lastA);
      pushRun('-', pa, c.o, c.o + c.d, lastA);
      pushRun('+', pb, c.p, c.p + c.i, lastB);
      at = c.o + c.d;
    }
    pushRun('=', pa, at, oldEnd, lastA);
  }
  return out.join('');
}

/**
 * Myers's greedy search over the interned middle lines A (length N) and
 * B (length M), appending the edit script's runs to `runs`. The V trace is
 * kept in one flat array: row d starts at d*d and holds oldPos (the last
 * old line consumed, -1 for none) for each diagonal k in [-d, d] at index
 * k + d, or SENT where no path reaches. The forward pass follows the
 * reference exactly (deletion on ties, no move past either end, no edge
 * pruning, snakes followed to the end, first path to both ends wins), and
 * the backtrack walks the trace from that first reaching path, so the
 * script is the reference's own.
 */
function myersRuns(A, B, N, M, runs) {
  let tr = getTrace(TRACE_INIT_ENTRIES);

  // d = 0: the snake from the first lines.
  let x = -1;
  let y = -1;
  while (x + 1 < N && y + 1 < M && A[x + 1] === B[y + 1]) { x++; y++; }
  tr[0] = x;
  let D = -1;
  let kF = 0;
  if (x + 1 >= N && y + 1 >= M) { D = 0; kF = 0; }

  for (let d = 1; D < 0 && d <= N + M; d++) {
    const rowOff = d * d;
    const prevOff = (d - 1) * (d - 1);
    if (rowOff + 2 * d + 1 > TRCAP) tr = getTrace(rowOff + 2 * d + 1);

    // k = -d: insertion only, from the previous diagonal -d + 1.
    let idx = rowOff;
    let carry = tr[prevOff];
    if (carry !== SENT && carry + d < M) {
      const e = carry;
      let xx = e;
      const limX = (N - 1) < (M - d - 1) ? (N - 1) : (M - d - 1);
      while (xx < limX && A[xx + 1] === B[xx + 1 + d]) { xx++; }
      tr[idx] = xx;
      if (xx + 1 >= N && xx + d + 1 >= M) { D = d; kF = -d; break; }
    } else {
      tr[idx] = SENT;
    }

    // Middle diagonals: both candidates. The insertion value read for
    // this k is the deletion value of the next k + 2, so it is carried.
    let insIdx = prevOff + 2;
    let wIdx = rowOff + 2;
    for (let k = -d + 2; k <= d - 2; k += 2, insIdx += 2, wIdx += 2) {
      const rp = carry;
      const ap2 = tr[insIdx];
      carry = ap2;
      const byDel = (rp !== SENT && rp + 1 < N) ? rp + 1 : SENT;
      const byIns = (ap2 !== SENT && ap2 - k < M) ? ap2 : SENT;
      if (byDel === SENT && byIns === SENT) { tr[wIdx] = SENT; continue; }
      const e = byDel >= byIns ? byDel : byIns;
      let xx = e;
      const limX = (N - 1) < (M + k - 1) ? (N - 1) : (M + k - 1);
      while (xx < limX && A[xx + 1] === B[xx + 1 - k]) { xx++; }
      tr[wIdx] = xx;
      if (xx + 1 >= N && xx - k + 1 >= M) { D = d; kF = k; break; }
    }
    if (D >= 0) break;

    // k = d: deletion only, from the previous diagonal d - 1 (carried).
    idx = rowOff + 2 * d;
    const rp = carry;
    if (rp !== SENT && rp + 1 < N) {
      const e = rp + 1;
      let xx = e;
      const limX = (N - 1) < (M + d - 1) ? (N - 1) : (M + d - 1);
      while (xx < limX && A[xx + 1] === B[xx + 1 - d]) { xx++; }
      tr[idx] = xx;
      if (xx + 1 >= N && xx - d + 1 >= M) { D = d; kF = d; }
    } else {
      tr[idx] = SENT;
    }
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backtrack from the first path to reach both ends, collecting one edit
  // and the snake that follows it per step, then reverse and coalesce.
  const ops = [];
  let k = kF;
  for (let d = D; d >= 1; d--) {
    const rowOff = d * d;
    const prevOff = (d - 1) * (d - 1);
    const xEnd = tr[rowOff + k + d];
    let byDel = SENT;
    let byIns = SENT;
    if (k > -d) {
      const rp = tr[prevOff + (k - 1) + (d - 1)];
      if (rp !== SENT && rp + 1 < N) byDel = rp + 1;
    }
    if (k < d) {
      const ap = tr[prevOff + (k + 1) + (d - 1)];
      if (ap !== SENT && ap - k < M) byIns = ap;
    }
    const isDel = byDel >= byIns;
    const e = isDel ? byDel : byIns;
    const keep = xEnd - e;
    if (keep > 0) ops.push([0, keep]);
    if (isDel) { ops.push([1, 1]); k = k - 1; }
    else { ops.push([2, 1]); k = k + 1; }
  }
  const x0 = tr[0];
  if (x0 + 1 > 0) ops.push([0, x0 + 1]);
  ops.reverse();
  for (let i = 0; i < ops.length; i++) {
    const kind = ops[i][0];
    const count = ops[i][1];
    const last = runs.length ? runs[runs.length - 1] : undefined;
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
}
