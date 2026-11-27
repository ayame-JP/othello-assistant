/* UI + game state. Rules run on the main thread (instant); search runs in a worker. */
'use strict';
(function () {
  const E = window.OthelloEngine;
  const FULL = E.FULL;

  // ---- state -------------------------------------------------------------
  let black = 0n, white = 0n, turn = 'B';
  let lastMove = -1;
  let history = [];
  let mode = 'assist';           // 'assist' | 'play'
  let editing = false;
  let humanColor = 'B';          // in play mode
  let thinking = false;
  let strengthMs = 3000;
  let bestMarks = [];            // highlighted candidate indices

  // ---- worker ------------------------------------------------------------
  const worker = new Worker('worker.js');
  let onDone = null;
  worker.onmessage = (e) => {
    const d = e.data;
    if (d.type === 'progress') {
      setEngineInfo(`深さ ${d.depth} 読み中…`);
    } else if (d.type === 'done') {
      thinking = false;
      showThinking(false);
      if (onDone) { const cb = onDone; onDone = null; cb(d); }
    }
  };

  // ---- helpers -----------------------------------------------------------
  const bit = (i) => 1n << BigInt(i);
  function sideBoards() { return turn === 'B' ? [black, white] : [white, black]; }
  function setSide(nMover, nOpp) {
    if (turn === 'B') { black = nMover; white = nOpp; }
    else { white = nMover; black = nOpp; }
  }
  function legalForCurrent() { const [P, O] = sideBoards(); return E.genMoves(P, O); }
  function coord(i) { return "abcdefgh"[i & 7] + ((i >> 3) + 1); }
  function pushHistory() { history.push([black, white, turn, lastMove]); if (history.length > 200) history.shift(); }

  function reset(toInitial) {
    const b = E.initialBoard();
    black = toInitial === false ? 0n : b.black;
    white = toInitial === false ? 0n : b.white;
    turn = 'B'; lastMove = -1; history = []; bestMarks = [];
    worker.postMessage({ type: 'reset' });
    setEval(null);
    render();
  }

  // ---- play a move (returns false if illegal) ----------------------------
  function play(idx) {
    const [P, O] = sideBoards();
    if (!(E.genMoves(P, O) & bit(idx))) return false;
    pushHistory();
    const [nTo, nOpp] = E.applyMove(P, O, bit(idx)); // nOpp = mover's new discs, nTo = opponent's
    setSide(nOpp, nTo);
    lastMove = idx;
    turn = turn === 'B' ? 'W' : 'B';
    bestMarks = [];
    return true;
  }

  function passTurn() {
    pushHistory();
    turn = turn === 'B' ? 'W' : 'B';
    bestMarks = [];
  }

  function undo() {
    if (!history.length) return;
    [black, white, turn, lastMove] = history.pop();
    bestMarks = [];
    setEval(null);
    render();
  }

  function gameOver() {
    const [P, O] = sideBoards();
    return E.genMoves(P, O) === 0n && E.genMoves(O, P) === 0n;
  }

  // ---- rendering ---------------------------------------------------------
  const boardEl = document.getElementById('board');
  const cells = [];
  for (let i = 0; i < 64; i++) {
    const c = document.createElement('div');
    c.className = 'cell';
    c.dataset.i = i;
    const dot = document.createElement('div'); dot.className = 'dot'; dot.style.display = 'none';
    const st = document.createElement('div'); st.className = 'stone';
    c.appendChild(st); c.appendChild(dot);
    c.addEventListener('click', () => onCellTap(i));
    boardEl.appendChild(c); cells.push(c);
  }

  function render() {
    const legal = (!editing && !thinking) ? legalForCurrent() : 0n;
    for (let i = 0; i < 64; i++) {
      const c = cells[i];
      const b = (black >> BigInt(i)) & 1n;
      const w = (white >> BigInt(i)) & 1n;
      c.className = 'cell' + (b ? ' b' : w ? ' w' : '');
      if (editing) { c.classList.add('edit'); }
      const dot = c.querySelector('.dot');
      const isLegal = (legal >> BigInt(i)) & 1n;
      dot.style.display = isLegal ? 'block' : 'none';
      if (isLegal) c.classList.add('legal');
      if (i === lastMove) c.classList.add('last');
    }
    // candidate / best marks
    bestMarks.forEach((m, idx) => {
      const c = cells[m.idx];
      if (!c) return;
      if (idx === 0) c.classList.add('best');
      c.classList.add('cand');
      c.dataset.rank = (idx + 1);
    });
    // scores
    document.getElementById('blackCount').textContent = E.popcount(black);
    document.getElementById('whiteCount').textContent = E.popcount(white);
    const ti = document.getElementById('turnInfo');
    if (editing) ti.textContent = '編集モード（タップで石を切替）';
    else if (gameOver()) ti.textContent = '対局終了';
    else ti.textContent = (turn === 'B' ? '黒' : '白') + 'の手番'
      + (legal === 0n ? '（打てる手なし＝パス）' : '');
    document.getElementById('turnLabel').textContent = turn === 'B' ? '黒' : '白';
  }

  // ---- cell interaction --------------------------------------------------
  function onCellTap(i) {
    if (thinking) return;
    if (editing) {
      // cycle: empty -> black -> white -> empty
      const b = (black >> BigInt(i)) & 1n;
      const w = (white >> BigInt(i)) & 1n;
      black &= ~bit(i); white &= ~bit(i);
      if (!b && !w) black |= bit(i);
      else if (b) white |= bit(i);
      // (w -> empty already done)
      render();
      return;
    }
    if (gameOver()) return;
    if (mode === 'play' && turn !== humanColor) return; // not your turn
    if (play(i)) {
      setEval(null);
      render();
      afterMove();
    }
  }

  function afterMove() {
    if (gameOver()) { announceResult(); return; }
    // auto-pass if current side has no move but opponent does
    if (legalForCurrent() === 0n) {
      setEngineInfo((turn === 'B' ? '黒' : '白') + 'はパス');
      passTurn();
      render();
      if (gameOver()) { announceResult(); return; }
    }
    if (mode === 'play' && turn !== humanColor) {
      aiMove();
    }
  }

  function announceResult() {
    const b = E.popcount(black), w = E.popcount(white);
    const txt = b > w ? `黒の勝ち（${b} - ${w}）` : w > b ? `白の勝ち（${w} - ${b}）` : `引き分け（${b} - ${w}）`;
    setEvalText('🏁 ' + txt, true);
    render();
  }

  // ---- AI / analysis -----------------------------------------------------
  function requestSearch(purpose, cb) {
    if (thinking) return;
    const [P, O] = sideBoards();
    if (E.genMoves(P, O) === 0n) { cb && cb({ bestMove: -1, candidates: [] }); return; }
    thinking = true; showThinking(true); render();
    onDone = cb;
    worker.postMessage({ type: 'go', purpose, timeMs: strengthMs, P: P.toString(), O: O.toString() });
  }

  function aiMove() {
    const mover = turn; // perspective BEFORE the move flips the turn
    requestSearch('ai', (d) => {
      if (d.bestMove >= 0) { play(d.bestMove); }
      else { passTurn(); }
      setEvalFromResult(d, mover);
      render();
      afterMove();
    });
  }

  function showBest() {
    const mover = turn;
    requestSearch('hint', (d) => {
      markCandidates(d.candidates);
      setEvalFromResult(d, mover);
      renderCandidates(d.candidates, d.exact);
      render();
    });
  }

  function markCandidates(cands) {
    bestMarks = (cands || []).slice(0, 3).map((c) => ({ idx: c.idx }));
  }

  // ---- eval display ------------------------------------------------------
  function toBlackScore(score, mover) { return (mover || turn) === 'B' ? score : -score; }

  function setEval(result) {
    if (!result) { setEvalText('最善手を計算してください', false); setBar(0); return; }
  }
  function setEvalFromResult(d, mover) {
    if (d.bestMove < 0) { setEvalText('打てる手がありません（パス）', false); setBar(0); return; }
    const bs = toBlackScore(d.score, mover);
    if (d.exact && Math.abs(bs) >= 100000) {
      const dd = bs > 0 ? bs - 100000 : bs + 100000;
      const t = dd > 0 ? `黒 +${dd} 石で勝ち` : dd < 0 ? `白 +${-dd} 石で勝ち` : '引き分け';
      setEvalText(`確定（完全読み）： ${t}`, true);
      setBar(dd > 0 ? 1 : dd < 0 ? -1 : 0);
    } else {
      const adv = bs >= 0 ? '黒有利' : '白有利';
      setEvalText(`評価 ${bs >= 0 ? '+' : ''}${bs.toFixed(1)}（${adv}）`, false);
      setBar(Math.tanh(bs / 25));
    }
    setEngineInfo(`深さ ${d.depth}・${(d.nodes / 1000 | 0)}k局面・空き${d.empties}` + (d.exact ? '・確定' : ''));
  }
  function setBar(x) { // x in [-1,1], +1 = black
    const pct = 50 + 50 * Math.max(-1, Math.min(1, x));
    document.getElementById('evalFill').style.width = pct + '%';
  }
  function setEvalText(t, exact) {
    const el = document.getElementById('evalText');
    el.textContent = t; el.classList.toggle('exact', !!exact);
  }
  function setEngineInfo(t) { document.getElementById('engineInfo').textContent = t; }

  function renderCandidates(cands, exact) {
    const wrap = document.getElementById('candidates');
    wrap.innerHTML = '';
    (cands || []).slice(0, 5).forEach((c, i) => {
      const row = document.createElement('div');
      row.className = 'candrow' + (i === 0 ? ' top' : '');
      const sc = c.score;
      let scTxt, cls = '';
      if (Math.abs(sc) >= 100000) {
        const dd = sc > 0 ? sc - 100000 : sc + 100000;
        scTxt = (dd >= 0 ? '確定 +' : '確定 ') + dd + '石'; cls = dd >= 0 ? 'good' : 'bad';
      } else {
        scTxt = (sc >= 0 ? '+' : '') + sc.toFixed(1); cls = sc >= 0 ? 'good' : 'bad';
      }
      row.innerHTML = `<div class="rank">${i + 1}</div><div class="mv">${coord(c.idx)}</div>`
        + `<div class="sc ${cls}">${scTxt}</div>`;
      wrap.appendChild(row);
    });
  }

  function showThinking(on) {
    document.getElementById('thinking').classList.toggle('hidden', !on);
  }

  // ---- mode / controls ---------------------------------------------------
  function setMode(m) {
    mode = m; editing = false; bestMarks = [];
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.mode === m));
    document.getElementById('assistControls').classList.toggle('hidden', m !== 'assist');
    document.getElementById('playControls').classList.toggle('hidden', m !== 'play');
    document.getElementById('candidates').innerHTML = '';
    setEval(null);
    reset(true);
    if (m === 'play' && humanColor === 'W') aiMove();
  }

  document.querySelectorAll('.tab').forEach((t) =>
    t.addEventListener('click', () => setMode(t.dataset.mode)));

  // assist controls
  document.getElementById('btnBest').addEventListener('click', showBest);
  document.getElementById('btnPass').addEventListener('click', () => { if (!editing) { passTurn(); setEval(null); render(); } });
  document.getElementById('btnUndo').addEventListener('click', undo);
  document.getElementById('btnTurn').addEventListener('click', () => { turn = turn === 'B' ? 'W' : 'B'; bestMarks = []; setEval(null); render(); });
  document.getElementById('btnEdit').addEventListener('click', () => {
    editing = !editing;
    document.getElementById('btnEdit').textContent = editing ? '✓ 編集を終了' : '✎ 盤を編集';
    bestMarks = []; render();
  });
  document.getElementById('btnInit').addEventListener('click', () => { reset(true); });
  document.getElementById('btnClear').addEventListener('click', () => { reset(false); editing = true; document.getElementById('btnEdit').textContent = '✓ 編集を終了'; render(); });

  // play controls
  document.getElementById('btnNew').addEventListener('click', () => { reset(true); if (humanColor === 'W') aiMove(); });
  document.getElementById('btnHint').addEventListener('click', showBest);
  document.getElementById('btnPassP').addEventListener('click', () => { if (legalForCurrent() === 0n) { passTurn(); render(); afterMove(); } });
  document.getElementById('btnUndoP').addEventListener('click', () => { undo(); undo(); });
  document.querySelectorAll('.segbtn').forEach((b) =>
    b.addEventListener('click', () => {
      document.querySelectorAll('.segbtn').forEach((x) => x.classList.remove('active'));
      b.classList.add('active'); humanColor = b.dataset.color;
      reset(true); if (humanColor === 'W') aiMove();
    }));

  // strength
  const strengthEl = document.getElementById('strength');
  strengthEl.addEventListener('input', () => {
    strengthMs = +strengthEl.value;
    document.getElementById('strengthVal').textContent = (strengthMs / 1000).toFixed(1);
  });

  // ---- service worker ----------------------------------------------------
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }

  // ---- go ----------------------------------------------------------------
  reset(true);
  setEngineInfo('エンジン準備完了');
})();
