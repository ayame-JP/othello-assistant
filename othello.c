/*
 * Othello engine (C -> WASM). Native 64-bit bitboards, iterative-deepening
 * negamax + PVS, transposition table, killer/history + mobility ordering,
 * and exact endgame solving. Same bit layout as engine.js:
 *   bit i == square (row i>>3, col i&7); a1=0 .. h8=63.
 *
 * Boards cross the JS boundary as 32-bit halves (lo,hi) to avoid i64/BigInt.
 */
#include <stdint.h>
#include <string.h>
#include <emscripten.h>

typedef uint64_t u64;
typedef uint32_t u32;

#define WIN 100000
#define INF 1073741824 /* 1<<30 */
#define TTBITS 20
#define TTSIZE (1u << TTBITS)
#define TTMASK (TTSIZE - 1u)

static const u64 FILE_A = 0x0101010101010101ULL;
static const u64 FILE_H = 0x8080808080808080ULL;
#define NOT_A (~0x0101010101010101ULL)
#define NOT_H (~0x8080808080808080ULL)
static const u64 CORNERS = (1ULL << 0) | (1ULL << 7) | (1ULL << 56) | (1ULL << 63);

static inline u64 mk(u32 lo, u32 hi) { return ((u64)hi << 32) | (u64)lo; }
static inline int popc(u64 x) { return __builtin_popcountll(x); }

/* directional one-step shifts */
static inline u64 shE(u64 x)  { return (x << 1) & NOT_A; }
static inline u64 shW(u64 x)  { return (x >> 1) & NOT_H; }
static inline u64 shN(u64 x)  { return (x >> 8); }
static inline u64 shS(u64 x)  { return (x << 8); }
static inline u64 shNE(u64 x) { return (x >> 7) & NOT_A; }
static inline u64 shNW(u64 x) { return (x >> 9) & NOT_H; }
static inline u64 shSE(u64 x) { return (x << 9) & NOT_A; }
static inline u64 shSW(u64 x) { return (x << 7) & NOT_H; }

static u64 gen_moves(u64 P, u64 O) {
  u64 empty = ~(P | O), mv = 0, t;
#define FILL(sh) do { t = sh(P) & O; t |= sh(t) & O; t |= sh(t) & O; \
  t |= sh(t) & O; t |= sh(t) & O; t |= sh(t) & O; mv |= sh(t) & empty; } while (0)
  FILL(shE); FILL(shW); FILL(shN); FILL(shS);
  FILL(shNE); FILL(shNW); FILL(shSE); FILL(shSW);
#undef FILL
  return mv;
}

static u64 do_flips(u64 P, u64 O, u64 m) {
  u64 f = 0, c;
#define CAP(sh) do { c = sh(m) & O; c |= sh(c) & O; c |= sh(c) & O; \
  c |= sh(c) & O; c |= sh(c) & O; c |= sh(c) & O; if (sh(c) & P) f |= c; } while (0)
  CAP(shE); CAP(shW); CAP(shN); CAP(shS);
  CAP(shNE); CAP(shNW); CAP(shSE); CAP(shSW);
#undef CAP
  return f;
}

static inline u64 adj(u64 e) {
  return shE(e) | shW(e) | shN(e) | shS(e) | shNE(e) | shNW(e) | shSE(e) | shSW(e);
}

/* ---- evaluation (side-to-move perspective) --------------------------- */
static const int CGRP_CORNER[4] = { 0, 7, 56, 63 };
static const int CGRP_SQ[4][3]  = { {1,8,9}, {6,15,14}, {48,57,49}, {55,62,54} };

static int eval(u64 P, u64 O) {
  u64 occ = P | O, empty = ~occ;
  int corner = popc(P & CORNERS) - popc(O & CORNERS);

  int pclose = 0, oclose = 0;
  for (int i = 0; i < 4; i++) {
    if (occ & (1ULL << CGRP_CORNER[i])) continue;
    for (int j = 0; j < 3; j++) {
      u64 b = 1ULL << CGRP_SQ[i][j];
      if (P & b) pclose++; else if (O & b) oclose++;
    }
  }
  int close = pclose - oclose;

  int pm = popc(gen_moves(P, O)), om = popc(gen_moves(O, P));
  double mob = (pm + om) ? (100.0 * (pm - om) / (pm + om)) : 0.0;

  int pf = popc(P & adj(empty)), of = popc(O & adj(empty));
  double fr = (pf + of) ? (-100.0 * (pf - of) / (pf + of)) : 0.0;

  int pd = popc(P), od = popc(O);
  double parity = (pd + od) ? (100.0 * (pd - od) / (pd + od)) : 0.0;

  double raw = 801.724 * (25.0 * corner)
             + 382.026 * (-12.5 * close)
             + 78.922 * mob
             + 74.396 * fr
             + 10.0 * parity;
  int s = (int)(raw / 700.0);
  if (s > 9000) s = 9000; else if (s < -9000) s = -9000;
  return s;
}

static inline int final_score(u64 P, u64 O) {
  int d = popc(P) - popc(O);
  if (d > 0) return WIN + d;
  if (d < 0) return -WIN + d;
  return 0;
}

/* ---- transposition table --------------------------------------------- */
typedef struct { u64 p, o; int score; short move; signed char depth; unsigned char flag; } TTEntry;
static TTEntry TT[TTSIZE];
static inline u64 hashf(u64 P, u64 O) {
  u64 h = P * 0xff51afd7ed558ccdULL;
  h ^= O * 0xc4ceb9fe1a85ec53ULL;
  h ^= h >> 33;
  return h;
}

/* ---- search state ----------------------------------------------------- */
static long long nodes;
static int stopped;
static double deadline;

static int kill1[70], kill2[70], history[64];
static const int SQ_W[64] = {
  120,-20, 20,  5,  5, 20,-20,120,
  -20,-40, -5, -5, -5, -5,-40,-20,
   20, -5, 15,  3,  3, 15, -5, 20,
    5, -5,  3,  3,  3,  3, -5,  5,
    5, -5,  3,  3,  3,  3, -5,  5,
   20, -5, 15,  3,  3, 15, -5, 20,
  -20,-40, -5, -5, -5, -5,-40,-20,
  120,-20, 20,  5,  5, 20,-20,120
};

static void order(int *mv, int n, u64 P, u64 O, int depth, int ttmove) {
  long long key[40];
  for (int i = 0; i < n; i++) {
    int idx = mv[i];
    long long k;
    if (idx == ttmove) { k = 1LL << 50; }
    else {
      k = 0;
      if ((1ULL << idx) & CORNERS) k += 1LL << 34;
      if (idx == kill1[depth]) k += 1LL << 33;
      else if (idx == kill2[depth]) k += 1LL << 32;
      if (depth >= 3) {
        u64 m = 1ULL << idx, f = do_flips(P, O, m);
        u64 nP = P | m | f, nO = O & ~f;
        k -= (long long)popc(gen_moves(nO, nP)) * 100; /* fewer opp replies first */
      }
      k += SQ_W[idx];
      k += history[idx];
    }
    key[i] = k;
  }
  /* insertion sort, descending by key */
  for (int i = 1; i < n; i++) {
    long long kk = key[i]; int mm = mv[i], j = i - 1;
    while (j >= 0 && key[j] < kk) { key[j + 1] = key[j]; mv[j + 1] = mv[j]; j--; }
    key[j + 1] = kk; mv[j + 1] = mm;
  }
}

static inline void add_killer(int depth, int idx) {
  if (kill1[depth] != idx) { kill2[depth] = kill1[depth]; kill1[depth] = idx; }
}

static int negamax(u64 P, u64 O, int depth, int alpha, int beta) {
  if (stopped) return 0;
  if ((++nodes & 2047) == 0 && emscripten_get_now() > deadline) { stopped = 1; return 0; }

  u64 mv = gen_moves(P, O);
  if (!mv) {
    if (!gen_moves(O, P)) return final_score(P, O);
    return -negamax(O, P, depth, -beta, -alpha);
  }
  if (depth <= 0) return eval(P, O);

  TTEntry *e = &TT[hashf(P, O) & TTMASK];
  int ttmove = -1;
  if (e->p == P && e->o == O) {
    ttmove = e->move;
    if (e->depth >= depth) {
      if (e->flag == 0) return e->score;
      else if (e->flag == 1) { if (e->score > alpha) alpha = e->score; }
      else { if (e->score < beta) beta = e->score; }
      if (alpha >= beta) return e->score;
    }
  }

  int moves[40], n = 0;
  for (u64 bb = mv; bb; bb &= bb - 1) moves[n++] = __builtin_ctzll(bb);
  order(moves, n, P, O, depth, ttmove);

  int best = -INF, bestmove = moves[0], a = alpha;
  for (int i = 0; i < n; i++) {
    int idx = moves[i]; u64 m = 1ULL << idx;
    u64 f = do_flips(P, O, m), nP = P | m | f, nO = O & ~f;
    int score;
    if (i == 0) score = -negamax(nO, nP, depth - 1, -beta, -a);
    else {
      score = -negamax(nO, nP, depth - 1, -a - 1, -a);
      if (score > a && score < beta && !stopped)
        score = -negamax(nO, nP, depth - 1, -beta, -a);
    }
    if (stopped) return 0;
    if (score > best) { best = score; bestmove = idx; }
    if (score > a) a = score;
    if (a >= beta) { add_killer(depth, idx); history[idx] += depth * depth; break; }
  }

  e->p = P; e->o = O; e->score = best; e->depth = (signed char)depth; e->move = (short)bestmove;
  e->flag = (best <= alpha) ? 2 : (best >= beta) ? 1 : 0;
  return best;
}

/* ---- root + public API ------------------------------------------------ */
static int g_bestmove, g_score, g_depth, g_exact, g_empties, g_ncand;
static int g_cmove[64], g_cscore[64];
static double g_nodes;

static int root_search(u64 P, u64 O, int depth) {
  u64 mv = gen_moves(P, O);
  int moves[40], n = 0;
  for (u64 bb = mv; bb; bb &= bb - 1) moves[n++] = __builtin_ctzll(bb);
  TTEntry *e = &TT[hashf(P, O) & TTMASK];
  int ttmove = (e->p == P && e->o == O) ? e->move : -1;
  order(moves, n, P, O, depth, ttmove);

  int a = -INF, best = -INF, bestmove = moves[0];
  int tmoves[40], tscores[40], cnt = 0;
  for (int i = 0; i < n; i++) {
    int idx = moves[i]; u64 m = 1ULL << idx;
    u64 f = do_flips(P, O, m), nP = P | m | f, nO = O & ~f;
    int score;
    if (i == 0) score = -negamax(nO, nP, depth - 1, -INF, -a);
    else {
      score = -negamax(nO, nP, depth - 1, -a - 1, -a);
      if (score > a && !stopped) score = -negamax(nO, nP, depth - 1, -INF, -a);
    }
    if (stopped) return -1;
    tmoves[cnt] = idx; tscores[cnt] = score; cnt++;
    if (score > best) { best = score; bestmove = idx; }
    if (score > a) a = score;
  }
  /* sort candidates by score desc */
  for (int i = 0; i < cnt; i++)
    for (int j = i + 1; j < cnt; j++)
      if (tscores[j] > tscores[i]) {
        int t = tscores[i]; tscores[i] = tscores[j]; tscores[j] = t;
        t = tmoves[i]; tmoves[i] = tmoves[j]; tmoves[j] = t;
      }
  g_ncand = cnt;
  for (int i = 0; i < cnt; i++) { g_cmove[i] = tmoves[i]; g_cscore[i] = tscores[i]; }
  e->p = P; e->o = O; e->score = best; e->depth = (signed char)depth; e->flag = 0; e->move = (short)bestmove;
  return bestmove;
}

EMSCRIPTEN_KEEPALIVE
int analyze(u32 plo, u32 phi, u32 olo, u32 ohi, int timeMs) {
  u64 P = mk(plo, phi), O = mk(olo, ohi);
  memset(kill1, -1, sizeof kill1);
  memset(kill2, -1, sizeof kill2);
  memset(history, 0, sizeof history);
  nodes = 0; stopped = 0;
  deadline = emscripten_get_now() + (double)timeMs;
  int empties = popc(~(P | O));
  g_empties = empties; g_exact = 0;

  u64 mv = gen_moves(P, O);
  if (!mv) { g_bestmove = -1; g_score = 0; g_depth = 0; g_ncand = 0; g_nodes = 0; return -1; }

  /* fallback so we always have a legal move */
  g_bestmove = __builtin_ctzll(mv);
  g_cmove[0] = g_bestmove; g_cscore[0] = 0; g_ncand = 1; g_depth = 0; g_score = 0;

  int maxd = empties < 64 ? empties : 64;
  for (int depth = 1; depth <= maxd; depth++) {
    int r = root_search(P, O, depth);
    if (stopped) break;              /* discard partial depth, keep previous */
    g_bestmove = r; g_depth = depth; g_score = g_cscore[0];
    if (g_score >= WIN || g_score <= -WIN) break;  /* proven win/loss */
  }
  g_exact = (g_depth >= empties) || (g_score >= WIN) || (g_score <= -WIN);
  g_nodes = (double)nodes;
  return g_bestmove;
}

EMSCRIPTEN_KEEPALIVE int a_score(void)       { return g_score; }
EMSCRIPTEN_KEEPALIVE int a_depth(void)       { return g_depth; }
EMSCRIPTEN_KEEPALIVE int a_exact(void)       { return g_exact; }
EMSCRIPTEN_KEEPALIVE double a_nodes(void)    { return g_nodes; }
EMSCRIPTEN_KEEPALIVE int a_empties(void)     { return g_empties; }
EMSCRIPTEN_KEEPALIVE int a_ncand(void)       { return g_ncand; }
EMSCRIPTEN_KEEPALIVE int a_cand_move(int i)  { return (i >= 0 && i < g_ncand) ? g_cmove[i] : -1; }
EMSCRIPTEN_KEEPALIVE int a_cand_score(int i) { return (i >= 0 && i < g_ncand) ? g_cscore[i] : 0; }
EMSCRIPTEN_KEEPALIVE void eng_clear(void)    { memset(TT, 0, sizeof TT); }

/* ---- test helpers (validated against engine.js in node) --------------- */
static u32 g_t[4];
EMSCRIPTEN_KEEPALIVE void t_moves(u32 plo, u32 phi, u32 olo, u32 ohi) {
  u64 m = gen_moves(mk(plo, phi), mk(olo, ohi));
  g_t[0] = (u32)m; g_t[1] = (u32)(m >> 32);
}
EMSCRIPTEN_KEEPALIVE void t_apply(u32 plo, u32 phi, u32 olo, u32 ohi, int idx) {
  u64 P = mk(plo, phi), O = mk(olo, ohi), m = 1ULL << idx;
  u64 f = do_flips(P, O, m), nP = P | m | f, nO = O & ~f; /* next to move = nO, opp = nP */
  g_t[0] = (u32)nO; g_t[1] = (u32)(nO >> 32);
  g_t[2] = (u32)nP; g_t[3] = (u32)(nP >> 32);
}
EMSCRIPTEN_KEEPALIVE u32 t_get(int i) { return g_t[i & 3]; }
