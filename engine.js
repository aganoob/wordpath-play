'use strict';
/* In-browser game engine: lemmatisation, ranks and hints over compressed tayga vectors.
   Exposes the same request/response shapes app.js uses. */
const Engine = (() => {
  let words, index, forms, RV, puzzles, hidden;
  let N = 0, D = 128;
  const profiles = new Map();

  const norm = (w) => w.toLowerCase().replace(/ё/g, 'е').trim();

  function fromB64(s) {
    const bin = atob(s.trim());
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  const vec = (i) => RV.subarray(i * D, (i + 1) * D);

  function dot(a, b) {
    let s = 0;
    for (let k = 0; k < D; k++) s += a[k] * b[k];
    return s;
  }

  // similarity of every word to target t: ascending copy + ids by closeness
  function profile(t) {
    let p = profiles.get(t);
    if (p) return p;
    const vt = vec(t);
    const sims = new Float32Array(N);
    for (let i = 0; i < N; i++) sims[i] = dot(vec(i), vt);
    sims[t] = -2;
    const asc = Float32Array.from(sims).sort();
    const order = Array.from({ length: N }, (_, i) => i).sort((a, b) => sims[b] - sims[a]);
    p = { sims, asc, order };
    profiles.set(t, p);
    return p;
  }

  function rank(g, t) {
    if (g === t) return 0;
    const { sims, asc } = profile(t);
    const s = sims[g];
    let lo = 0, hi = asc.length; // first index with asc[idx] > s
    while (lo < hi) { const mid = (lo + hi) >> 1; if (asc[mid] > s) hi = mid; else lo = mid + 1; }
    return asc.length - lo + 2; // Contexto scale: the answer is 1, the nearest other word 2
  }

  function lemmatize(raw) {
    const w = norm(raw);
    if (!/^[а-я-]{2,30}$/.test(w)) return null;
    if (index.has(w)) return index.get(w);
    if (forms.has(w)) return forms.get(w);
    return null;
  }

  function sameRoot(a, b) {
    let k = 0;
    while (k < a.length && k < b.length && a[k] === b[k]) k++;
    return k >= 3 && k / Math.min(a.length, b.length) >= 0.6;
  }

  function neighbours(p, r, c) {
    const out = [];
    for (const [dr, dc] of [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) { // diagonals too
      const rr = r + dr, cc = c + dc;
      if (rr >= 0 && cc >= 0 && rr < p.size && cc < p.size) out.push([rr, cc]);
    }
    return out;
  }

  async function load() {
    const inline = typeof window !== 'undefined' && window.WORDPATH_DATA; // standalone build
    const get = (f, kind) => inline
      ? Promise.resolve(kind === 'json' ? JSON.parse(inline[f]) : inline[f])
      : fetch('data/' + f).then((r) => { if (!r.ok) throw new Error(f + ': ' + r.status); return r[kind](); });
    const [w, v, f, meta] = await Promise.all([
      get('words.txt', 'text'), get('vecs.b64.txt', 'text'), get('forms.txt', 'text'), get('meta.json', 'json'),
    ]);
    words = w.split('\n');
    N = words.length;
    D = meta.dims;
    index = new Map(words.map((x, i) => [x, i]));
    hidden = new Set(meta.hidden || []);
    forms = new Map();
    f.split('\n').forEach((line, i) => {
      if (!line) return;
      for (const e of line.split(' ')) {
        const k = parseInt(e[0], 36);
        forms.set(words[i].slice(0, k) + e.slice(1), i);
      }
    });
    const codes = new Int8Array(fromB64(v).buffer);
    RV = new Float32Array(N * D);
    for (let i = 0; i < N; i++) {
      let n = 0;
      for (let k = 0; k < D; k++) { const x = codes[i * D + k] * meta.scale[k]; RV[i * D + k] = x; n += x * x; }
      n = Math.sqrt(n) || 1;
      for (let k = 0; k < D; k++) RV[i * D + k] /= n;
    }
    puzzles = new Map();
    for (const x of meta.puzzles) {
      const grid = [];
      for (let r = 0; r < x.size; r++) {
        grid.push([]);
        for (let c = 0; c < x.size; c++) {
          const k = r * x.size + c;
          grid[r].push((x.g[k] ^ (0x2f1b + 97 * k)) & 0xffff);
        }
      }
      puzzles.set(x.id, { ...x, grid });
    }
  }

  function call(path, body) {
    if (path === 'puzzles') return { ids: [...puzzles.keys()] };
    const m = path.match(/^puzzle\/(\d+)$/);
    if (m) {
      const p = puzzles.get(m[1]);
      if (!p) return { error: 'no such puzzle' };
      const [sr, sc] = p.start;
      return { id: p.id, size: p.size, start: p.start, finish: p.finish, startWord: words[p.grid[sr][sc]] };
    }
    const p = puzzles.get(String(body.id));
    if (!p) return { error: 'no such puzzle' };
    const opened = new Set((body.open || []).map((x) => x.join(',')));

    if (path === 'guess') {
      const g = lemmatize(body.word || '');
      if (g == null) return { error: 'unknown' };
      const [r, c] = body.active;
      const closed = neighbours(p, r, c).filter(([rr, cc]) => !opened.has(rr + ',' + cc));
      for (const [rr, cc] of closed) {
        if (p.grid[rr][cc] === g) return { lemma: words[g], match: { cell: [rr, cc], word: words[g] } };
      }
      return { lemma: words[g], results: closed.map(([rr, cc]) => ({ cell: [rr, cc], rank: rank(g, p.grid[rr][cc]) })) };
    }
    if (path === 'hint') {
      const [r, c] = body.cell;
      const t = p.grid[r][c];
      const best = Number(body.best) || 2000;
      const taken = new Set((body.guessed || []).map(norm));
      const inGrid = new Set(p.grid.flat()); // never hint any board word: open ones are useless, closed ones are answers
      const { order } = profile(t);
      const want = Math.max(0, Math.floor(best / 2) - 2); // order[i] has rank i + 2
      const idxs = [];
      for (let i = want; i >= 0; i--) idxs.push(i);
      for (let i = want + 1; i < order.length; i++) idxs.push(i);
      for (const i of idxs) {
        const w = words[order[i]];
        if (!hidden.has(order[i]) && !inGrid.has(order[i]) && !taken.has(w) && !sameRoot(w, words[t])) return { word: w };
      }
      return { error: 'no hint' };
    }
    if (path === 'reveal') return { grid: p.grid.map((row) => row.map((i) => words[i])) };
    return { error: 'not found' };
  }

  return { load, call };
})();
