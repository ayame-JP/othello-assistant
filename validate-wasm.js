/* Validate the WASM engine against the already-proven BigInt engine. */
'use strict';
const E = require('./engine.js');
const Factory = require('./othello-wasm.js');

const toHL = (bb) => [Number(bb & 0xffffffffn) >>> 0, Number((bb >> 32n) & 0xffffffffn) >>> 0];
const comb = (lo, hi) => (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);

Factory().then((m) => {
  let fails = 0;
  const assert = (c, msg) => { if (!c) { console.error('FAIL:', msg); fails++; } };

  // 1) move-gen + apply agreement over random playouts
  let positions = 0;
  for (let g = 0; g < 500 && fails === 0; g++) {
    let P = (1n << 28n) | (1n << 35n), O = (1n << 27n) | (1n << 36n);
    for (let ply = 0; ply < 80; ply++) {
      const [plo, phi] = toHL(P), [olo, ohi] = toHL(O);
      m._t_moves(plo, phi, olo, ohi);
      const wmask = comb(m._t_get(0), m._t_get(1));
      const emask = E.genMoves(P, O);
      positions++;
      if (wmask !== emask) { assert(false, `moves g${g} ply${ply}: wasm=${wmask} eng=${emask}`); break; }
      if (emask === 0n) {
        if (E.genMoves(O, P) === 0n) break;
        [P, O] = [O, P];
        continue;
      }
      const bits = E.listBits(emask);
      // check apply for EVERY legal move
      for (const idx of bits) {
        m._t_apply(plo, phi, olo, ohi, idx);
        const wTo = comb(m._t_get(0), m._t_get(1));
        const wOpp = comb(m._t_get(2), m._t_get(3));
        const [eTo, eOpp] = E.applyMove(P, O, 1n << BigInt(idx));
        if (wTo !== eTo || wOpp !== eOpp) { assert(false, `apply g${g} ply${ply} mv${idx}`); break; }
      }
      const pick = bits[(Math.random() * bits.length) | 0];
      [P, O] = E.applyMove(P, O, 1n << BigInt(pick));
    }
  }
  console.log(`move/apply: ${positions} positions checked`);

  // 2) exact-endgame value must match BigInt solver on small-empty boards
  let matched = 0;
  for (let g = 0; g < 20 && fails === 0; g++) {
    // play random until ~11 empties remain
    let P = (1n << 28n) | (1n << 35n), O = (1n << 27n) | (1n << 36n);
    while (E.popcount((~(P | O)) & E.FULL) > 11) {
      const mv = E.genMoves(P, O);
      if (mv === 0n) { if (E.genMoves(O, P) === 0n) break; [P, O] = [O, P]; continue; }
      const b = E.listBits(mv); [P, O] = E.applyMove(P, O, 1n << BigInt(b[(Math.random() * b.length) | 0]));
    }
    if (E.genMoves(P, O) === 0n) continue;
    const empties = E.popcount((~(P | O)) & E.FULL);
    const [plo, phi] = toHL(P), [olo, ohi] = toHL(O);
    m._eng_clear();
    m._analyze(plo, phi, olo, ohi, 8000);
    const wScore = m._a_score(), wExact = m._a_exact();
    const s = E.makeSearcher();
    const r = s.analyze(P, O, { timeMs: 8000 });
    assert(wExact === 1 && r.exact, `endgame ${empties}e not exact (wasm=${wExact}, eng=${r.exact})`);
    assert(wScore === r.score, `endgame ${empties}e value mismatch wasm=${wScore} eng=${r.score}`);
    if (wScore === r.score) matched++;
  }
  console.log(`endgame exact values matched: ${matched}/20`);

  console.log(fails === 0 ? '\nWASM VALIDATED ✓' : `\n${fails} FAILURES`);
  process.exit(fails === 0 ? 0 : 1);
}).catch((e) => { console.error('load error', e); process.exit(1); });
