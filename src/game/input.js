// src/game/input.js — 点选输入（棋盘游戏）：指针点击 → 逻辑坐标；键盘只保留暂停。
// 触屏与鼠标共用同一条 onTap 通路；引导推进读 used 标记。
import { GAME } from "config/game.config.js";

const PAUSE = new Set(["Escape", "p", "P"]);

export class Input {
  constructor(stageEl, { onPause, onFirstAction, viewport = null } = {}) {
    this.stage = stageEl;
    this.onPause = onPause;
    this.onFirstAction = onFirstAction;
    this.viewport = viewport;
    this.used = false;
    this.taps = [];            // 本帧待消费的点击（逻辑坐标），游戏 update() 里取走
    this._bind();
  }

  _markUsed() {
    if (this.used) return;
    this.used = true;
    if (this.onFirstAction) this.onFirstAction();
  }

  /** 客户区坐标 → 1280×720 逻辑坐标（穿过视口映射层） */
  toDesign(clientX, clientY) {
    const canvas = this.stage.querySelector("canvas") || this.stage;
    const r = canvas.getBoundingClientRect();
    const px = (this.viewport && this.viewport.pixelRatio) || 1;
    const st = this.viewport ? this.viewport.state : { ox: 0, oy: 0, scale: 1, vw: GAME.design.width, vh: GAME.design.height };
    const sx = st.vw / Math.max(r.width, 1);
    const sy = st.vh / Math.max(r.height, 1);
    const cssX = (clientX - r.left) * sx;
    const cssY = (clientY - r.top) * sy;
    return {
      x: (cssX - st.ox) / st.scale,
      y: (cssY - st.oy) / st.scale
    };
  }

  _bind() {
    this._onKeyDown = (e) => {
      if (PAUSE.has(e.key)) { if (this.onPause) this.onPause(); e.preventDefault(); }
    };
    window.addEventListener("keydown", this._onKeyDown);

    const canvas = this.stage.querySelector("canvas") || this.stage;
    this._onDown = (e) => {
      if (e.target.closest && e.target.closest("button")) return;
      const p = this.toDesign(e.clientX, e.clientY);
      this.taps.push(p);
      this._markUsed();
    };
    canvas.addEventListener("pointerdown", this._onDown);
  }

  /** 游戏侧每帧消费点击队列 */
  drainTaps() {
    const out = this.taps;
    this.taps = [];
    return out;
  }

  destroy() {
    window.removeEventListener("keydown", this._onKeyDown);
  }
}

export function isTouchDevice() {
  return (navigator.maxTouchPoints || 0) > 0 || "ontouchstart" in window;
}
