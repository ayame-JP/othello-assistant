/*
 * Othello (Reversi) engine — bitboard, iterative-deepening negamax with
 * alpha-beta, transposition table, move ordering, and exact endgame solving.
 *
 * Board bit layout: bit i (0..63) == square (row = i>>3, col = i&7),
 * row 0 = top, col 0 = left.  a1 = top-left = index 0, h8 = bottom-right = 63.
 *
 * Works both in a Web Worker (via importScripts) and in Node (module.exports).
 */
'use strict';

(function (root) {
  const FULL = (1n << 64n) - 1n;
  const FILE_A = 0x0101010101010101n; // col 0
  const FILE_H = 0x8080808080808080n; // col 7
  const NOT_A = FULL ^ FILE_A;
  const NOT_H = FULL ^ FILE_H;
  const CORNERS = (1n << 0n) | (1n << 7n) | (1n << 56n) | (1n << 63n);

  // Directional shifts (return the set of squares reached by moving one step).
  const shE  = (x) => (x << 1n) & NOT_A;
  const shW  = (x) => (x >> 1n) & NOT_H;
  const shN  = (x) => (x >> 8n);
  const shS  = (x) => (x << 8n) & FULL;
  const shNE = (x) => (x >> 7n) & NOT_A;
  const shNW = (x) => (x >> 9n) & NOT_H;
  const shSE = (x) => (x << 9n) & NOT_A;
  const shSW = (x) => (x << 7n) & NOT_H;
  const DIRS = [shE, shW, shN, shS, shNE, shNW, shSE, shSW];

  // ---- bit helpers -------------------------------------------------------
  function pc32(v) {
    v = v - ((v >>> 1) & 0x55555555);
    v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
    v = (v + (v >>> 4)) & 0x0f0f0f0f;
    return (Math.imul(v, 0x01010101) >>> 24) & 0x7f;
  }
  function popcount(x) {
    const lo = Number(x & 0xffffffffn);
    const hi = Number((x >> 32n) & 0xffffffffn);
    return pc32(lo) + pc32(hi);
  }
  function idxOfSingle(b) {
    const lo = Number(b & 0xffffffffn);
    if (lo !== 0) return 31 - Math.clz32(lo);
    const hi = Number((b >> 32n) & 0xffffffffn);
    return 63 - Math.clz32(hi);
  }
  function listBits(x) {
    const out = [];
    while (x) {
      const b = x & -x;
      out.push(idxOfSingle(b));
      x ^= b;
    }
    return out;
  }

  // ---- core rules --------------------------------------------------------
  // Legal move squares for the side to move (P), given opponent (O).
  function genMoves(P, O) {
    const empty = (~(P | O)) & FULL;
    let mv = 0n;
    for (let d = 0; d < 8; d++) {
      const sh = DIRS[d];
      let t = sh(P) & O;
      t |= sh(t) & O;
      t |= sh(t) & O;
      t |= sh(t) & O;
      t |= sh(t) & O;
      t |= sh(t) & O;
      mv |= sh(t) & empty;
    }
    return mv;
  }

  // Apply move bit m for side P. Returns [nextToMove, nextOpponent]
  // (i.e. the board from the OPPONENT's perspective, ready for negamax).
  function applyMove(P, O, m) {
    let flips = 0n;
    for (let d = 0; d < 8; d++) {
      const sh = DIRS[d];
      let cap = sh(m) & O;
      cap |= sh(cap) & O;
      cap |= sh(cap) & O;
      cap |= sh(cap) & O;
      cap |= sh(cap) & O;
      cap |= sh(cap) & O;
      if (sh(cap) & P) flips |= cap;
    }
    const nP = P | m | flips;
    const nO = O & ~flips;
    return [nO, nP]; // swap: opponent moves next
  }

  // ---- evaluation --------------------------------------------------------
  // Corner-closeness (X / C squares) adjacent to each still-empty corner.
  const CORNER_GROUPS = [
    { corner: 0n, sq: [1n, 8n, 9n] },     // a1 -> b1,a2,b2
    { corner: 7n, sq: [6n, 15n, 14n] },   // h1 -> g1,h2,g2
    { corner: 56n, sq: [48n, 57n, 49n] }, // a8 -> a7,b8,b7
    { corner: 63n, sq: [55n, 62n, 54n] }, // h8 -> h7,g8,g7
  ].map((g) => ({
    cornerBit: 1n << g.corner,
    mask: g.sq.reduce((a, b) => a | (1n << b), 0n),
  }));

  function frontier(discs, empty) {
    let adj = 0n;
    for (let d = 0; d < 8; d++) adj |= DIRS[d](empty);
    return discs & adj;
  }

  // Heuristic score from P's perspective (clamped to +/-9000 so a proven
  // endgame result always dominates a heuristic estimate).
  function heuristic(P, O) {
    const occ = P | O;
    const empty = (~occ) & FULL;

    // corners
    const pc = popcount(P & CORNERS);
    const oc = popcount(O & CORNERS);
    const cornerScore = 25 * (pc - oc);

    // corner closeness (bad to sit on X/C squares beside an empty corner)
    let pClose = 0, oClose = 0;
    for (let i = 0; i < 4; i++) {
      const g = CORNER_GROUPS[i];
      if ((occ & g.cornerBit) === 0n) {
        pClose += popcount(P & g.mask);
        oClose += popcount(O & g.mask);
      }
    }
    const closeScore = -12.5 * (pClose - oClose);

    // mobility
    const pm = popcount(genMoves(P, O));
    const om = popcount(genMoves(O, P));
    let mob = 0;
    if (pm + om !== 0) mob = (100 * (pm - om)) / (pm + om);

    // frontier discs (fewer of your own touching empties is better)
    const pf = popcount(frontier(P, empty));
    const of = popcount(frontier(O, empty));
    let fr = 0;
    if (pf + of !== 0) fr = (-100 * (pf - of)) / (pf + of);

    // coin parity
    const pd = popcount(P);
    const od = popcount(O);
    let parity = 0;
    if (pd + od !== 0) parity = (100 * (pd - od)) / (pd + od);

    const score =
      801.724 * cornerScore +
      382.026 * closeScore +
      78.922 * mob +
      74.396 * fr +
      10 * parity;

    const scaled = score / 100; // keep well inside +/-9000
    if (scaled > 9000) return 9000;
    if (scaled < -9000) return -9000;
    return scaled;
  }

  // Exact game-over score (disc differential), scaled above heuristic range.
  function finalScore(P, O) {
    const d = popcount(P) - popcount(O);
    if (d > 0) return 100000 + d;
    if (d < 0) return -100000 + d;
    return 0;
  }

  // ---- search ------------------------------------------------------------
  const now =
    typeof performance !== 'undefined' && performance.now
      ? () => performance.now()
      : () => Date.now();

  function makeSearcher() {
    const TT = new Map(); // key(BigInt) -> {depth, score, flag, move}
    let nodes = 0;
    let deadline = 0;
    let stopped = false;

    function key(P, O) {
      return (P << 64n) | O;
    }

    // Order moves: TT move first, corners next, then fewest opponent replies.
    function orderedMoves(P, O, ttMove) {
      const list = listBits(genMoves(P, O));
      const scored = list.map((idx) => {
        const m = 1n << BigInt(idx);
        let s = 0;
        if (ttMove !== -1 && idx === ttMove) s += 1e9;
        if (m & CORNERS) s += 1e6;
        const [cP, cO] = applyMove(P, O, m); // cP = opponent to move
        s -= popcount(genMoves(cP, cO)); // fewer opponent moves == better
        return { idx, m, s };
      });
      scored.sort((a, b) => b.s - a.s);
      return scored;
    }

    function negamax(P, O, depth, alpha, beta) {
      if (stopped) return 0;
      if ((++nodes & 2047) === 0 && now() > deadline) {
        stopped = true;
        return 0;
      }

      const mv = genMoves(P, O);
      if (mv === 0n) {
        // no move: pass, or game over if opponent also stuck
        if (genMoves(O, P) === 0n) return finalScore(P, O);
        return -negamax(O, P, depth, -beta, -alpha);
      }
      if (depth <= 0) return heuristic(P, O);

      const k = key(P, O);
      const tt = TT.get(k);
      let ttMove = -1;
      if (tt) {
        ttMove = tt.move;
        if (tt.depth >= depth) {
          if (tt.flag === 0) return tt.score; // exact
          if (tt.flag === 1 && tt.score > alpha) alpha = tt.score; // lower
          else if (tt.flag === 2 && tt.score < beta) beta = tt.score; // upper
          if (alpha >= beta) return tt.score;
        }
      }

      const moves = orderedMoves(P, O, ttMove);
      const origAlpha = alpha;
      let best = -Infinity;
      let bestMove = moves[0].idx;

      for (let i = 0; i < moves.length; i++) {
        const { idx, m } = moves[i];
        const [cP, cO] = applyMove(P, O, m);
        const score = -negamax(cP, cO, depth - 1, -beta, -alpha);
        if (stopped) return 0;
        if (score > best) {
          best = score;
          bestMove = idx;
        }
        if (score > alpha) alpha = score;
        if (alpha >= beta) break;
      }

      let flag = 0;
      if (best <= origAlpha) flag = 2; // upper bound
      else if (best >= beta) flag = 1; // lower bound
      if (!tt || tt.depth <= depth) {
        TT.set(k, { depth, score: best, flag, move: bestMove });
      }
      return best;
    }

    // Root search for one depth; returns sorted candidate list.
    function searchRoot(P, O, depth) {
      const tt = TT.get(key(P, O));
      const ttMove = tt ? tt.move : -1;
      const moves = orderedMoves(P, O, ttMove);
      let alpha = -Infinity;
      const beta = Infinity;
      const results = [];
      for (let i = 0; i < moves.length; i++) {
        const { idx, m } = moves[i];
        const [cP, cO] = applyMove(P, O, m);
        const score = -negamax(cP, cO, depth - 1, -beta, -alpha);
        if (stopped) break;
        results.push({ idx, score });
        if (score > alpha) alpha = score;
      }
      results.sort((a, b) => b.score - a.score);
      return results;
    }

    // Public: iterative deepening within a time budget.
    // onProgress({depth, best, score, candidates}) called after each depth.
    function analyze(P, O, opts) {
      opts = opts || {};
      const timeMs = opts.timeMs || 3000;
      const empties = popcount((~(P | O)) & FULL);
      const maxDepth = Math.min(opts.maxDepth || 64, empties);
      deadline = now() + timeMs;
      stopped = false;
      nodes = 0;

      if (genMoves(P, O) === 0n) {
        return { bestMove: -1, score: 0, depth: 0, nodes: 0, candidates: [], exact: false, empties };
      }

      let final = null;
      for (let depth = 1; depth <= maxDepth; depth++) {
        const res = searchRoot(P, O, depth);
        if (stopped && final) break; // keep last fully-completed depth
        if (res.length) {
          final = { depth, candidates: res };
          if (opts.onProgress) {
            opts.onProgress({
              depth,
              best: res[0].idx,
              score: res[0].score,
              candidates: res,
            });
          }
        }
        // Proven win/loss across the board: no need to search deeper.
        if (res.length && Math.abs(res[0].score) >= 100000) break;
        if (stopped) break;
      }

      const best = final.candidates[0];
      const exact = Math.abs(best.score) >= 100000 || final.depth >= empties;
      return {
        bestMove: best.idx,
        score: best.score,
        depth: final.depth,
        nodes,
        candidates: final.candidates,
        exact,
        empties,
      };
    }

    return { analyze, _reset: () => TT.clear() };
  }

  // ---- utilities for the UI ---------------------------------------------
  function initialBoard() {
    // standard start: black d5,e4 ; white d4,e5
    const black = (1n << 28n) | (1n << 35n);
    const white = (1n << 27n) | (1n << 36n);
    return { black, white };
  }

  const api = {
    FULL,
    CORNERS,
    genMoves,
    applyMove,
    heuristic,
    finalScore,
    popcount,
    listBits,
    idxOfSingle,
    makeSearcher,
    initialBoard,
  };

  root.OthelloEngine = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : this);
