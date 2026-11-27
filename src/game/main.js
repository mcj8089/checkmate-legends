// src/game/main.js — 玩法主体：将杀谜题战役（15 关）+ 自由对局
//
// 骨架职责（与模板一致，换玩法不删）：
//   1) startRun / startLevel / pause / resume / gameOver / revive 生命周期
//   2) 机制注册表 MECHANIC_HOOKS —— 关卡表里每个 verb / newMechanic 都有真实实现入口
//   3) 广告节点：开局 newRun、失败 revive、结算 doubleCoins、过关 levelCleared + 插屏、
//      助攻次数耗尽 → showRewarded("assist")（提示 = 引擎给出本步正解）
//   4) 引导推进：点子 → 落格 → 将杀，三段自动推进并退出
//
// 交互只有「点一个格子」：input.js 把指针/触摸事件换算成逻辑坐标，这里做命中测试。
import { GAME } from "config/game.config.js";
import { LEVELS } from "config/levels.js";
import { t } from "core/i18n.js";
import { Sprite } from "core/animator.js";
import { fxUrl } from "core/assets.js";
import { Assist } from "core/assist.js";
import {
  applyMove, bestMove, findKing, genMoves, inCheck, isWhite,
  legalMovesFrom, moveToUci, parseFen, solutionMoves, status
} from "game/chess.js";

const W = GAME.design.width;
const H = GAME.design.height;
const PLAY = GAME.play;
const CELL = PLAY.cell;
const BOARD = CELL * 8;
const SAVE_KEY = `pipy:${GAME.slug}:v1`;
const PIECE_KIND = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fmtTime = (s) => {
  const v = Math.max(0, Math.ceil(s));
  return `${Math.floor(v / 60)}:${String(v % 60).padStart(2, "0")}`;
};

// ---------------------------------------------------------------- 机制注册表
const MECHANIC_HOOKS = {
  // —— 玩家手上的动词 ——
  slide(g) { g.mech.canMove = true; },
  capture(g) { g.mech.captureBonus = PLAY.captureBonus; },
  chain(g) { g.mech.chain = true; },
  rush(g) { g.mech.undoFree = false; },
  rampage(g) { g.mech.undoFree = true; g.mech.coinsMult = 2; },
  promote(g) { g.mech.promotion = true; },
  fork(g) { g.mech.fork = true; },
  castle(g) { g.mech.castle = true; },
  plan(g) { g.mech.multiStep = Math.max(g.mech.multiStep, 2); },
  sweep(g) { g.mech.sweep = true; },
  trap(g) { g.mech.trap = true; },
  pin(g) { g.mech.pin = true; },
  pass(g) { g.mech.enPassant = true; },
  calculate(g) { g.mech.multiStep = Math.max(g.mech.multiStep, 3); },
  finish(g) { g.mech.coinsMult = Math.max(g.mech.coinsMult, 1.5); g.mech.showcase = true; },

  // —— 关卡表 newMechanic 的名字同样必须有实现 ——
  mate_in_one(g) { g.mech.multiStep = 1; },
  multi_mate(g) { g.mech.chain = true; },
  promotion(g) { g.mech.promotion = true; },
  knight_fork(g) { g.mech.fork = true; },
  castling(g) { g.mech.castle = true; },
  back_rank(g) { g.mech.trap = true; },
  pin_mate(g) { g.mech.pin = true; },
  en_passant(g) { g.mech.enPassant = true; }
};

const LEVEL_TUNING = ["coinsBase", "timeBonus", "captureBonus", "timePressure"];

export function applyMechanics(game, level) {
  game.mech = {
    canMove: true, undoFree: true, chain: false, fork: false, pin: false, trap: false,
    promotion: false, castle: false, enPassant: false, sweep: false, showcase: false,
    multiStep: 1, captureBonus: 0, coinsMult: 1, timePressure: 1
  };
  for (const k of LEVEL_TUNING) {
    if (typeof level[k] === "number") game.mech[k] = level[k];
  }
  const names = [...(level.reuse || []), level.newMechanic, level.verb].filter(Boolean);
  for (const name of names) {
    const hook = MECHANIC_HOOKS[name];
    if (hook) hook(game, level);
  }
  if (typeof level.mateDepth === "number") game.mech.multiStep = level.mateDepth;
  return game.mech;
}

function sameMove(a, b) {
  return !!a && !!b && a.from === b.from && a.to === b.to && (a.promo || "") === (b.promo || "");
}

export class Game {
  constructor({ canvas, ui, audio, ads, animator, input, isTouch = false, viewport = null }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.ui = ui;
    this.audio = audio;
    this.ads = ads;
    this.animator = animator;
    this.input = input;
    this.viewport = viewport;
    this.isTouch = !!isTouch;
    this.images = (animator && animator.images) || new Map();
    this.manifest = (animator && animator.manifest) || {};
    this.reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

    this.state = "menu";               // menu | play | pause | over | clear
    this.mode = "puzzle";              // puzzle | free
    this.levelIndex = 0;
    this.score = 0;
    this.saved = this.loadSave();
    this.best = this.saved.best;
    this.coins = this.saved.coins;
    this.themeId = this.saved.theme || "clay";

    this.sprites = new Map();
    this.fxCache = new Map();
    this.fxList = [];
    this.particles = [];
    this.time = 0;
    this.shake = 0;

    this.st = parseFen(PLAY.startFen);
    this.positions = [];
    this.posIndex = 0;
    this.solutions = [];
    this.remaining = 1;
    this.movesLeft = 2;
    this.stepBudget = 2;
    this.timed = false;
    this.clock = Infinity;
    this.clockMax = 0;
    this.phase = "player";             // player | anim | ai | promo | done | paused
    this.selected = -1;
    this.legal = [];
    this.lastMove = null;
    this.hintMove = null;
    this.anim = null;
    this.reject = null;                // 待结算的无效着法：棋子滑回原格后才结算惩罚
    this.aiTimer = 0;
    this.matesFound = 0;
    this.chainMult = 1;
    this.wrongCount = 0;
    this.capturedSum = 0;
    this.guide = { stage: 0, done: false };
    this.assist = new Assist(GAME.ads.assists);
    this.mech = applyMechanics(this, LEVELS[0]);
    this.pendingPromo = null;
    this.levelStartAt = 0;
    this.revived = false;
    this.freeDepth = 2;
    this.failReason = "moves";

    this.resize();
    if (!this.viewport) window.addEventListener("resize", () => this.resize());
  }

  get level() { return LEVELS[Math.min(this.levelIndex, LEVELS.length - 1)]; }

  // ---------------------------------------------------------------- 存档
  loadSave() {
    const out = { best: 0, level: 0, coins: 0, theme: "clay", owned: ["clay"], freeUnlocked: false };
    try {
      const raw = localStorage.getItem(SAVE_KEY);
      if (raw) {
        const v = JSON.parse(raw);
        out.best = Number(v.best) || 0;
        out.level = clamp(Number(v.level) || 0, 0, LEVELS.length - 1);
        out.coins = Math.max(0, Number(v.coins) || 0);
        out.theme = typeof v.theme === "string" ? v.theme : "clay";
        out.owned = Array.isArray(v.owned) && v.owned.length ? v.owned : ["clay"];
        out.freeUnlocked = !!v.freeUnlocked;
      }
    } catch (_) { /* 坏档按新档处理，不能卡在开屏 */ }
    return out;
  }

  save() {
    this.saved = {
      best: this.best, level: this.levelIndex, coins: this.coins,
      theme: this.themeId, owned: this.saved.owned, freeUnlocked: this.saved.freeUnlocked
    };
    try { localStorage.setItem(SAVE_KEY, JSON.stringify(this.saved)); } catch (_) { /* 隐私模式静默 */ }
  }

  // ---------------------------------------------------------------- 几何
  cellOf(idx) {
    return { x: PLAY.boardX + (idx & 7) * CELL, y: PLAY.boardY + (idx >> 3) * CELL, w: CELL, h: CELL };
  }

  cellCenter(idx) {
    return { x: PLAY.boardX + (idx & 7) * CELL + CELL / 2, y: PLAY.boardY + (idx >> 3) * CELL + CELL / 2 };
  }

  /** 引导手势要落在真正该点的格子上：固定在棋盘底部会指着空格，玩家照着点就被判「不成杀」，看起来像点不动 */
  guidePos(kind) {
    const s = (this.solutions && this.solutions[0]) || null;
    if (!s) return { x: PLAY.boardX + BOARD / 2, y: PLAY.boardY + BOARD - 12 };
    return this.cellCenter(kind === "to" ? s.to : s.from);
  }

  hitTest(dx, dy) {
    const f = Math.floor((dx - PLAY.boardX) / CELL);
    const r = Math.floor((dy - PLAY.boardY) / CELL);
    if (f < 0 || f > 7 || r < 0 || r > 7) return -1;
    return r * 8 + f;
  }

  /** 逻辑坐标 → 视口 CSS 坐标（冒烟测试按这个点真格子） */
  toClient(idx) {
    const p = this.cellCenter(idx);
    const v = this.viewport;
    const rect = this.canvas.getBoundingClientRect();
    const s = v ? v.scale : 1;
    const o = v ? v.state : { ox: 0, oy: 0 };
    const k = rect.width / Math.max(1, this.vw || W);
    return {
      x: Math.round(rect.left + (o.ox + p.x * s) * k),
      y: Math.round(rect.top + (o.oy + p.y * s) * k)
    };
  }

  resize() {
    const vp = this.viewport;
    const px = vp ? vp.pixelRatio : (window.devicePixelRatio || 1);
    const vw = vp ? vp.state.vw : W;
    const vh = vp ? vp.state.vh : H;
    const bw = Math.round(vw * px), bh = Math.round(vh * px);
    if (this.canvas.width !== bw || this.canvas.height !== bh) {
      this.canvas.width = bw;
      this.canvas.height = bh;
    }
    this.px = px;
    this.vw = vw;
    this.vh = vh;
  }

  // ---------------------------------------------------------------- 生命周期
  startRun() {
    this.mode = "puzzle";
    this.score = 0;
    this.levelIndex = clamp(this.saved.level || 0, 0, LEVELS.length - 1);
    this.revived = false;
    this.chainMult = 1;
    this.assist.reset();
    this.ui.setAssist(this.assist.snapshot());
    this.ads.newRun();
    this.ui.hideAll();
    this.ui.showHud(true);
    this.startLevel(this.levelIndex);
  }

  startLevel(index) {
    this.mode = "puzzle";
    this.levelIndex = clamp(index, 0, LEVELS.length - 1);
    const lv = this.level;
    this.levelStartAt = performance.now();
    this.chainMult = 1;
    this.wrongCount = 0;
    this.matesFound = 0;
    this.posIndex = 0;
    this.fxList.length = 0;
    this.particles.length = 0;
    this.applyLevelRules(lv);
    this.state = "play";
    this.ui.showHud(true);
    // 横幅把「几步杀 + 只有将杀的着法才留下」摆在局面之前：回跳规则不写出来，玩家只会以为点不动
    const depth = Number(lv.mateDepth) || 1;
    this.ui.banner([
      t("banner.level", { n: lv.id }),
      t("banner.mateIn", { n: depth }),
      lv.tutorial ? t("banner.onlyMatesStay") : t(lv.hintKey)
    ].join(" · "), 1600);
    this.loadPosition(0);

    if (lv.tutorial) {
      this.guide = { stage: 1, done: false };
      this.ui.hint(true, t("guide.select"), this.guidePos("from"));
    } else {
      this.guide = { stage: 0, done: true };
      this.ui.hint(false);
    }
  }

  applyLevelRules(lv) {
    this.positions = [lv.fenA, lv.fenB, lv.fenC, lv.fenD, lv.fenE].filter(Boolean);
    const limit = Number(lv.timeLimit) || 0;
    this.timed = limit > 0;
    this.clockMax = limit;
    this.clock = this.timed ? limit : Infinity;
    this.stepBudget = Math.max(1, lv.moves || 2);
    applyMechanics(this, lv);
  }

  loadPosition(i) {
    this.posIndex = clamp(i, 0, this.positions.length - 1);
    this.st = parseFen(this.positions[this.posIndex]);
    this.remaining = Math.max(1, this.mech.multiStep);
    this.solutions = solutionMoves(this.st, this.remaining);
    this.movesLeft = this.stepBudget;
    this.selected = -1;
    this.legal = [];
    this.lastMove = null;
    this.hintMove = null;
    this.anim = null;
    this.reject = null;
    this.pendingPromo = null;
    this.capturedSum = 0;
    this.phase = "player";
    if (!this.solutions.length) console.warn(`[level ${this.level.id}] puzzle has no forced mate: position ${this.posIndex}`);
    this.syncHud();
  }

  /** 自由对局：整盘棋，人机深度由菜单选 */
  startFree(depth = 2) {
    this.mode = "free";
    this.freeDepth = clamp(Number(depth) || 2, 1, 3);
    this.st = parseFen(PLAY.startFen);
    this.positions = [PLAY.startFen];
    this.posIndex = 0;
    this.remaining = 0;
    this.solutions = [];
    this.fxList.length = 0;
    this.particles.length = 0;
    this.lastMove = null;
    this.selected = -1;
    this.legal = [];
    this.phase = "player";
    this.state = "play";
    this.levelStartAt = performance.now();
    this.ui.hideAll();
    this.ui.showHud(true);
    this.ui.hint(false);
    this.syncHud();
    this.ui.banner(t("banner.free"), 1800);
  }

  pause() {
    if (this.state !== "play") return;
    this.pausedPhase = this.phase;
    this.phase = "paused";
    this.state = "pause";
    this.ui.showPause(true);
  }

  resume() {
    if (this.state !== "pause") return;
    this.phase = this.pausedPhase || "player";
    this.state = "play";
    this.ui.showPause(false);
  }

  togglePause() {
    if (this.state === "play") this.pause();
    else if (this.state === "pause") this.resume();
  }

  _funnelPayload() {
    return {
      level: this.level.id, mode: this.mode, score: this.score, coins: this.coins,
      durationMs: Math.round(performance.now() - (this.levelStartAt || performance.now())),
      progress: this.goalTotal() ? Math.round((this.matesFound / this.goalTotal()) * 100) / 100 : 0,
      revived: !!this.revived
    };
  }

  goalTotal() {
    return this.mode === "puzzle" ? Math.max(1, this.level.goal || this.positions.length) : 1;
  }

  syncHud() {
    const lv = this.level;
    this.ui.setHud({
      level: lv.id, score: this.score, coins: this.coins,
      caught: this.matesFound, goal: this.goalTotal()
    });
  }

  // ---------------------------------------------------------------- 失败 / 结算
  gameOver(reason) {
    if (this.state === "over") return;
    this.state = "over";
    this.phase = "done";
    this.failReason = reason || "moves";
    this.best = Math.max(this.best, this.score);
    this.save();
    this.audio.play("lose");
    this.ads.gameOver(this._funnelPayload());
    this.ui.hint(false);
    const refresh = () => {
      const canRevive = this.ads.canShow(GAME.ads.revive);
      const canDouble = !canRevive && this.ads.canShow(GAME.ads.doubleCoins);
      this.ui.showOver({
        score: this.score, best: this.best, coins: this.coins,
        canRevive, canDouble, titleKey: this.failReason === "time" ? "over.timeout" : "over.title"
      });
      return canRevive || canDouble;
    };
    refresh();
    let polls = 0;
    clearInterval(this._pollOver);
    this._pollOver = setInterval(() => {
      polls += 1;
      if (this.state !== "over" || polls > 5 || refresh()) clearInterval(this._pollOver);
    }, 900);
  }

  /** 复活：+2 步预算并回 25% 钟，只在广告真看完后生效 */
  async revive() {
    const ok = await this.ads.rewarded(GAME.ads.revive);
    if (!ok) { this.ui.toast(t("toast.adFail")); return; }
    this.revived = true;
    this.ads.track("revive_used", this._funnelPayload());
    this.movesLeft = this.stepBudget + 2;
    if (this.timed) this.clock = Math.min(this.clockMax, this.clock + this.clockMax * 0.25);
    this.phase = "player";
    this.state = "play";
    this.selected = -1;
    this.legal = [];
    this.solutions = solutionMoves(this.st, this.remaining);
    this.ui.hideOver();
    this.ui.banner(t("ad.revive.title"), 1100);
    this.syncHud();
  }

  async doubleCoins() {
    const ok = await this.ads.rewarded(GAME.ads.doubleCoins);
    if (!ok) { this.ui.toast(t("toast.adFail")); return; }
    this.coins *= 2;
    this.save();
    this.ads.track("coins_doubled", { coins: this.coins, level: this.level.id });
    this.ui.showOver({
      score: this.score, best: this.best, coins: this.coins,
      canRevive: false, canDouble: false,
      titleKey: this.failReason === "time" ? "over.timeout" : "over.title"
    });
  }

  levelClear() {
    if (this.state !== "play") return;
    this.state = "clear";
    this.phase = "done";
    this.audio.play("win");
    this.best = Math.max(this.best, this.score);
    if (this.level.id >= 5) this.saved.freeUnlocked = true;   // 第一章打通 → 解锁自由对局（菜单可见的长期目标）
    this.save();
    this.ads.levelCleared(this._funnelPayload());
    this.ui.banner(t("banner.cleared", { n: this.level.id }), 1600);
    const next = () => {
      const n = this.levelIndex + 1 < LEVELS.length ? this.levelIndex + 1 : 0;
      this.levelIndex = n;
      this.save();
      this.startLevel(n);
    };
    const skip = (GAME.ads.interstitial && GAME.ads.interstitial.skipFirstLevels) ?? 3;
    if (this.level.id <= skip) { next(); return; }
    this.ads.interstitial(GAME.ads.stageClear).then(next);
  }

  // ---------------------------------------------------------------- 助攻（提示正解）
  async assistAction() {
    if (this.state !== "play" || this.phase !== "player") return;
    if (this.assist.canUse) { this.useAssist(); return; }
    if (!this.assist.canRefill) { this.ui.toast(t("assist.empty")); return; }
    const ok = await this.ads.rewarded(GAME.ads.assist);
    if (!ok) { this.ui.toast(t("toast.adFail")); return; }
    this.assist.refill();
    const snap = this.assist.snapshot();
    this.ui.setAssist(snap);
    this.ads.track("assist_refill", { level: this.level.id, refills: snap.refills });
    this.ui.banner(t("assist.refill", { n: snap.refillSize }), 1200);
    this.useAssist();
  }

  useAssist() {
    if (!this.assist.use() || !this.solutions.length) return false;
    const m = this.solutions[0];
    this.hintMove = { from: m.from, to: m.to, t: 3.2 };
    this.audio.play("hint");
    this.spawnFx("fx_hint_ring", this.cellCenter(m.from), 1.1);
    this.ui.setAssist(this.assist.snapshot());
    return true;
  }

  // ---------------------------------------------------------------- 商店 / 主题
  themes() { return PLAY.themes; }

  ownsTheme(id) { return (this.saved.owned || []).includes(id); }

  buyTheme(id) {
    const th = PLAY.themes.find((x) => x.id === id);
    if (!th) return false;
    if (this.ownsTheme(id)) { this.setTheme(id); return true; }
    if (this.coins < th.price) { this.ui.toast(t("toast.noCoins")); return false; }
    this.coins -= th.price;
    this.saved.owned.push(id);
    this.setTheme(id);
    this.audio.play("coin");
    this.ui.toast(t("toast.unlocked", { name: t(th.nameKey) }), 1600);
    return true;
  }

  setTheme(id) {
    if (!this.ownsTheme(id)) return false;
    this.themeId = id;
    this.save();
    return true;
  }

  // ---------------------------------------------------------------- 输入
  handleTap(dx, dy) {
    if (this.state !== "play" || this.phase !== "player") return;
    const idx = this.hitTest(dx, dy);
    if (idx < 0) { this.selected = -1; this.legal = []; return; }

    const target = this.legal.find((m) => m.to === idx);
    if (this.selected >= 0 && target) { this.playFromLegal(target); return; }

    const p = this.st.board[idx];
    if (!p || !isWhite(p) || this.st.turn !== "w") { this.selected = -1; this.legal = []; return; }

    let from = idx;
    const kingAlt = this.rookCastleKing(idx);       // 点车也等于点王（易位教学的手感兜底）
    if (kingAlt >= 0) from = kingAlt;

    const moves = legalMovesFrom(this.st, from);
    if (!moves.length) {
      this.selected = -1;
      this.legal = [];
      this.ui.toast(t("toast.noMoves"), 1200);
      return;
    }
    this.selected = from;
    this.legal = moves;
    this.audio.play("click");
    if (this.guide.stage === 1) {
      this.guide.stage = 2;
      this.ui.hint(true, t("guide.target"), this.guidePos("to"));
    }
  }

  rookCastleKing(rookIdx) {
    const white = this.st.turn === "w";
    const home = white ? 60 : 4;
    if (this.st.board[home] !== "K") return -1;
    const rooks = white ? [56, 63] : [0, 7];
    if (!rooks.includes(rookIdx) || this.st.board[rookIdx] !== "R") return -1;
    const castles = legalMovesFrom(this.st, home).filter((m) => m.castle);
    const ok = castles.some((m) =>
      (m.castle === "k" && rookIdx === home + 3) || (m.castle === "q" && rookIdx === home - 4));
    return ok ? home : -1;
  }

  playFromLegal(target) {
    const matches = this.legal.filter((m) => m.to === target.to);
    if (!matches.length) return;
    if (matches.length > 1 && matches[0].promo) {   // 升变四选一
      this.pendingPromo = matches;
      this.phase = "promo";
      this.ui.showPromo(true, matches[0].piece);
      return;
    }
    this.commitPlayerMove(matches[0]);
  }

  choosePromo(letter) {
    const list = this.pendingPromo || [];
    this.pendingPromo = null;
    this.ui.showPromo(false);
    const m = list.find((x) => (x.promo || "").toLowerCase() === letter);
    if (!m) { this.phase = "player"; return; }
    this.commitPlayerMove(m);
  }

  commitPlayerMove(m) {
    this.selected = -1;
    this.legal = [];
    this.hintMove = null;
    this.startAnim(m, false);
  }

  startAnim(m, isAi) {
    this.anim = {
      move: m, isAi: !!isAi, t: 0, dur: PLAY.moveAnimSec,
      from: this.cellCenter(m.from), to: this.cellCenter(m.to), piece: m.piece
    };
    this.phase = "anim";
  }

  // ---------------------------------------------------------------- 主循环
  update(dt) {
    const taps = this.input && this.input.drainTaps ? this.input.drainTaps() : [];
    for (const p of taps) this.handleTap(p.x, p.y);

    this.time += dt;
    for (const s of this.sprites.values()) s.update(dt);
    this.updateFx(dt);

    if (this.state !== "play") return;

    if (this.hintMove) {
      this.hintMove.t -= dt;
      if (this.hintMove.t <= 0) this.hintMove = null;
    }

    if (this.timed && this.phase === "player" && this.mode === "puzzle") {
      this.clock -= dt * (this.mech.timePressure || 1);
      if (this.clock <= 0) { this.clock = 0; this.gameOver("time"); return; }
    }

    if (this.phase === "anim") {
      this.anim.t += dt;
      if (this.anim.t >= this.anim.dur) this.finishAnim();
      return;
    }

    if (this.phase === "ai") {
      this.aiTimer -= dt;
      if (this.aiTimer <= 0) this.makeAiMove();
    }
  }

  finishAnim() {
    const { move, isAi } = this.anim;
    this.anim = null;
    if (move.revert) { this.finishReject(); return; }
    this.lastMove = move;
    const before = this.st;
    this.st = applyMove(before, move);
    if (move.capture) {
      this.audio.play("capture");
      this.spawnFx("fx_capture_poof", this.cellCenter(move.to), 1);
      if (!isAi) this.capturedSum += (PLAY.pieceValues || {})[move.capture.toLowerCase()] || 0;
    } else if (move.castle) {
      this.audio.play("castle");
    } else if (move.promo) {
      this.audio.play("promote");
      this.spawnFx("fx_promote_sparkle", this.cellCenter(move.to), 1.15);
    } else {
      this.audio.play("move");
    }

    if (isAi) {
      if (this.mode === "free") this.freeAfterAi();
      else this.afterAiMove();
      return;
    }
    if (this.mode === "free") { this.freeAfterPlayer(); return; }

    const blackStuck = !genMoves(this.st).length;
    if (blackStuck && inCheck(this.st, "b")) { this.onMateFound(move); return; }
    if (blackStuck) {                               // 逼和：本步无效，滑回原格
      this.beginReject(before, move, "stalemate");
      return;
    }
    const wasSolution = this.solutions.some((s) => sameMove(s, move));
    if (!wasSolution) { this.beginReject(before, move, "notMate"); return; }
    this.advanceAfterSolution();
  }

  /** 正解但还没将杀：黑方用搜索应招，然后重新求解剩余深度 */
  advanceAfterSolution() {
    this.remaining = Math.max(1, this.remaining - 1);
    this.solutions = solutionMoves(this.st, this.remaining);
    this.phase = "ai";
    this.aiTimer = PLAY.aiThinkSec;
    this.syncHud();
  }

  makeAiMove() {
    const m = bestMove(this.st, this.level.aiDepth || 2) || genMoves(this.st)[0];
    if (!m) { this.onMateFound(this.lastMove); return; }
    this.startAnim(m, true);
  }

  afterAiMove() {
    if (!this.solutions.length) {                  // 引擎找不到强制杀：按过关处理，不冤枉玩家
      this.onMateFound(this.lastMove);
      return;
    }
    if (inCheck(this.st, "w")) {
      this.audio.play("check");
      this.spawnFx("fx_check_warn", this.cellCenter(findKing(this.st.board, "w")), 0.9);
    }
    this.phase = "player";
    this.syncHud();
  }

  /** 无效着法：先把子滑回原格，结算留到 finishReject，避免「瞬移回原位」被当成点击没反应 */
  beginReject(before, move, reason) {
    this.reject = { before, reason };
    const back = { from: move.to, to: move.from, piece: this.st.board[move.to] || move.piece, revert: true };
    this.anim = {
      move: back, isAi: false, t: 0, dur: PLAY.revertSec,
      from: this.cellCenter(back.from), to: this.cellCenter(back.to), piece: back.piece
    };
    this.phase = "anim";
  }

  /** 非正解：免费回退（failSafe / rampage）或扣一步 */
  finishReject() {
    const job = this.reject || {};
    this.reject = null;
    this.st = job.before || this.st;
    this.lastMove = null;
    this.phase = "player";
    if (job.reason === "stalemate") {
      this.ui.toast(t("toast.stalemate"), 1600);
      return;
    }
    const free = !!this.level.failSafe || this.mech.undoFree;
    this.wrongCount += 1;
    const teach = this.wrongCount === 1 ? ` · ${t("banner.onlyMatesStay")}` : "";
    if (!free) {
      this.movesLeft -= 1;
      this.chainMult = 1;
      this.audio.play("lose");
      if (this.movesLeft <= 0) { this.gameOver("moves"); return; }
      this.ui.toast(t("toast.notMate", { n: this.movesLeft }) + teach, 1800);
    } else {
      this.audio.play("check");
      this.ui.toast(t("toast.tryAgain") + teach, 1700);
    }
    this.solutions = solutionMoves(this.st, this.remaining);
    if (this.guide.stage === 2) this.ui.hint(true, t("guide.target"), this.guidePos("to"));
    this.syncHud();
  }

  onMateFound(move) {
    const lv = this.level;
    const timeFrac = this.timed ? clamp(this.clock / this.clockMax, 0, 1) : 0.5;
    let gain = (lv.coinsBase || PLAY.coinsBase) + Math.round((lv.timeBonus ?? PLAY.timeBonus) * timeFrac);
    if (this.mech.captureBonus && move && move.capture) gain += this.mech.captureBonus;
    if (this.mech.fork && move && move.piece.toLowerCase() === "n" && this.isFork(move)) gain += PLAY.forkBonus;
    if (this.mech.sweep) gain += Math.round(this.capturedSum * PLAY.sweepRate);
    gain = Math.round(gain * this.chainMult * this.mech.coinsMult);

    this.coins += gain;
    this.score += Math.round(PLAY.mateScore * this.chainMult);
    this.matesFound += 1;
    this.best = Math.max(this.best, this.score);
    this.audio.play("mate");
    const kingSq = findKing(this.st.board, "b");
    this.spawnFx("fx_mate_burst", kingSq >= 0 ? this.cellCenter(kingSq) : { x: W / 2, y: H / 2 }, this.mech.showcase ? 1.5 : 1.1);
    if (this.mech.showcase && !this.reduced) this.shake = 1;
    this.ui.toast(t("toast.mateCoins", { n: gain }), 1600);
    if (this.guide.stage === 2) {
      this.guide.stage = 3;
      this.guide.done = true;
      this.ui.hint(true, t("guide.done"), kingSq >= 0 ? this.cellCenter(kingSq) : this.guidePos("to"));
    }
    this.phase = "done";
    this.syncHud();
    this.save();

    if (this.matesFound >= this.goalTotal()) {
      setTimeout(() => { if (this.state === "play") this.levelClear(); }, 900);
      return;
    }
    this.chainMult = this.mech.chain ? Math.min(3, this.chainMult + PLAY.chainStep) : 1;
    setTimeout(() => {
      if (this.state !== "play") return;
      if (!this.mech.chain) this.ui.banner(t("banner.next"), 1100);
      this.loadPosition(this.posIndex + 1);
    }, 900);
  }

  isFork(move) {
    const b = this.st.board;
    const k = findKing(b, "b");
    if (k < 0) return false;
    const f = move.to & 7, r = move.to >> 3;
    const hits = [];
    for (const [df, dr] of [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]]) {
      const cf = f + df, cr = r + dr;
      if (cf >= 0 && cf < 8 && cr >= 0 && cr < 8) hits.push(cr * 8 + cf);
    }
    return hits.includes(k) && hits.filter((sq) => b[sq] && !isWhite(b[sq]) && "rqb".includes(b[sq])).length >= 1;
  }

  // ---------------------------------------------------------------- 自由对局
  freeAfterPlayer() {
    const s = status(this.st);
    if (s === "checkmate") { this.freeWin(); return; }
    if (s === "stalemate" || s === "draw50") { this.freeDraw(); return; }
    if (s === "check") {
      this.audio.play("check");
      this.spawnFx("fx_check_warn", this.cellCenter(findKing(this.st.board, "b")), 0.9);
    }
    this.phase = "ai";
    this.aiTimer = PLAY.aiThinkSec;
  }

  freeAfterAi() {
    const s = status(this.st);
    if (s === "checkmate") { this.gameOver("mate"); return; }
    if (s === "stalemate" || s === "draw50") { this.freeDraw(); return; }
    if (s === "check") {
      this.audio.play("check");
      this.spawnFx("fx_check_warn", this.cellCenter(findKing(this.st.board, "w")), 0.9);
    }
    this.phase = "player";
  }

  freeWin() {
    const gain = PLAY.freeWinCoins;
    this.coins += gain;
    this.score += gain;
    this.best = Math.max(this.best, this.score);
    this.saved.freeUnlocked = true;
    this.state = "clear";
    this.phase = "done";
    this.save();
    this.audio.play("win");
    this.ads.levelCleared(this._funnelPayload());
    this.ui.banner(t("banner.freeWin", { n: gain }), 2400);
    setTimeout(() => this.startRun(), 1800);
  }

  freeDraw() {
    this.state = "clear";
    this.phase = "done";
    this.audio.play("win");
    this.ui.banner(t("banner.draw"), 2000);
    setTimeout(() => {
      this.state = "menu";
      this.ui.showMenu(true);
      this.ui.showHud(false);
    }, 1800);
  }

  // ---------------------------------------------------------------- 特效
  fxFrames(name) {
    if (this.fxCache.has(name)) return this.fxCache.get(name);
    const def = (this.manifest.fx || {})[name];
    const out = [];
    if (def) {
      const dir = this.manifest.dir || "assets/images/frames/";
      const ext = this.manifest.ext || "webp";
      for (let i = 1; i <= Number(def.frames || 0); i += 1) {
        const img = this.images.get(fxUrl(dir, name, i, ext));
        if (img) out.push(img);
      }
    }
    this.fxCache.set(name, out);
    return out;
  }

  spawnFx(name, pos, scale = 1) {
    const frames = this.fxFrames(name);
    if (!frames.length) return;
    const def = (this.manifest.fx || {})[name] || {};
    this.fxList.push({ name, frames, i: 0, t: 0, fps: Number(def.fps) || 12, x: pos.x, y: pos.y, scale });
  }

  updateFx(dt) {
    for (let i = this.fxList.length - 1; i >= 0; i -= 1) {
      const f = this.fxList[i];
      f.t += dt;
      f.i = Math.floor(f.t * f.fps);
      if (f.i >= f.frames.length) this.fxList.splice(i, 1);
    }
    for (let i = this.particles.length - 1; i >= 0; i -= 1) {
      const p = this.particles[i];
      p.x += p.vx * dt; p.y += p.vy * dt; p.vy += 700 * dt; p.life -= dt;
      if (p.life <= 0) this.particles.splice(i, 1);
    }
    if (this.shake > 0) this.shake = Math.max(0, this.shake - dt * 2.6);
  }

  spriteFor(piece) {
    const name = (isWhite(piece) ? "w" : "b") + PIECE_KIND[piece.toLowerCase()];
    if (!this.sprites.has(name)) {
      this.sprites.set(name, new Sprite(this.animator, name, "idle", { scale: PLAY.pieceScale }));
    }
    return this.sprites.get(name);
  }

  // ---------------------------------------------------------------- 渲染
  render() {
    const ctx = this.ctx;
    const px = this.px || 1;
    ctx.setTransform(px, 0, 0, px, 0, 0);
    ctx.clearRect(0, 0, this.vw || W, this.vh || H);
    ctx.save();
    if (this.viewport) ctx.translate(this.viewport.state.ox, this.viewport.state.oy);
    const s = this.viewport ? this.viewport.scale : 1;
    ctx.scale(s, s);
    if (this.shake > 0 && !this.reduced) {
      ctx.translate((Math.random() - 0.5) * 8 * this.shake, (Math.random() - 0.5) * 8 * this.shake);
    }

    this.drawBackground(ctx);
    if (this.state === "menu") { ctx.restore(); return; }

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, W, H);
    ctx.clip();
    this.drawBoard(ctx);
    this.drawOverlays(ctx);
    this.drawPieces(ctx);
    this.drawAnim(ctx);
    this.drawFx(ctx);
    this.drawPanel(ctx);
    ctx.restore();
  }

  drawBackground(ctx) {
    const v = (this.viewport && this.viewport.vis) || { x0: 0, y0: 0, x1: W, y1: H };
    const file = this.state === "menu" ? PLAY.bgMenu : PLAY.bgGame;
    const img = this.images.get(GAME.images.dir + file);
    const bw = v.x1 - v.x0, bh = v.y1 - v.y0;
    // 底漆只在背景图缺席时铺：图是按 cover 取的，一定盖满出血矩形，先刷一遍等于整屏多写一次
    if (!img) {
      ctx.fillStyle = PLAY.bgTint;
      ctx.fillRect(v.x0, v.y0, bw, bh);
    }
    if (img) {
      const k = Math.max(bw / img.naturalWidth, bh / img.naturalHeight);
      const w = img.naturalWidth * k, h = img.naturalHeight * k;
      ctx.drawImage(img, v.x0 + (bw - w) / 2, v.y0 + (bh - h) / 2, w, h);
    }
    // 活背景：两团缓慢漂移的光斑（低幅，不抢棋盘）
    // 只填充半径内的矩形：半径外 alpha=0，铺满整屏等于白刷两遍（2.6 倍屏上一帧多刷 400 万像素）
    for (let i = 0; i < 2; i += 1) {
      const cx = v.x0 + bw * (0.22 + 0.55 * i) + Math.sin(this.time * 0.18 + i * 2.1) * 60;
      const cy = v.y0 + bh * 0.35 + Math.cos(this.time * 0.14 + i * 1.3) * 40;
      const r = 300;
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
      g.addColorStop(0, i ? "rgba(255,214,140,.20)" : "rgba(150,200,255,.18)");
      g.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = g;
      const x0 = Math.max(v.x0, cx - r);
      const y0 = Math.max(v.y0, cy - r);
      const x1 = Math.min(v.x1, cx + r);
      const y1 = Math.min(v.y1, cy + r);
      if (x1 > x0 && y1 > y0) ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    }
  }

  theme() {
    const list = PLAY.themes;
    return list.find((x) => x.id === this.themeId) || list[0];
  }

  drawBoard(ctx) {
    const th = this.theme();
    ctx.save();
    ctx.fillStyle = "rgba(18,12,8,.34)";
    roundRect(ctx, PLAY.boardX - 2, PLAY.boardY - 2, BOARD + 24, BOARD + 24, 14);
    ctx.fill();
    ctx.fillStyle = th.frame;
    roundRect(ctx, PLAY.boardX - 12, PLAY.boardY - 12, BOARD + 24, BOARD + 24, 14);
    ctx.fill();
    ctx.strokeStyle = th.frameEdge;
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.restore();

    for (let i = 0; i < 64; i += 1) {
      const c = this.cellOf(i);
      const light = (((i & 7) + (i >> 3)) % 2) === 0;
      ctx.fillStyle = light ? th.light : th.dark;
      ctx.fillRect(c.x, c.y, CELL, CELL);
      ctx.fillStyle = light ? "rgba(255,255,255,.14)" : "rgba(255,255,255,.07)";
      ctx.fillRect(c.x, c.y, CELL, 6);
    }
  }

  drawOverlays(ctx) {
    if (this.lastMove) {
      for (const sq of [this.lastMove.from, this.lastMove.to]) {
        const c = this.cellOf(sq);
        ctx.fillStyle = "rgba(255,209,102,.30)";
        ctx.fillRect(c.x, c.y, CELL, CELL);
      }
    }
    if (this.selected >= 0) {
      const c = this.cellOf(this.selected);
      ctx.strokeStyle = "#ffd166";
      ctx.lineWidth = 5;
      ctx.strokeRect(c.x + 3, c.y + 3, CELL - 6, CELL - 6);
    }
    if (this.phase === "player" && this.mode === "puzzle" && this.hintMove) {
      const pulse = (0.45 + 0.35 * Math.sin(this.time * 6)).toFixed(2);
      for (const sq of [this.hintMove.from, this.hintMove.to]) {
        const c = this.cellOf(sq);
        ctx.strokeStyle = `rgba(122,209,255,${pulse})`;
        ctx.lineWidth = 6;
        ctx.strokeRect(c.x + 4, c.y + 4, CELL - 8, CELL - 8);
      }
    }
    if (this.guide.stage === 2 && this.solutions.length) {   // 教学关：让「发光的格子」真的是正解格
      const c = this.cellOf(this.solutions[0].to);
      const pulse = (0.5 + 0.35 * Math.sin(this.time * 6)).toFixed(2);
      ctx.strokeStyle = `rgba(255,209,102,${pulse})`;
      ctx.lineWidth = 7;
      ctx.strokeRect(c.x + 4, c.y + 4, CELL - 8, CELL - 8);
    }
    for (const m of this.legal) {
      const p = this.cellCenter(m.to);
      if (m.capture || m.ep) {
        ctx.strokeStyle = "rgba(239,71,111,.9)";
        ctx.lineWidth = 6;
        ctx.beginPath();
        ctx.arc(p.x, p.y, CELL * 0.42, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        ctx.fillStyle = "rgba(126,214,150,.85)";
        ctx.beginPath();
        ctx.arc(p.x, p.y, CELL * 0.16, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    if (this.state === "play" && inCheck(this.st, this.st.turn)) {
      const k = findKing(this.st.board, this.st.turn);
      if (k >= 0) {
        const c = this.cellOf(k);
        ctx.fillStyle = "rgba(239,71,111,.35)";
        ctx.fillRect(c.x, c.y, CELL, CELL);
      }
    }
    // trap 机制：把黑王剩余逃生格数显出来（「堵死逃生格」这个教学点的可视化）
    if (this.mech.trap && this.phase === "player" && this.mode === "puzzle") {
      const k = findKing(this.st.board, "b");
      if (k >= 0) {
        const air = legalMovesFrom({ ...this.st, turn: "b" }, k).length;
        const c = this.cellOf(k);
        ctx.font = "900 22px 'Baloo 2', Nunito, system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.fillStyle = "rgba(20,12,8,.8)";
        ctx.fillText(String(air), c.x + CELL - 14, c.y + 26);
      }
    }
  }

  drawPieces(ctx) {
    const hidden = this.anim ? this.animHiddenSquares(this.anim.move) : [];
    for (let i = 0; i < 64; i += 1) {
      const p = this.st.board[i];
      if (!p || hidden.includes(i)) continue;
      this.drawPiece(ctx, p, this.cellCenter(i));
    }
  }

  /** 动画期间不单独绘制的格子：移动的子 + 易位里跟着跳的车 */
  animHiddenSquares(m) {
    const out = [m.from];
    if (m.castle) {
      const home = isWhite(m.piece) ? 60 : 4;
      out.push(m.castle === "k" ? home + 3 : home - 4);
    }
    return out;
  }

  drawPiece(ctx, piece, pos) {
    const sp = this.spriteFor(piece);
    if (!sp.frames.length) {                         // 素材缺失兜底：色块 + 字母，游戏仍可玩
      ctx.fillStyle = isWhite(piece) ? "#f2e6cf" : "#2f2a38";
      ctx.strokeStyle = "#3a2c1f";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(pos.x, pos.y - 4, CELL * 0.3, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#2b1d12";
      ctx.font = "900 26px 'Baloo 2', system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(piece.toUpperCase(), pos.x, pos.y + 6);
      return;
    }
    ctx.fillStyle = "rgba(20,12,8,.20)";
    ctx.beginPath();
    ctx.ellipse(pos.x, pos.y + 4, CELL * 0.3, CELL * 0.1, 0, 0, Math.PI * 2);
    ctx.fill();
    sp.draw(ctx, pos.x, pos.y + 8);
  }

  drawAnim(ctx) {
    const a = this.anim;
    if (!a) return;
    const k = clamp(a.t / a.dur, 0, 1);
    const e = 1 - (1 - k) * (1 - k);
    const x = a.from.x + (a.to.x - a.from.x) * e;
    const y = a.from.y + (a.to.y - a.from.y) * e - Math.sin(Math.PI * k) * CELL * 0.35;
    const p = this.cellOf(a.move.to);
    ctx.fillStyle = "rgba(20,12,8,.18)";
    ctx.beginPath();
    ctx.ellipse(p.x + CELL / 2, p.y + CELL - 10, CELL * 0.26, CELL * 0.08, 0, 0, Math.PI * 2);
    ctx.fill();
    this.drawPiece(ctx, a.piece, { x, y });
    if (a.move.castle) {
      const home = isWhite(a.move.piece) ? 60 : 4;
      const rookFrom = a.move.castle === "k" ? home + 3 : home - 4;
      const rookTo = a.move.castle === "k" ? home + 1 : home - 1;
      const rf = this.cellCenter(rookFrom), rt = this.cellCenter(rookTo);
      const rp = {
        x: rf.x + (rt.x - rf.x) * e,
        y: rf.y + (rt.y - rf.y) * e - Math.sin(Math.PI * k) * CELL * 0.22
      };
      this.drawPiece(ctx, isWhite(a.move.piece) ? "R" : "r", rp);
    }
  }

  drawFx(ctx) {
    for (const f of this.fxList) {
      const img = f.frames[Math.min(f.i, f.frames.length - 1)];
      if (!img) continue;
      const size = CELL * 2.1 * f.scale;
      ctx.drawImage(img, f.x - size / 2, f.y - size / 2, size, size);
    }
    for (const pt of this.particles) {
      ctx.globalAlpha = clamp(pt.life * 2, 0, 1);
      ctx.fillStyle = pt.color;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pt.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  /** 右侧信息栏：谜题进度 / 剩余杀数 / 棋钟 / 步数 / 链式倍率 / 思考状态 */
  drawPanel(ctx) {
    const x = PLAY.panelX;
    const w = PLAY.panelW;
    const py = PLAY.panelY;
    ctx.save();
    const g = ctx.createLinearGradient(x, py, x, H - 24);
    g.addColorStop(0, "#1b1321");
    g.addColorStop(1, "#312539");
    ctx.fillStyle = g;
    roundRect(ctx, x, py, w, H - 24 - py, 16);
    ctx.fill();
    ctx.strokeStyle = "rgba(255,209,102,.35)";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = "rgba(255,255,255,.06)";
    roundRect(ctx, x + 10, py + 10, w - 20, 24, 8);
    ctx.fill();

    ctx.textAlign = "left";
    let y = py + 50;
    const label = (s) => {
      ctx.font = "700 15px 'Baloo 2', Nunito, system-ui, sans-serif";
      ctx.fillStyle = "rgba(255,255,255,.55)";
      ctx.fillText(String(s).toUpperCase(), x + 24, y);
      y += 8;
    };
    const value = (s, color = "#fff2d0", size = 32) => {
      ctx.font = `900 ${size}px 'Baloo 2', Nunito, system-ui, sans-serif`;
      ctx.fillStyle = color;
      ctx.fillText(s, x + 24, y + size);
      y += size + 18;
    };

    if (this.mode === "puzzle") {
      label(t("panel.puzzle"));
      value(`${this.posIndex + 1}/${this.positions.length}`, "#ffffff", 30);
      label(t("panel.matein"));
      value(String(this.remaining), this.remaining > 1 ? "#ff9f5a" : "#ffd166", 30);
      label(t("panel.clock"));
      value(this.timed ? fmtTime(this.clock) : "∞", this.timed && this.clock < this.clockMax * 0.25 ? "#ff6b6b" : "#ffffff", 34);
      label(t("panel.steps"));
      value(String(this.movesLeft), this.movesLeft <= 1 ? "#ff9f5a" : "#ffffff", 28);
      if (this.mech.chain) { label(t("panel.chain")); value(`x${this.chainMult.toFixed(2)}`, "#7ad1ff", 26); }
      ctx.font = "800 18px 'Baloo 2', system-ui, sans-serif";
      if (this.phase === "ai") {
        ctx.fillStyle = "rgba(122,209,255,.92)";
        ctx.fillText(`${t("panel.thinking")}${".".repeat(1 + Math.floor(this.time * 3) % 3)}`, x + 24, H - 58);
      } else if (this.phase === "player") {
        ctx.fillStyle = "rgba(255,242,208,.88)";
        ctx.fillText(t("panel.yourmove"), x + 24, H - 58);
      }
    } else {
      label(t("panel.mode"));
      value(t(`free.diff${this.freeDepth}`), "#ffd166", 26);
      label(t("panel.turn"));
      value(this.st.turn === "w" ? t("panel.you") : t("panel.ai"), "#ffffff", 28);
      label(t("panel.status"));
      value(t(`status.${status(this.st)}`), "#ff9f5a", 24);
      if (this.phase === "ai") {
        ctx.font = "800 18px 'Baloo 2', system-ui, sans-serif";
        ctx.fillStyle = "rgba(122,209,255,.92)";
        ctx.fillText(t("panel.thinking"), x + 24, H - 58);
      }
    }
    ctx.restore();
  }

  // ---------------------------------------------------------------- 调试与冒烟契约
  snapshot() {
    const lv = this.level;
    const mates = this.solutions.slice(0, 3).map((m) => {
      const a = this.cellCenter(m.from), b = this.cellCenter(m.to);
      const ca = this.toClient(m.from), cb = this.toClient(m.to);
      return {
        uci: moveToUci(m), from: m.from, to: m.to,
        player: { x: Math.round(a.x), y: Math.round(a.y) },
        target: { x: Math.round(b.x), y: Math.round(b.y) },
        client: { fx: ca.x, fy: ca.y, tx: cb.x, ty: cb.y }
      };
    });
    const items = [];
    for (let i = 0; i < 64; i += 1) {
      if (!this.st.board[i]) continue;
      const c = this.cellCenter(i);
      items.push({ x: Math.round(c.x), y: Math.round(c.y), kind: isWhite(this.st.board[i]) ? "white" : "black" });
    }
    const sel = this.selected >= 0 ? this.cellCenter(this.selected) : (items[items.length - 1] || { x: 0, y: 0 });
    return {
      state: this.state, mode: this.mode, phase: this.phase,
      level: lv.id, levelIndex: this.levelIndex, chapter: lv.chapter || 1,
      score: this.score, best: this.best, coins: this.coins,
      caught: this.matesFound, goal: this.goalTotal(),
      progress: clamp(this.matesFound / this.goalTotal(), 0, 1),
      lives: this.movesLeft, timeLeft: this.timed ? Math.round(this.clock) : 999,
      turn: this.st.turn, position: this.posIndex + 1, positions: this.positions.length,
      player: { x: Math.round(sel.x), y: Math.round(sel.y) },
      items, mates,
      board: this.st.board.map((x) => x || ".").join("")
    };
  }
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}
