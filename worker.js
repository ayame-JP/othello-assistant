/* Search worker — runs the fast WASM engine off the UI thread. */
'use strict';
importScripts('othello-wasm.js');

let mod = null;
const queue = [];

OthelloWasm({ locateFile: (p) => p }).then((m) => {
  mod = m;
  self.postMessage({ type: 'ready' });
  for (const d of queue) handle(d);
  queue.length = 0;
});

self.onmessage = (e) => {
  if (!mod) { queue.push(e.data); return; }
  handle(e.data);
};

function hl(decStr) {
  const bb = BigInt(decStr);
  return [Number(bb & 0xffffffffn) >>> 0, Number((bb >> 32n) & 0xffffffffn) >>> 0];
}

function handle(d) {
  if (d.type === 'reset') { mod._eng_clear(); return; }
  if (d.type !== 'go') return;

  const [plo, phi] = hl(d.P);
  const [olo, ohi] = hl(d.O);
  const best = mod._analyze(plo, phi, olo, ohi, d.timeMs);

  const n = mod._a_ncand();
  const candidates = [];
  for (let i = 0; i < n; i++) candidates.push({ idx: mod._a_cand_move(i), score: mod._a_cand_score(i) });

  self.postMessage({
    type: 'done',
    purpose: d.purpose,
    bestMove: best,
    score: mod._a_score(),
    depth: mod._a_depth(),
    nodes: mod._a_nodes(),
    exact: mod._a_exact() === 1,
    empties: mod._a_empties(),
    candidates,
  });
}
