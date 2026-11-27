/* Search worker: runs the engine off the UI thread so the board stays smooth. */
'use strict';
importScripts('engine.js');

let searcher = OthelloEngine.makeSearcher();

self.onmessage = function (e) {
  const d = e.data;
  if (d.type === 'reset') {
    searcher = OthelloEngine.makeSearcher();
    return;
  }
  if (d.type === 'go') {
    const P = BigInt(d.P);
    const O = BigInt(d.O);
    const res = searcher.analyze(P, O, {
      timeMs: d.timeMs,
      onProgress: (p) =>
        self.postMessage({ type: 'progress', purpose: d.purpose, depth: p.depth, best: p.best, score: p.score }),
    });
    self.postMessage({
      type: 'done',
      purpose: d.purpose,
      bestMove: res.bestMove,
      score: res.score,
      depth: res.depth,
      nodes: res.nodes,
      exact: res.exact,
      empties: res.empties,
      candidates: res.candidates,
    });
  }
};
