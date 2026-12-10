'use strict';

/* ================= helpers ================= */
const $ = (s) => document.querySelector(s);
const key = (r, c) => r + ',' + c;
const unkey = (k) => k.split(',').map(Number);
const DIRS = { '1,0': '↑', '0,1': '→', '-1,0': '↓', '0,-1': '←', '1,1': '↗', '1,-1': '↖', '-1,1': '↘', '-1,-1': '↙' };
const RANK_MAX = 20000;

const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

async function api(path, body) {
  return Engine.call(path, body);
}

/* heat scale: rank -> colour, interpolated in log space (hot red .. cold blue) */
const STOPS = [
  [1, [229, 56, 59]],
  [4, [243, 114, 44]],
  [15, [248, 150, 30]],
  [50, [249, 199, 79]],
  [180, [168, 197, 218]],
  [700, [106, 155, 216]],
  [3000, [72, 96, 180]],
];
function heat(rank) {
  const x = Math.log(Math.max(1, rank));
  if (x <= Math.log(STOPS[0][0])) return STOPS[0][1];
  for (let i = 1; i < STOPS.length; i++) {
    const [r1, c1] = STOPS[i - 1], [r2, c2] = STOPS[i];
    const a = Math.log(r1), b = Math.log(r2);
    if (x <= b) {
      const t = (x - a) / (b - a);
      return c1.map((v, j) => Math.round(v + (c2[j] - v) * t));
    }
  }
  return STOPS[STOPS.length - 1][1];
}
const rgb = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;
const inkFor = (c) => (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2] > 165 ? '#1b1f27' : '#ffffff');
const closeness = (rank) => Math.max(0.04, 1 - Math.log(Math.max(1, rank)) / Math.log(RANK_MAX));

/* ================= state ================= */
let P = null;        // puzzle meta from server
let S = null;        // game state (persisted)
let ids = [];
let busy = false;

function fresh(p) {
  const k = key(...p.start);
  return {
    open: { [k]: p.startWord }, active: k,
    heat: {},            // cellKey -> {rank, word}
    guesses: [],         // {lemma, active, results:{cellKey:rank}, match?, hint?}
    attempts: 0, hints: 0, done: false, gaveUp: false, revealed: null, focus: null,
  };
}
const save = () => store.set('wordpath:ru4:' + P.id, S);

function closedNeighbours(k) {
  const [r, c] = unkey(k);
  const out = [];
  for (const d of Object.keys(DIRS)) {
    const [dr, dc] = unkey(d);
    const rr = r + dr, cc = c + dc;
    if (rr < 0 || cc < 0 || rr >= P.size || cc >= P.size) continue;
    if (!S.open[key(rr, cc)]) out.push(key(rr, cc));
  }
  return out;
}
const dirOf = (from, to) => {
  const [a, b] = unkey(from), [c, d] = unkey(to);
  return DIRS[key(c - a, d - b)] || '•';
};

/* ================= rendering ================= */
const board = $('#board');
let cellEls = {};

function layout() {
  const w = Math.min(document.querySelector('.app').clientWidth - 32, 448);
  const gap = 4;
  const cell = Math.floor((w - gap * (P.size - 1)) / P.size);
  document.documentElement.style.setProperty('--cell', cell + 'px');
  board.style.setProperty('--n', P.size);
  renderBoard();
}

function splitWord(w) {
  const mid = Math.ceil(w.length / 2);
  const vowels = 'аеёиоуыэюя';
  for (const d of [0, 1, -1, 2, -2]) {
    const i = mid + d;
    if (i > 2 && i < w.length - 1 && vowels.includes(w[i - 1]) && !vowels.includes(w[i])) return [w.slice(0, i) + '-', w.slice(i)];
  }
  return [w.slice(0, mid) + '-', w.slice(mid)];
}

function wordHTML(w) {
  const cell = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--cell')) || 48;
  const fit = (len) => (cell - 6) / (len * 0.6); // bold cyrillic ≈ 0.6em per letter
  let size = Math.min(cell * 0.27, fit(w.length));
  if (size >= cell * 0.175) return `<span class="word" style="font-size:${size}px">${w}</span>`;
  const [a, b] = splitWord(w);
  size = Math.min(cell * 0.26, fit(Math.max(a.length, b.length)));
  return `<span class="word" style="font-size:${size}px">${a}<br>${b}</span>`;
}

const FLAG = '<span class="flag"><svg viewBox="0 0 12 12"><path d="M3 11V1.5M3 2h6l-1.5 2L9 6H3" fill="#fff" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"/></svg></span>';

function renderBoard() {
  board.innerHTML = '';
  cellEls = {};
  const targets = new Set(S.done ? [] : closedNeighbours(S.active));
  const fk = key(...P.finish);
  for (let r = P.size - 1; r >= 0; r--) {
    for (let c = 0; c < P.size; c++) {
      const k = key(r, c);
      const el = document.createElement('button');
      el.className = 'cell';
      el.dataset.k = k;
      const openWord = S.open[k];
      const revealed = S.revealed && S.revealed[r][c];
      if (openWord) {
        el.classList.add('open');
        if (k === S.active && !S.done) el.classList.add('active');
        el.innerHTML = wordHTML(openWord);
      } else {
        const h = S.heat[k];
        if (h) {
          const col = heat(h.rank);
          el.style.background = rgb(col);
          el.style.color = inkFor(col);
        }
        if (revealed) el.innerHTML = wordHTML(revealed);
        else if (h) el.innerHTML = `<span class="rank">${h.rank}</span>`;
        if (targets.has(k)) el.classList.add('target');
        if (S.focus === k) el.classList.add('focus');
      }
      if (k === fk) { el.classList.add('finish'); el.insertAdjacentHTML('beforeend', FLAG); }
      el.setAttribute('aria-label', openWord || (S.heat[k] ? 'ранг ' + S.heat[k].rank : 'закрыто'));
      board.appendChild(el);
      cellEls[k] = el;
    }
  }
}

function renderStats() {
  $('#st-guesses').textContent = S.attempts;
  $('#st-open').textContent = Object.keys(S.open).length;
  $('#st-hints').textContent = S.hints;
  $('#puzzle-no').textContent = '#' + P.id;
}

function renderInfo() {
  const info = $('#info');
  if (S.done) {
    info.innerHTML = S.gaveUp ? 'Вы сдались. Слова открыты.' :
      `Дошли до финиша за <b style="color:var(--text)">${S.attempts}</b> попыток`;
    return;
  }
  info.classList.toggle('clearable', !!S.focus);
  if (S.focus) {
    const h = S.heat[S.focus];
    info.innerHTML = h
      ? `<span>${dirOf(S.active, S.focus)} лучшее:</span><span class="chip-word">${h.word}</span><span>— ${h.rank}</span><span class="x">✕</span>`
      : `<span>Цель: клетка ${dirOf(S.active, S.focus)} от</span><span class="chip-word">${S.open[S.active]}</span><span class="x">✕</span>`;
    return;
  }
  info.innerHTML = `<span>Активная клетка</span><span class="chip-word">${S.open[S.active]}</span>`;
}
function renderInput() {
  $('#input').placeholder = S.focus && !S.done ? `угадайте клетку ${dirOf(S.active, S.focus)}` : 'введите слово';
}

function chipHTML(rank, dir, dim, k) {
  const col = heat(rank);
  return `<span class="chip${dim ? ' dim' : ''}" data-k="${k}" style="background:${rgb(col)};color:${inkFor(col)}"><span class="dir">${dir}</span>${rank}</span>`;
}

// single: focus mode — show only the target cell's rank
function rowHTML(g, targets, single = false) {
  if (g.match) {
    return `<div class="row match"><span class="w">${g.lemma}<span class="tag">открыто${g.hint ? ' · подсказка' : ''}</span></span>
      <span class="chips"><span class="chip" style="background:var(--accent);color:var(--accent-ink)">${dirOf(g.active, g.match)} ✓</span></span></div>`;
  }
  const keys = single ? [S.focus] : targets.filter((k) => k in g.results);
  const best = rowBest(g, targets);
  const col = heat(best);
  const chips = keys.map((k) => chipHTML(g.results[k], dirOf(S.active, k), S.focus && S.focus !== k, k)).join('');
  return `<div class="row" data-lemma="${g.lemma}"><span class="bar" data-w="${closeness(best) * 100}" style="background:${rgb(col)};opacity:.28"></span>
    <span class="w">${g.lemma}${g.hint ? '<span class="tag">подсказка</span>' : g.auto ? '<span class="tag">слово клетки</span>' : ''}</span><span class="chips">${chips}</span></div>`;
}
function rowBest(g, targets) {
  if (S.focus) return S.focus in g.results ? g.results[S.focus] : Infinity;
  let best = Infinity;
  for (const k of targets) if (k in g.results) best = Math.min(best, g.results[k]);
  return best;
}

function animateBars(root) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    root.querySelectorAll('.bar').forEach((b) => { b.style.width = b.dataset.w + '%'; });
  }));
}

function renderLists(animateLast = false) {
  const last = $('#last'), hist = $('#history');
  const targets = S.done ? [] : closedNeighbours(S.active);
  const g = S.guesses[S.guesses.length - 1];
  last.innerHTML = g && (g.match || targets.some((k) => k in g.results)) ? rowHTML(g, targets) : '';
  if (animateLast && last.firstElementChild) last.firstElementChild.classList.add('enter');

  const forNbrs = S.guesses.filter((x) => !x.match && targets.some((k) => k in x.results));
  // focus mode is Contexto for one cell: only words that were actually scored against it
  const rows = S.focus ? forNbrs.filter((x) => S.focus in x.results) : forNbrs;
  rows.sort((a, b) => rowBest(a, targets) - rowBest(b, targets));
  const title = S.focus ? `Догадки для клетки ${dirOf(S.active, S.focus)} · ${rows.length}` : `Догадки для соседей · ${rows.length}`;
  const rest = forNbrs.length - rows.length;
  hist.innerHTML = (rows.length ? `<div class="history-title">${title}</div>` + rows.map((x) => rowHTML(x, targets, !!S.focus)).join('') : '')
    + (rest ? `<div class="history-rest">Ещё ${rest} — не для этой клетки</div>` : '');
  animateBars(last); animateBars(hist);
}

function renderAll() { renderBoard(); renderStats(); renderInfo(); renderInput(); renderLists(); }

/* ================= interactions ================= */
let toastTimer;
function toast(msg, ms = 1800) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
function shake() {
  const f = $('#form');
  f.classList.remove('shake'); void f.offsetWidth; f.classList.add('shake');
}

// Show the active cell's own word as if it had been typed (free, not counted as an attempt).
// One history entry per word. A repeat (typed again from another active cell, or the cell's own word)
// adds the cells it was not scored against yet and becomes the most recent entry.
const entryOf = (lemma) => S.guesses.find((g) => !g.match && g.lemma === lemma);
function toEnd(e) { S.guesses.splice(S.guesses.indexOf(e), 1); S.guesses.push(e); }
function record(lemma, list, flags = {}) {
  const results = {}, improved = [];
  for (const { cell, rank } of list) {
    const k = key(...cell);
    results[k] = rank;
    if (!S.heat[k] || rank < S.heat[k].rank) { S.heat[k] = { rank, word: lemma }; improved.push(k); }
  }
  const e = entryOf(lemma);
  if (e) { Object.assign(e.results, results); if (flags.hint) e.hint = true; toEnd(e); }
  else S.guesses.push({ lemma, active: S.active, results, ...flags });
  return improved;
}
// merge duplicates saved by older versions, keeping each word at its latest position
function dedupe(st) {
  const seen = new Map(), out = [];
  for (const g of st.guesses) {
    if (g.match) { out.push(g); continue; }
    const e = seen.get(g.lemma);
    if (!e) { const c = { ...g, results: { ...g.results } }; seen.set(g.lemma, c); out.push(c); continue; }
    Object.assign(e.results, g.results);
    e.hint = e.hint || g.hint; e.auto = e.auto || g.auto;
    out.splice(out.indexOf(e), 1); out.push(e);
  }
  st.guesses = out;
  return st;
}

// The active cell's own word counts as a free guess (not an attempt). Switching the active cell
// also brings that word's row up as the highlighted last row.
function probe() {
  if (S.done) return [];
  const w = S.open[S.active];
  const targets = closedNeighbours(S.active);
  if (!w || !targets.length) return [];
  const e = entryOf(w);
  if (e && targets.every((k) => k in e.results)) { toEnd(e); return []; }
  const res = Engine.call('guess', { id: P.id, word: w, active: unkey(S.active), open: Object.keys(S.open).map(unkey) });
  if (!res.results) return [];
  return record(res.lemma, res.results, e ? {} : { auto: true });
}
const bumpAll = (ks, delay = 0) => ks.forEach((k, i) => setTimeout(() => cellEls[k] && cellEls[k].classList.add('bump'), delay + i * 70));

async function guess(raw, hint = false) {
  raw = raw.trim().toLowerCase();
  if (!raw || busy || S.done) return;
  busy = true; $('#form').classList.add('busy');
  try {
    const res = await api('guess', { id: P.id, word: raw, active: unkey(S.active), open: Object.keys(S.open).map(unkey) });
    if (res.error) { shake(); toast(res.error === 'unknown' ? 'Не знаю такого слова' : 'Ошибка: ' + res.error); return; }
    $('#input').value = '';

    if (res.match) {
      const k = key(...res.match.cell);
      S.attempts++; if (hint) S.hints++;
      S.guesses.push({ lemma: res.lemma, active: S.active, match: k, hint });
      S.open[k] = res.match.word;
      delete S.heat[k];
      S.active = k; S.focus = null;
      if (k === key(...P.finish)) S.done = true;
      const probed = probe();
      save();
      renderAll();
      cellEls[k].classList.add('flip');
      bumpAll(probed, 350);
      if (S.done) { hideTip(); setTimeout(win, 700); }
      else { toast('Открыто: ' + res.match.word); ageTip(); tip('open'); }
      return;
    }

    const targets = res.results.map((x) => key(...x.cell));
    const prev = entryOf(res.lemma);
    if (prev && targets.every((k) => k in prev.results)) {   // nothing new to learn: not an attempt
      toast('Уже было: ' + res.lemma);
      const row = [...document.querySelectorAll('#history .row')].find((r) => r.dataset.lemma === res.lemma);
      if (row) { row.classList.remove('flash'); void row.offsetWidth; row.classList.add('flash'); row.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
      return;
    }
    S.attempts++; if (hint) S.hints++;
    const improved = record(res.lemma, res.results, hint ? { hint: true } : {});
    save();
    renderBoard(); renderStats(); renderInfo(); renderInput(); renderLists(true);
    bumpAll(improved);
    ageTip(); tip('rank');
  } catch (e) {
    toast('Что-то пошло не так');
  } finally {
    busy = false; $('#form').classList.remove('busy');
  }
}

async function hint() {
  if (S.done || busy) return;
  const targets = closedNeighbours(S.active);
  if (!targets.length) return toast('Выберите другую открытую клетку');
  let cell = S.focus && targets.includes(S.focus) ? S.focus : null;
  if (!cell) {
    const heated = targets.filter((k) => S.heat[k]).sort((a, b) => S.heat[a].rank - S.heat[b].rank);
    cell = heated[0] || targets[Math.floor(Math.random() * targets.length)];
  }
  const best = S.heat[cell] ? S.heat[cell].rank : 1000;
  const res = await api('hint', { id: P.id, cell: unkey(cell), best, guessed: S.guesses.map((g) => g.lemma) });
  if (res.word) { await guess(res.word, true); tip('hint'); }
}

const isNbr = (a, b) => { const [r1, c1] = unkey(a), [r2, c2] = unkey(b); return a !== b && Math.abs(r1 - r2) <= 1 && Math.abs(c1 - c2) <= 1; };

function setFocus(k) {
  S.focus = k; save();
  renderBoard(); renderInfo(); renderInput(); renderLists();
  if (k) tip('focus');
}

// make open cell `a` active (its word is probed for free); keep target `focus` if still adjacent
function activate(a, focus) {
  S.active = a;
  S.focus = focus && !S.open[focus] && isNbr(a, focus) ? focus : null;
  const probed = probe();
  save();
  renderAll();
  cellEls[a].classList.add('bump');
  bumpAll(probed, 150);
}

board.addEventListener('click', (e) => {
  const el = e.target.closest('.cell');
  if (!el || S.done) return;
  const k = el.dataset.k;
  if (S.open[k]) {                                   // open cell: active one clears target, other becomes active
    if (k === S.active) { if (S.focus) setFocus(null); return; }
    activate(k, S.focus);
    return;
  }
  if (isNbr(S.active, k)) { setFocus(S.focus === k ? null : k); return; }  // neighbour: toggle target
  // farther closed cell: jump to the most recently opened cell next to it
  const from = Object.keys(S.open).filter((o) => isNbr(o, k)).pop();
  if (from) { activate(from, k); return; }
  el.classList.remove('shake'); void el.offsetWidth; el.classList.add('shake');
  toast(k === key(...P.finish) ? 'До финиша нужно добраться' : 'Сначала откройте клетку рядом');
});

// chips in the guess list pick their cell as the target; the info line clears it
for (const id of ['#last', '#history']) {
  $(id).addEventListener('click', (e) => {
    const chip = e.target.closest('.chip[data-k]');
    if (chip && !S.done && !S.open[chip.dataset.k]) setFocus(S.focus === chip.dataset.k ? null : chip.dataset.k);
  });
}
$('#info').addEventListener('click', () => { if (S.focus && !S.done) setFocus(null); });

$('#form').addEventListener('submit', (e) => { e.preventDefault(); guess($('#input').value); });
$('#btn-hint').addEventListener('click', hint);

/* ================= modals ================= */
function modal(html) {
  $('#modal-body').innerHTML = html;
  $('#modal').hidden = false;
}
function closeModal() { $('#modal').hidden = true; }
$('#modal').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeModal(); });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('#modal').hidden) closeModal(); else closeRules();
});

const LEGEND = [1500, 300, 80, 20, 5, 1];   // read left to right: far (cold) -> close (hot)
function legendHTML() {
  return '<div class="legend">' + LEGEND.map((r) => {
    const c = heat(r); return `<span style="background:${rgb(c)};color:${inkFor(c)}">${r}</span>`;
  }).join('') + '</div><div class="legend-ends"><span>дальше</span><span>ближе</span></div>';
}

/* ================= rules sheet: non-blocking, the board stays visible and playable ================= */
function rulesHTML() {
  return `<section id="r-goal"><h3>Цель</h3>
      <p>В каждой клетке спрятано существительное. Соседние слова близки по смыслу, по диагонали — слабее, чем по стороне. Пройдите от левого нижнего угла до флажка <b>справа сверху</b>.</p></section>
    <section id="r-move"><h3>Ход</h3>
      <p>Вводите слово — оно сравнивается со всеми закрытыми соседями <b>активной</b> клетки (она выделена цветом). Угадали — клетка открывается и становится активной. Слово самой активной клетки проверяется бесплатно.</p></section>
    <section id="r-numbers"><h3>Числа и цвета</h3>
      <p>Число — место вашего слова среди 20&nbsp;000 существительных по близости к спрятанному: 1 — само слово, 2 — ближайшее к нему. На клетке — лучшее из ваших.</p>
      ${legendHTML()}</section>
    <section id="r-taps"><h3>Нажатия на поле</h3>
      <ul>
        <li><b>Закрытая клетка рядом</b> — цель: в списке остаются только догадки для неё. Ещё раз — снять.</li>
        <li><b>Открытая клетка</b> — сделать её активной и ходить от неё.</li>
        <li><b>Дальняя закрытая</b> — перейти к открытой клетке рядом с ней.</li>
      </ul></section>
    <section id="r-hint"><h3>Подсказка</h3>
      <p>Лампочка у поля ввода вводит за вас слово примерно вдвое ближе вашего лучшего — для цели или самой тёплой клетки. Считается попыткой.</p></section>`;
}

const coarse = () => matchMedia('(pointer: coarse)').matches;
const sidePanel = () => matchMedia('(min-width: 900px)').matches; // wide screens: static side panel, no dragging
const sheet = $('#sheet'), sheetScroll = $('#sheet-body'), sheetDim = $('#sheet-dim');
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

// iOS-style detents. The sheet spans from 44px below the top to the bottom; detents are translateY in % of its
// own height, so nothing depends on innerHeight (inside the Claude iOS app the artifact frame reports odd sizes).
const HALF = 0.5;                                     // half: half of the sheet visible, about half the screen
const DETENT_Y = { full: '0px', half: HALF * 100 + '%', closed: 'calc(100% + 30px)' };
let detent = 'closed', hideTimer;
const sheetH = () => sheet.offsetHeight || 1;
const detentPx = (name) => (name === 'full' ? 0 : name === 'half' ? sheetH() * HALF : sheetH() + 30);
function setDim(k) {
  sheetDim.hidden = k <= 0;
  sheetDim.style.opacity = clamp(k, 0, 1) * 0.4;
}
function setY(y, animate) {           // y: px number while dragging, or a detent's CSS length
  sheet.classList.toggle('dragging', !animate);
  sheet.style.setProperty('--y', typeof y === 'number' ? y + 'px' : y);
}
function snapTo(name, animate = true) {
  detent = name;
  sheet.classList.toggle('full', name === 'full');
  setY(DETENT_Y[name], animate);
  setDim(name === 'full' ? 1 : 0);    // dim only behind the raised sheet, like iOS
  clearTimeout(hideTimer);
  if (name === 'closed') hideTimer = setTimeout(() => { if (detent === 'closed') sheet.hidden = true; }, animate ? 450 : 0);
}

function openRules(section) {
  if (!sheet.dataset.built) { sheetScroll.innerHTML = rulesHTML(); sheet.dataset.built = '1'; }
  const wasHidden = sheet.hidden, wasOpen = !wasHidden && detent !== 'closed';
  clearTimeout(hideTimer);
  sheet.hidden = false;
  $('#btn-rules').setAttribute('aria-expanded', 'true');
  if (sidePanel()) { detent = 'half'; document.body.classList.add('sheet-open'); }
  else if (!wasOpen) {
    if (wasHidden) { setY(DETENT_Y.closed, false); void sheet.offsetWidth; } // start below the screen
    snapTo('half');                                                          // (or turn back mid-slide)
  }
  const el = section && $('#r-' + section);
  if (el) {
    sheetScroll.scrollTop = el.offsetTop - 8;
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
  }
}
function closeRules() {
  document.body.classList.remove('sheet-open');
  $('#btn-rules').setAttribute('aria-expanded', 'false');
  if (sheet.hidden) return;
  if (sidePanel()) { detent = 'closed'; sheet.hidden = true; return; }
  snapTo('closed');
}
$('#sheet-x').addEventListener('click', closeRules);
sheetDim.addEventListener('click', closeRules);

/* dragging: the grip/header always moves the sheet; the text moves it until the sheet is fully raised,
   then it scrolls, and a pull-down from the top of the text moves the sheet again */
let drag = null;
function dragStart(y, fromHead) {
  if (sidePanel() || sheet.hidden || detent === 'closed') return;   // not while it slides away
  drag = { y0: y, start: detentPx(detent), y: detentPx(detent), fromHead, mode: null, lastY: y, lastT: performance.now(), v: 0 };
}
function dragMove(y, e) {
  if (!drag) return;
  const now = performance.now();
  if (!drag.mode) {
    if (y === drag.y0) return;   // decide on the first move, before the browser commits to a native scroll
    const scrolls = detent === 'full' && !drag.fromHead && (y < drag.y0 || sheetScroll.scrollTop > 0);
    drag.mode = scrolls ? 'scroll' : 'sheet';
  }
  if (drag.mode === 'scroll') {
    // text reached its top while pulling down: hand the gesture over to the sheet
    if (sheetScroll.scrollTop <= 0 && y > drag.lastY) { drag.mode = 'sheet'; drag.y0 = y; drag.start = drag.y; }
    else { drag.lastY = y; drag.lastT = now; return; }
  }
  if (e.cancelable) e.preventDefault();
  let ny = drag.start + (y - drag.y0);
  if (ny < 0) ny = -Math.pow(-ny, 0.7);   // rubber band above the top detent
  drag.y = ny;
  setY(ny, false);
  setDim(1 - ny / detentPx('half'));
  const dt = Math.max(1, now - drag.lastT);
  drag.v = 0.7 * ((y - drag.lastY) / dt) + 0.3 * drag.v;
  drag.lastY = y; drag.lastT = now;
}
function dragEnd() {
  const d = drag; drag = null;
  if (!d || d.mode !== 'sheet') return;
  const proj = d.y + d.v * 200;           // a flick carries the sheet further
  const name = ['full', 'half', 'closed'].reduce((a, b) => (Math.abs(detentPx(b) - proj) < Math.abs(detentPx(a) - proj) ? b : a));
  if (name === 'closed') closeRules(); else snapTo(name);
}
sheet.addEventListener('touchstart', (e) => dragStart(e.touches[0].clientY, !!e.target.closest('.sheet-head')), { passive: true });
sheet.addEventListener('touchmove', (e) => dragMove(e.touches[0].clientY, e), { passive: false });
sheet.addEventListener('touchend', dragEnd);
sheet.addEventListener('touchcancel', dragEnd);
// mouse: drag by the header; wheel over the half-open sheet raises it first
$('#sheet-head').addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'mouse' || e.target.closest('button')) return;
  dragStart(e.clientY, true);
  const mv = (ev) => dragMove(ev.clientY, ev);
  const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); dragEnd(); };
  addEventListener('pointermove', mv); addEventListener('pointerup', up);
});
sheet.addEventListener('wheel', (e) => {
  if (sidePanel() || detent !== 'half') return;
  if (e.deltaY > 0) { e.preventDefault(); snapTo('full'); }
}, { passive: false });
// on phones the keyboard would push a fixed sheet over everything
$('#input').addEventListener('focus', () => { if (coarse()) closeRules(); });

/* ================= scale strip under the board ================= */
function renderScale() {
  const s = $('#scale');
  s.innerHTML = '<span class="end">дальше</span>' + LEGEND.map((r) => {
    const c = heat(r); return `<span class="sw" style="background:${rgb(c)};color:${inkFor(c)}">${r}</span>`;
  }).join('') + '<span class="end">ближе</span><span class="q">?</span>';
  s.hidden = false;
}
$('#scale').addEventListener('click', () => openRules('numbers'));

/* ================= one-time tips at the moment they matter ================= */
const TIPS = {
  rank: { text: 'Число — место вашего слова среди 20 000 существительных по близости к слову в клетке. Чем меньше и теплее, тем ближе.', more: 'numbers' },
  open: { text: 'Клетка открыта и стала активной — теперь угадывайте её соседей. Нажмите на любую открытую клетку, чтобы снова ходить от неё.', more: 'taps' },
  focus: { text: 'Это цель: в списке остались только догадки для неё. Нажмите на клетку ещё раз, чтобы снять.', more: 'taps' },
  hint: { text: 'Подсказка вводит слово примерно вдвое ближе вашего лучшего. Она считается попыткой.', more: 'hint' },
};
const tipsSeen = new Set(store.get('wordpath:tips') || []);
let tipAt = 0;
function tip(id) {
  if (tipsSeen.has(id) || !TIPS[id]) return;
  tipsSeen.add(id); store.set('wordpath:tips', [...tipsSeen]);
  const t = $('#tip');
  t.innerHTML = `<span class="tip-text">${TIPS[id].text}</span>
    <span class="tip-actions"><button type="button" data-more="${TIPS[id].more}">Правила</button><button type="button" data-x aria-label="Понятно">Понятно</button></span>`;
  t.hidden = false;
  t.classList.remove('enter'); void t.offsetWidth; t.classList.add('enter');
  tipAt = S.attempts;
}
const hideTip = () => { $('#tip').hidden = true; };
$('#tip').addEventListener('click', (e) => {
  const more = e.target.closest('[data-more]');
  if (more) { openRules(more.dataset.more); hideTip(); }
  else if (e.target.closest('[data-x]')) hideTip();
});
// a tip nobody closed goes away on its own after a few moves
const ageTip = () => { if (!$('#tip').hidden && S.attempts - tipAt >= 3) hideTip(); };

function menu() {
  const buttons = ids.map((id) => {
    const st = store.get('wordpath:ru4:' + id);
    const cls = [id === P.id ? 'cur' : '', st && st.done ? 'done' : ''].join(' ');
    return `<button class="${cls}" data-p="${id}">${id}${st && st.done && !st.gaveUp ? ' ✓' : ''}</button>`;
  }).join('');
  modal(`<h2>Пазлы</h2><div class="menu-list">${buttons}</div>
    <button class="btn ghost" id="m-restart">Начать этот заново</button>
    ${S.done ? '' : '<button class="btn danger" id="m-giveup">Сдаться и показать слова</button>'}`);
  $('#modal-body').querySelectorAll('[data-p]').forEach((b) => b.addEventListener('click', () => { closeModal(); load(b.dataset.p); }));
  $('#m-restart').addEventListener('click', () => { store.del('wordpath:ru4:' + P.id); closeModal(); load(P.id); });
  const gu = $('#m-giveup');
  if (gu) gu.addEventListener('click', giveUp);
}

async function giveUp() {
  const res = await api('reveal', { id: P.id });
  S.revealed = res.grid; S.done = true; S.gaveUp = true; save();
  closeModal(); renderAll();
}

function shareText() {
  const rows = [];
  for (let r = P.size - 1; r >= 0; r--) {
    let line = '';
    for (let c = 0; c < P.size; c++) {
      const k = key(r, c);
      if (S.open[k]) line += '🟪';
      else if (S.heat[k]) { const x = S.heat[k].rank; line += x <= 10 ? '🟥' : x <= 50 ? '🟧' : x <= 300 ? '🟨' : '🟦'; }
      else line += '⬜';
    }
    rows.push(line);
  }
  return `wordpath #${P.id} — ${S.attempts} попыток${S.hints ? `, ${S.hints} подск.` : ''}\n${rows.join('\n')}`;
}

function win() {
  // wave across the opened path
  Object.keys(S.open).sort((a, b) => { const [r1, c1] = unkey(a), [r2, c2] = unkey(b); return (r1 + c1) - (r2 + c2); })
    .forEach((k, i) => setTimeout(() => { const el = cellEls[k]; if (el) { el.classList.remove('wave', 'bump', 'flip'); void el.offsetWidth; el.classList.add('wave'); } }, i * 45));
  setTimeout(() => {
    const text = shareText();
    modal(`<div class="win-big">${S.attempts}</div>
      <div class="win-sub">попыток до финиша · открыто ${Object.keys(S.open).length} клеток${S.hints ? ` · подсказок ${S.hints}` : ''}</div>
      <div class="share-grid">${text.split('\n').slice(1).join('<br>')}</div>
      <button class="btn" id="m-share">Поделиться</button>
      <button class="btn ghost" id="m-next">Следующий пазл</button>`);
    $('#m-share').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(text); toast('Скопировано'); }
      catch {
        try { await navigator.share({ text }); } catch { toast('Не получилось скопировать'); }
      }
    });
    $('#m-next').addEventListener('click', () => {
      const i = ids.indexOf(P.id); closeModal(); load(ids[(i + 1) % ids.length]);
    });
  }, 900);
}

$('#btn-rules').addEventListener('click', () => (detent === 'closed' ? openRules() : closeRules()));
$('#btn-menu').addEventListener('click', menu);

/* ================= boot ================= */
async function load(id) {
  P = await api('puzzle/' + id);
  const saved = store.get('wordpath:ru4:' + id);
  S = saved ? dedupe(saved) : fresh(P);
  probe(); save();
  try { history.replaceState(null, '', '#p' + id); } catch {}
  layout();
  renderStats(); renderInfo(); renderInput(); renderLists();
  if (!matchMedia('(pointer: coarse)').matches) $('#input').focus();
}

(async function boot() {
  $('#info').textContent = 'Загружаю словарь…';
  try {
    await Engine.load();
    ids = (await api('puzzles')).ids;
  } catch (e) {
    $('#info').textContent = 'Не удалось загрузить словарь. Обновите страницу.';
    return;
  }
  const want = (location.hash.match(/^#p(\d+)$/) || [])[1];
  await load(ids.includes(want) ? want : ids[0]);
  renderScale();
  if (!store.get('wordpath:seen-rules')) { store.set('wordpath:seen-rules', 1); openRules(); }
  let rt; addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(layout, 120); });
})();
