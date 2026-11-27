// src/game/chess.js — 自研国际象棋引擎：FEN、合法着法（易位/吃过路兵/升变）、四态判定、α-β 搜索、将杀求解
// 全部原创实现，不复用任何第三方棋类库代码。

export const VALUES = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
const MATE = 100000;

// 棋盘 64 格：index 0 = a8（白方视角左上），index 63 = h1。
// 棋子用单字符：白方大写 P N B R Q K，黑方小写，null 为空。

const RAYS_DIR = [[-8, 8, -1, 1], [-9, -7, 7, 9]]; // 车/后 4 向 + 象/后 4 向（带越界防护用 file 距离）
const KNIGHT_D = [-17, -15, -10, -6, 6, 10, 15, 17];
const KING_D = [-9, -8, -7, -1, 1, 7, 8, 9];

function fileOf(i) { return i & 7; }
function rankOf(i) { return i >> 3; } // 0 = 第 8 横线（黑方底线），7 = 第 1 横线

// 预计算：每格 8 方向的射线（含边界截断）
const RAYS = [];
for (let i = 0; i < 64; i += 1) {
  const dirs = [];
  const f = fileOf(i), r = rankOf(i);
  const deltas = [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [-1, 1], [1, -1], [1, 1]];
  for (const [df, dr] of deltas) {
    const line = [];
    let cf = f + df, cr = r + dr;
    while (cf >= 0 && cf < 8 && cr >= 0 && cr < 8) {
      line.push(cr * 8 + cf);
      cf += df; cr += dr;
    }
    dirs.push(line);
  }
  RAYS.push(dirs);
}
const KNIGHTS = [];
for (let i = 0; i < 64; i += 1) {
  const out = [];
  const f = fileOf(i), r = rankOf(i);
  for (const [df, dr] of [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]]) {
    const cf = f + df, cr = r + dr;
    if (cf >= 0 && cf < 8 && cr >= 0 && cr < 8) out.push(cr * 8 + cf);
  }
  KNIGHTS.push(out);
}
const KINGS = [];
for (let i = 0; i < 64; i += 1) {
  const out = [];
  const f = fileOf(i), r = rankOf(i);
  for (const [df, dr] of [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]]) {
    const cf = f + df, cr = r + dr;
    if (cf >= 0 && cf < 8 && cr >= 0 && cr < 8) out.push(cr * 8 + cf);
  }
  KINGS.push(out);
}

export function parseFen(fen) {
  const parts = fen.trim().split(/\s+/);
  const board = new Array(64).fill(null);
  let i = 0;
  for (const ch of parts[0]) {
    if (ch === "/") continue;
    if (ch >= "1" && ch <= "8") { i += Number(ch); continue; }
    board[i] = ch;
    i += 1;
  }
  const turn = parts[1] === "b" ? "b" : "w";
  const castle = { wk: parts[2]?.includes("K") ?? false, wq: parts[2]?.includes("Q") ?? false, bk: parts[2]?.includes("k") ?? false, bq: parts[2]?.includes("q") ?? false };
  let ep = null;
  if (parts[3] && parts[3] !== "-") {
    const f = parts[3].charCodeAt(0) - 97;
    const r = 8 - Number(parts[3][1]);
    ep = r * 8 + f;
  }
  return { board, turn, castle, ep, halfmove: Number(parts[4]) || 0, fullmove: Number(parts[5]) || 1 };
}

export function isWhite(p) { return p && p === p.toUpperCase(); }
export function colorOf(p) { return isWhite(p) ? "w" : "b"; }

export function findKing(board, color) {
  const k = color === "w" ? "K" : "k";
  for (let i = 0; i < 64; i += 1) if (board[i] === k) return i;
  return -1;
}

export function isAttacked(board, sq, byColor) {
  // 兵：byColor 白兵从下往上攻（数值减小方向）
  const pf = fileOf(sq), pr = rankOf(sq);
  const pawnRank = byColor === "w" ? pr + 1 : pr - 1;
  if (pawnRank >= 0 && pawnRank < 8) {
    for (const df of [-1, 1]) {
      const cf = pf + df;
      if (cf >= 0 && cf < 8) {
        const p = board[pawnRank * 8 + cf];
        if (p && p.toLowerCase() === "p" && colorOf(p) === byColor) return true;
      }
    }
  }
  for (const t of KNIGHTS[sq]) {
    const p = board[t];
    if (p && p.toLowerCase() === "n" && colorOf(p) === byColor) return true;
  }
  for (const t of KINGS[sq]) {
    const p = board[t];
    if (p && p.toLowerCase() === "k" && colorOf(p) === byColor) return true;
  }
  // 射线：车/后（0..3）、象/后（4..7）
  const rays = RAYS[sq];
  for (let d = 0; d < 8; d += 1) {
    const slide = d < 4 ? "rq" : "bq";
    for (const t of rays[d]) {
      const p = board[t];
      if (!p) continue;
      if (colorOf(p) === byColor && slide.includes(p.toLowerCase())) return true;
      break;
    }
  }
  return false;
}

export function inCheck(st, color) {
  const k = findKing(st.board, color);
  return k >= 0 && isAttacked(st.board, k, color === "w" ? "b" : "w");
}

function cloneState(st) {
  return { board: st.board.slice(), turn: st.turn, castle: { ...st.castle }, ep: st.ep, halfmove: st.halfmove, fullmove: st.fullmove };
}

// 生成合法着法。move = { from, to, piece, capture, promo, castle, ep, double }
export function genMoves(st, forColor = st.turn) {
  const out = [];
  const b = st.board;
  const white = forColor === "w";
  for (let i = 0; i < 64; i += 1) {
    const p = b[i];
    if (!p || colorOf(p) !== forColor) continue;
    const t = p.toLowerCase();
    if (t === "p") {
      const fwd = white ? -8 : 8;
      const startRank = white ? 6 : 1;
      const promoRank = white ? 0 : 7;
      const one = i + fwd;
      if (one >= 0 && one < 64 && !b[one]) {
        pushPawn(out, i, one, p, null, promoRank, white);
        const r = rankOf(i);
        const two = i + fwd * 2;
        if (r === startRank && !b[two]) out.push({ from: i, to: two, piece: p, double: true });
      }
      for (const df of [-1, 1]) {
        if (fileOf(i) + df < 0 || fileOf(i) + df > 7) continue;
        const cap = i + fwd + df;
        if (cap < 0 || cap >= 64) continue;
        const q = b[cap];
        if (q && colorOf(q) !== forColor) pushPawn(out, i, cap, p, q, promoRank, white);
        else if (st.ep === cap) out.push({ from: i, to: cap, piece: p, capture: white ? "p" : "P", ep: true });
      }
    } else if (t === "n") {
      for (const to of KNIGHTS[i]) {
        const q = b[to];
        if (!q || colorOf(q) !== forColor) out.push({ from: i, to, piece: p, capture: q || null });
      }
    } else if (t === "k") {
      for (const to of KINGS[i]) {
        const q = b[to];
        if (!q || colorOf(q) !== forColor) out.push({ from: i, to, piece: p, capture: q || null });
      }
      // 易位
      const opp = white ? "b" : "w";
      const rights = white ? [st.castle.wk, st.castle.wq] : [st.castle.bk, st.castle.bq];
      const home = white ? 60 : 4;
      if (i === home && !isAttacked(b, home, opp)) {
        if (rights[0]) {
          const f1 = home + 1, f2 = home + 2;
          if (!b[f1] && !b[f2] && b[home + 3] && b[home + 3].toLowerCase() === "r" &&
              !isAttacked(b, f1, opp) && !isAttacked(b, f2, opp)) {
            out.push({ from: home, to: f2, piece: p, castle: "k" });
          }
        }
        if (rights[1]) {
          const d1 = home - 1, d2 = home - 2, d3 = home - 3;
          if (!b[d1] && !b[d2] && !b[d3] && b[home - 4] && b[home - 4].toLowerCase() === "r" &&
              !isAttacked(b, d1, opp) && !isAttacked(b, d2, opp)) {
            out.push({ from: home, to: d2, piece: p, castle: "q" });
          }
        }
      }
    } else {
      const dirs = t === "r" ? [0, 1, 2, 3] : t === "b" ? [4, 5, 6, 7] : [0, 1, 2, 3, 4, 5, 6, 7];
      for (const d of dirs) {
        for (const to of RAYS[i][d]) {
          const q = b[to];
          if (q) {
            if (colorOf(q) !== forColor) out.push({ from: i, to, piece: p, capture: q });
            break;
          }
          out.push({ from: i, to, piece: p, capture: null });
        }
      }
    }
  }
  // 过滤送将
  return out.filter((m) => {
    const ns = applyMove(st, m);
    return !inCheck(ns, forColor);
  });
}

function pushPawn(out, from, to, piece, capture, promoRank, white) {
  // 冲到底线的兵必须升变：不能再生成 promo=null 的「原地留兵」着法，否则落子后棋盘上会出现底线兵
  if (rankOf(to) === promoRank) {
    for (const pr of white ? ["Q", "R", "B", "N"] : ["q", "r", "b", "n"]) {
      out.push({ from, to, piece, capture, promo: pr });
    }
    return;
  }
  out.push({ from, to, piece, capture, promo: null });
}

export function applyMove(st, m) {
  const ns = cloneState(st);
  const b = ns.board;
  const white = isWhite(m.piece);
  b[m.from] = null;
  if (m.ep) b[m.to + (white ? 8 : -8)] = null;
  b[m.to] = m.promo || m.piece;
  if (m.castle) {
    const home = white ? 60 : 4;
    if (m.castle === "k") { b[home + 3] = null; b[home + 1] = white ? "R" : "r"; }
    else { b[home - 4] = null; b[home - 1] = white ? "R" : "r"; }
  }
  // 易位权
  if (m.piece === "K") { ns.castle.wk = false; ns.castle.wq = false; }
  if (m.piece === "k") { ns.castle.bk = false; ns.castle.bq = false; }
  if (m.from === 56 || m.to === 56) ns.castle.wq = false;
  if (m.from === 63 || m.to === 63) ns.castle.wk = false;
  if (m.from === 8 || m.to === 8) ns.castle.bq = false;
  if (m.from === 0 || m.to === 0) ns.castle.bk = false;
  // 吃过路兵目标格
  ns.ep = m.double ? (m.from + m.to) / 2 : null;
  ns.halfmove = (m.capture || m.piece.toLowerCase() === "p") ? 0 : st.halfmove + 1;
  if (!white) ns.fullmove = st.fullmove + 1;
  ns.turn = white ? "b" : "w";
  return ns;
}

export function status(st) {
  const moves = genMoves(st);
  const chk = inCheck(st, st.turn);
  if (!moves.length) return chk ? "checkmate" : "stalemate";
  if (st.halfmove >= 100) return "draw50";
  return chk ? "check" : "move";
}

export function legalMovesFrom(st, from) {
  return genMoves(st).filter((m) => m.from === from);
}

// ---------------------------------------------------------------- 搜索
export function evaluate(st) {
  let s = 0;
  for (let i = 0; i < 64; i += 1) {
    const p = st.board[i];
    if (!p) continue;
    const v = VALUES[p.toLowerCase()];
    s += isWhite(p) ? v : -v;
  }
  return s;
}

function orderMoves(moves) {
  return moves.slice().sort((a, b) => {
    const av = a.promo ? VALUES[a.promo.toLowerCase()] : a.capture ? VALUES[a.capture.toLowerCase()] : 0;
    const bv = b.promo ? VALUES[b.promo.toLowerCase()] : b.capture ? VALUES[b.capture.toLowerCase()] : 0;
    return bv - av;
  });
}

// 返回 { score, move }；score 相对行棋方
function negamax(st, depth, alpha, beta, ply) {
  const moves = genMoves(st);
  if (!moves.length) return { score: inCheck(st, st.turn) ? -MATE + ply : 0 };
  if (depth <= 0) return { score: (st.turn === "w" ? 1 : -1) * evaluate(st) };
  let best = -Infinity;
  let bestMove = null;
  for (const m of orderMoves(moves)) {
    const ns = applyMove(st, m);
    const { score } = negamax(ns, depth - 1, -beta, -alpha, ply + 1);
    const s = -score;
    if (s > best) { best = s; bestMove = m; }
    if (s > alpha) alpha = s;
    if (alpha >= beta) break;
  }
  return { score: best, move: bestMove };
}

/** AI（或防守方）最佳着法：depth 层 α-β */
export function bestMove(st, depth) {
  const r = negamax(st, depth, -Infinity, Infinity, 0);
  return r.move || genMoves(st)[0] || null;
}

/** 白方 m 是否 K 步内强制将杀（对黑方任何防守成立）。返回 true/false。 */
export function isForcedMate(st, m, k) {
  if (st.turn !== "w") return false;
  const ns = applyMove(st, m);
  const replies = genMoves(ns);
  if (!replies.length) return inCheck(ns, "b"); // checkmate = 成功；stalemate = 失败
  if (k <= 1) return false;
  for (const r of replies) {
    const nss = applyMove(ns, r);
    if (!findWhiteMate(nss, k - 1)) return false;
  }
  return true;
}

function findWhiteMate(st, k) {
  if (k <= 0) return null;
  const moves = orderMoves(genMoves(st));
  for (const m of moves) {
    const ns = applyMove(st, m);
    const replies = genMoves(ns);
    if (!replies.length) { if (inCheck(ns, "b")) return m; continue; }
    if (k === 1) continue;
    let all = true;
    for (const r of replies) {
      if (!findWhiteMate(applyMove(ns, r), k - 1)) { all = false; break; }
    }
    if (all) return m;
  }
  return null;
}

/** 找出当前局面所有 K 步内强制将杀的正解着法（谜题判分与提示共用） */
export function solutionMoves(st, k) {
  const out = [];
  for (const m of genMoves(st)) {
    const ns = applyMove(st, m);
    const replies = genMoves(ns);
    if (!replies.length) { if (inCheck(ns, "b")) out.push(m); continue; }
    if (k <= 1) continue;
    let all = true;
    for (const r of replies) {
      if (!findWhiteMate(applyMove(ns, r), k - 1)) { all = false; break; }
    }
    if (all) out.push(m);
  }
  return out;
}

/** 该着法是否为「立即将杀」 */
export function isImmediateMate(st, m) {
  const ns = applyMove(st, m);
  return !genMoves(ns).length && inCheck(ns, ns.turn);
}

export function moveToUci(m) {
  const sq = (i) => String.fromCharCode(97 + fileOf(i)) + (8 - rankOf(i));
  return sq(m.from) + sq(m.to) + (m.promo ? m.promo.toLowerCase() : "");
}
