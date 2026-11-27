/* Validate the bitboard engine against a naive array reference. */
'use strict';
const E = require('./engine.js');

// ---- naive reference (array of 64, 1 = side-to-move, 2 = opponent) --------
const DIRS = [
  [-1, 0], [1, 0], [0, -1], [0, 1],
  [-1, -1], [-1, 1], [1, -1], [1, 1],
];
function refMoves(b) {
  const out = [];
  for (let r = 0; r < 8; r++)
    for (let c = 0; c < 8; c++) {
      const i = r * 8 + c;
      if (b[i] !== 0) continue;
      let ok = false;
      for (const [dr, dc] of DIRS) {
        let rr = r + dr, cc = c + dc, seen = 0;
        while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && b[rr * 8 + cc] === 2) {
          rr += dr; cc += dc; seen++;
        }
        if (seen > 0 && rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && b[rr * 8 + cc] === 1) {
          ok = true; break;
        }
      }
      if (ok) out.push(i);
    }
  return out;
}
function refApply(b, idx) {
  const nb = b.slice();
  const r = (idx / 8) | 0, c = idx % 8;
  nb[idx] = 1;
  for (const [dr, dc] of DIRS) {
    let rr = r + dr, cc = c + dc;
    const line = [];
    while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && nb[rr * 8 + cc] === 2) {
      line.push(rr * 8 + cc); rr += dr; cc += dc;
    }
    if (line.length && rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && nb[rr * 8 + cc] === 1) {
      for (const j of line) nb[j] = 1;
    }
  }
  // swap perspective
  return nb.map((v) => (v === 1 ? 2 : v === 2 ? 1 : 0));
}

// ---- conversions ---------------------------------------------------------
function toBits(arr) {
  let P = 0n, O = 0n;
  for (let i = 0; i < 64; i++) {
    if (arr[i] === 1) P |= 1n << BigInt(i);
    else if (arr[i] === 2) O |= 1n << BigInt(i);
  }
  return [P, O];
}

// ---- tests ---------------------------------------------------------------
let fails = 0;
function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); fails++; }
}

// 1) opening moves
{
  const { black, white } = E.initialBoard();
  const mv = E.listBits(E.genMoves(black, white)).sort((a, b) => a - b);
  assert(JSON.stringify(mv) === JSON.stringify([19, 26, 37, 44]),
    'opening black moves should be d3,c4,f5,e6 -> got ' + mv);
}

// 2) random playouts: engine vs reference must agree on moves + results
{
  let games = 0, positions = 0;
  for (let g = 0; g < 400; g++) {
    // reference board from side-to-move perspective
    let ref = new Array(64).fill(0);
    ref[27] = 2; ref[36] = 2; ref[28] = 1; ref[35] = 1; // black to move
    for (let ply = 0; ply < 80; ply++) {
      let [P, O] = toBits(ref);
      const rm = refMoves(ref).sort((a, b) => a - b);
      const em = E.listBits(E.genMoves(P, O)).sort((a, b) => a - b);
      positions++;
      if (JSON.stringify(rm) !== JSON.stringify(em)) {
        assert(false, `move mismatch g${g} ply${ply}\n ref=${rm}\n eng=${em}`);
        break;
      }
      if (rm.length === 0) {
        // pass; check opponent
        const oppRef = ref.map((v) => (v === 1 ? 2 : v === 2 ? 1 : 0));
        if (refMoves(oppRef).length === 0) break; // game over
        ref = oppRef;
        continue;
      }
      const pick = rm[(Math.random() * rm.length) | 0];
      const refNext = refApply(ref, pick);
      const [nP, nO] = E.applyMove(P, O, 1n << BigInt(pick));
      const [rP, rO] = toBits(refNext);
      if (nP !== rP || nO !== rO) {
        assert(false, `apply mismatch g${g} ply${ply} move${pick}`);
        break;
      }
      ref = refNext;
    }
    games++;
  }
  console.log(`playouts ok: ${games} games, ${positions} positions checked`);
}

// 3) searcher runs and returns a legal move
{
  const { black, white } = E.initialBoard();
  const s = E.makeSearcher();
  const t0 = Date.now();
  const r = s.analyze(black, white, { timeMs: 1500 });
  const dt = Date.now() - t0;
  const legal = E.listBits(E.genMoves(black, white));
  assert(legal.includes(r.bestMove), 'search best move must be legal');
  console.log(`search: depth=${r.depth} nodes=${r.nodes} best=${r.bestMove} score=${r.score.toFixed(1)} exact=${r.exact} (${dt}ms)`);
}

// 4) exact endgame: fill most of the board, few empties -> must solve exact
{
  // construct a near-full random legal game, then analyze
  let P = (1n << 28n) | (1n << 35n);
  let O = (1n << 27n) | (1n << 36n);
  for (let ply = 0; ply < 48; ply++) {
    const mv = E.genMoves(P, O);
    if (mv === 0n) {
      if (E.genMoves(O, P) === 0n) break;
      [P, O] = [O, P]; continue;
    }
    const bits = E.listBits(mv);
    const pick = bits[(Math.random() * bits.length) | 0];
    [P, O] = E.applyMove(P, O, 1n << BigInt(pick));
  }
  const empties = E.popcount((~(P | O)) & ((1n << 64n) - 1n));
  const s = E.makeSearcher();
  const r = s.analyze(P, O, { timeMs: 4000 });
  console.log(`endgame: empties=${empties} depth=${r.depth} exact=${r.exact} score=${r.score.toFixed(0)} nodes=${r.nodes}`);
  assert(r.bestMove === -1 || E.listBits(E.genMoves(P, O)).includes(r.bestMove), 'endgame move legal');
}

console.log(fails === 0 ? '\nALL TESTS PASSED' : `\n${fails} FAILURES`);
process.exit(fails === 0 ? 0 : 1);
