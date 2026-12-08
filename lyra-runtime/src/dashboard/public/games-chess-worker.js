// Lyra's chess moves (games.html). Runs in a worker so the board never freezes while she thinks.
// Rules come from chess.js (lib/chess.js, BSD-2). The thinking is a small alpha-beta search with piece-square tables.
// For speed it uses chess.js's own internal move calls (_moves / _makeMove / _undoMove), which skip writing move
// notation for every position looked at; the board is read straight from its 0x88 array.
// Level 1 is gentle, 5 thinks for up to ~5 seconds. No model request: this is plain code.
import { Chess } from './lib/chess.js';

const VAL = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
// piece-square tables, from White's side, rank 8 first (a8..h8, ..., a1..h1)
const PST = {
  p: [0, 0, 0, 0, 0, 0, 0, 0, 50, 50, 50, 50, 50, 50, 50, 50, 10, 10, 20, 30, 30, 20, 10, 10, 5, 5, 10, 25, 25, 10, 5, 5, 0, 0, 0, 20, 20, 0, 0, 0, 5, -5, -10, 0, 0, -10, -5, 5, 5, 10, 10, -20, -20, 10, 10, 5, 0, 0, 0, 0, 0, 0, 0, 0],
  n: [-50, -40, -30, -30, -30, -30, -40, -50, -40, -20, 0, 0, 0, 0, -20, -40, -30, 0, 10, 15, 15, 10, 0, -30, -30, 5, 15, 20, 20, 15, 5, -30, -30, 0, 15, 20, 20, 15, 0, -30, -30, 5, 10, 15, 15, 10, 5, -30, -40, -20, 0, 5, 5, 0, -20, -40, -50, -40, -30, -30, -30, -30, -40, -50],
  b: [-20, -10, -10, -10, -10, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10, -10, 0, 5, 10, 10, 5, 0, -10, -10, 5, 5, 10, 10, 5, 5, -10, -10, 0, 10, 10, 10, 10, 0, -10, -10, 10, 10, 10, 10, 10, 10, -10, -10, 5, 0, 0, 0, 0, 5, -10, -20, -10, -10, -10, -10, -10, -10, -20],
  r: [0, 0, 0, 0, 0, 0, 0, 0, 5, 10, 10, 10, 10, 10, 10, 5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, 0, 0, 0, 5, 5, 0, 0, 0],
  q: [-20, -10, -10, -5, -5, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10, -10, 0, 5, 5, 5, 5, 0, -10, -5, 0, 5, 5, 5, 5, 0, -5, 0, 0, 5, 5, 5, 5, 0, -5, -10, 5, 5, 5, 5, 5, 0, -10, -10, 0, 5, 0, 0, 0, 0, -10, -20, -10, -10, -5, -5, -10, -10, -20],
  k: [-30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -20, -30, -30, -40, -40, -30, -30, -20, -10, -20, -20, -20, -20, -20, -20, -10, 20, 20, 0, 0, 0, 0, 20, 20, 20, 30, 10, 0, 0, 10, 30, 20],
};
const LEVELS = {
  1: { depth: 1, ms: 400, noise: 250 },
  2: { depth: 2, ms: 800, noise: 90 },
  3: { depth: 3, ms: 1500, noise: 25 },
  4: { depth: 5, ms: 3000, noise: 5 },
  5: { depth: 8, ms: 5000, noise: 0 },
};
const MATE = 100000;
const TIMEOUT = Symbol('timeout');
const square = (sq) => 'abcdefgh'[sq & 7] + (8 - (sq >> 4)); // 0x88 index -> "e4"

let game, deadline, nodes;

// White-side score of the position, read straight from the 0x88 board
function evaluate() {
  let s = 0;
  const b = game._board;
  for (let sq = 0; sq < 128; sq++) {
    if (sq & 0x88) { sq += 7; continue; }
    const p = b[sq];
    if (!p) continue;
    const r = sq >> 4, c = sq & 7;
    const v = VAL[p.type] + PST[p.type][p.color === 'w' ? r * 8 + c : (7 - r) * 8 + c];
    s += p.color === 'w' ? v : -v;
  }
  return s;
}
const forMover = () => (game._turn === 'w' ? evaluate() : -evaluate());

// captures of big pieces by small ones first, then promotions, then the rest
const key = (m) => (m.captured ? 10 * VAL[m.captured] - VAL[m.piece] : 0) + (m.promotion ? 800 : 0);
const order = (moves) => moves.map((m) => [key(m), m]).sort((a, b) => b[0] - a[0]).map((x) => x[1]);

// make a pseudo-legal move; false (and undone) if it leaves the mover's own king in check
function tryMove(m) {
  const us = game._turn;
  game._makeMove(m);
  if (game._isKingAttacked(us)) { game._undoMove(); return false; }
  return true;
}

function quiesce(alpha, beta, depth) {
  if ((++nodes & 2047) === 0 && Date.now() > deadline) throw TIMEOUT;
  const stand = forMover();
  if (stand >= beta) return beta;
  if (stand > alpha) alpha = stand;
  if (depth >= 6) return alpha;
  for (const m of order(game._moves({ legal: false }).filter((x) => x.captured))) {
    if (!tryMove(m)) continue;
    const score = -quiesce(-beta, -alpha, depth + 1);
    game._undoMove();
    if (score >= beta) return beta;
    if (score > alpha) alpha = score;
  }
  return alpha;
}

function search(depth, alpha, beta, ply) {
  if ((++nodes & 2047) === 0 && Date.now() > deadline) throw TIMEOUT;
  if (game._halfMoves >= 100) return 0;
  if (depth <= 0) return quiesce(alpha, beta, 0);
  let legal = 0;
  for (const m of order(game._moves({ legal: false }))) {
    if (!tryMove(m)) continue;
    legal++;
    const score = -search(depth - 1, -beta, -alpha, ply + 1);
    game._undoMove();
    if (score >= beta) return beta;
    if (score > alpha) alpha = score;
  }
  if (!legal) return game._isKingAttacked(game._turn) ? -MATE + ply : 0; // mated, or stalemate
  return alpha;
}

// her move for this position, with how good it looks for her (centipawns, from her side)
function think(fen, level) {
  const L = LEVELS[level] || LEVELS[3];
  game = new Chess(fen);
  deadline = Date.now() + L.ms;
  nodes = 0;
  const root = order(game._moves({ legal: true }));
  if (!root.length) return null;
  let best = { move: root[0], score: -Infinity, raw: 0 };
  for (let d = 1; d <= L.depth; d++) {
    try {
      let round = null;
      let bestRaw = -MATE - 1;
      for (const m of root) {
        game._makeMove(m);
        // a move more than 2×noise worse than the best can't win even with the noise, so it only needs a bound
        const floor = Math.max(-MATE - 1, bestRaw - 2 * L.noise);
        let raw;
        try { raw = -search(d - 1, -MATE - 1, -floor, 1); } finally { game._undoMove(); }
        const score = raw + (L.noise ? (Math.random() - 0.5) * 2 * L.noise : 0); // a gentle level makes human slips
        if (!round || score > round.score) round = { move: m, score, raw };
        if (raw > bestRaw) bestRaw = raw;
      }
      best = round;
      // try last round's best first next time
      root.splice(root.indexOf(round.move), 1);
      root.unshift(round.move);
      if (Math.abs(round.raw) > MATE / 2) break; // found a mate
    } catch (e) {
      if (e !== TIMEOUT) throw e;
      break; // out of time: keep the last finished depth
    }
  }
  const m = best.move;
  const mv = { from: square(m.from), to: square(m.to), promotion: m.promotion || undefined };
  const san = new Chess(fen).move(mv).san;
  return { ...mv, san, score: Math.round(best.raw), nodes };
}

// how the position looks for the side to move, quickly (for spotting blunders and good moves)
function judge(fen) {
  game = new Chess(fen);
  deadline = Date.now() + 500;
  nodes = 0;
  try { return search(2, -MATE - 1, MATE + 1, 0); } catch (e) { if (e !== TIMEOUT) throw e; return forMover(); }
}

self.onmessage = (e) => {
  const { id, fen, level, kind } = e.data;
  try {
    self.postMessage({ id, result: kind === 'judge' ? judge(fen) : think(fen, level) });
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
