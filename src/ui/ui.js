// src/ui/ui.js — 全部 UI 组件（HUD / 开屏 / 覆盖层 / 引导 / 提示）
// 原则：结构在 index.html，文字全部走 t()，样式全在 styles.css；动态列表用 createElement，禁止 innerHTML 拼接。
// 本作交互只有「点格子」，所以没有方向键图例与触屏摇杆；引导用游戏内手势气泡三段推进。
import { t, applyStatic } from "core/i18n.js";

const $ = (id) => document.getElementById(id);

/** 升变四选一的字形：白棋用实心轮廓字形，黑棋用另一套，避免只画白方 */
const PROMO_GLYPH = {
  w: { q: "♕", r: "♖", b: "♗", n: "♘" },
  b: { q: "♛", r: "♜", b: "♝", n: "♞" }
};

const promoSide = (piece) => (typeof piece === "string" && piece === piece.toLowerCase() ? "b" : "w");

export class UI {
  constructor() {
    this.el = {
      boot: $("boot"), bootFill: $("boot-fill"), bootPct: $("boot-pct"), bootTip: $("boot-tip"),
      hud: $("hud"), level: $("hud-level"), score: $("hud-score"), coins: $("hud-coins"),
      goal: $("hud-goal"), barFill: $("hud-bar-fill"),
      hint: $("hint"), hintText: $("hint-text"),
      toast: $("toast"), banner: $("banner"),
      menu: $("ov-menu"), menuTitle: $("menu-title"),
      menuBest: $("menu-best"), menuCoins: $("menu-coins"), menuProgress: $("menu-progress"),
      btnPlay: $("btn-play"), btnFree: $("btn-free"), btnShop: $("btn-shop"),
      pause: $("ov-pause"), btnResume: $("btn-resume"), btnQuit: $("btn-quit"),
      over: $("ov-over"), overTitle: $("over-title"),
      overScore: $("over-score"), overBest: $("over-best"), overCoins: $("over-coins"),
      btnRevive: $("btn-revive"), btnDouble: $("btn-double"), btnRetry: $("btn-retry"), btnHome: $("btn-home"),
      promo: $("ov-promo"), promoGrid: document.querySelector(".promo-grid"),
      diff: $("ov-diff"), diffBack: $("btn-diff-back"),
      shop: $("ov-shop"), shopList: $("shop-list"), shopClose: $("btn-shop-close"),
      btnAssist: $("btn-assist"), assistBadge: $("assist-badge"),
      btnPause: $("btn-pause"), btnSound: $("btn-sound")
    };
    this._handlers = new Map();
    this._bannerTimer = 0;
    this._toastTimer = 0;
    applyStatic(document);
    this._bind();
  }

  on(name, fn) {
    if (!this._handlers.has(name)) this._handlers.set(name, []);
    this._handlers.get(name).push(fn);
    return this;
  }

  _emit(name, data) {
    for (const fn of this._handlers.get(name) || []) fn(data);
  }

  _bind() {
    const click = (el, name, map) => {
      if (!el) return;
      el.addEventListener("click", (e) => {
        e.preventDefault();
        this._emit(name, map ? map(e.currentTarget) : undefined);
      });
    };
    click(this.el.btnPlay, "play");
    click(this.el.btnFree, "free");
    click(this.el.btnShop, "shop");
    click(this.el.btnResume, "resume");
    click(this.el.btnQuit, "home");
    click(this.el.btnRetry, "retry");
    click(this.el.btnHome, "home");
    click(this.el.btnRevive, "revive");
    click(this.el.btnDouble, "double");
    click(this.el.btnAssist, "assist");
    click(this.el.btnPause, "pause");
    click(this.el.btnSound, "sound");
    click(this.el.diffBack, "back");
    click(this.el.shopClose, "back");

    // 升变 / 难度：一组按钮共用一条通路，值从 data-* 读，不写死在 JS 里
    if (this.el.promoGrid) {
      this.el.promoGrid.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-promo]");
        if (!btn) return;
        e.preventDefault();
        this._emit("promo", btn.getAttribute("data-promo"));
      });
    }
    if (this.el.diff) {
      this.el.diff.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-depth]");
        if (!btn) return;
        e.preventDefault();
        this._emit("difficulty", Number(btn.getAttribute("data-depth")));
      });
    }
    if (this.el.shopList) {
      this.el.shopList.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-theme]");
        if (!btn) return;
        e.preventDefault();
        this._emit("theme", btn.getAttribute("data-theme"));
      });
    }
  }

  // ---------------------------------------------------------------- 开屏
  /** 真实进度：0..1 → 数字百分比 + 进度条（禁止静态假进度） */
  setBoot(p) {
    const pct = Math.max(0, Math.min(1, Number(p) || 0));
    const n = Math.round(pct * 100);
    if (this.el.bootPct) this.el.bootPct.textContent = String(n);
    if (this.el.bootFill) this.el.bootFill.style.width = `${n}%`;
  }

  bootDone() {
    if (!this.el.boot) return;
    this.el.boot.classList.add("is-done");
    setTimeout(() => { this.el.boot.hidden = true; }, 500);
  }

  // ---------------------------------------------------------------- HUD
  showHud(on = true) {
    if (this.el.hud) this.el.hud.hidden = !on;
  }

  setHud({ level = 1, score = 0, coins = 0, caught = 0, goal = 1 } = {}) {
    if (this.el.level) this.el.level.textContent = String(level);
    if (this.el.score) this.el.score.textContent = String(score);
    if (this.el.coins) this.el.coins.textContent = String(coins);
    if (this.el.goal) this.el.goal.textContent = `${Math.min(caught, goal)}/${goal}`;
    if (this.el.barFill) {
      const frac = Math.max(0, Math.min(1, caught / Math.max(goal, 1)));
      this.el.barFill.style.width = `${Math.round(frac * 100)}%`;
    }
  }

  /**
   * 助攻按钮三态（次数常显，用光不消失）：
   *   ready  有次数 → 徽标显示剩余数，点击消耗
   *   refill 用光且还有补充额度 → 徽标显示 +N，点击走激励视频
   *   empty  本局补充额度用尽 → 禁用，徽标显示 0
   */
  setAssist({ left = 0, canRefill = false, refillSize = 3 } = {}) {
    const btn = this.el.btnAssist;
    if (!btn) return;
    const state = left > 0 ? "ready" : canRefill ? "refill" : "empty";
    btn.dataset.state = state;
    btn.disabled = state === "empty";
    const n = state === "refill" ? refillSize : left;
    if (this.el.assistBadge) this.el.assistBadge.textContent = state === "refill" ? `+${n}` : String(n);
    btn.setAttribute("aria-label", t(state === "refill" ? "btn.assistRefill" : "btn.assist", { n }));
  }

  // ---------------------------------------------------------------- 覆盖层
  _open(el, on) {
    if (el) el.classList.toggle("is-open", !!on);
  }

  showPause(on) { this._open(this.el.pause, on); }
  showPromo(on, piece) {
    const glyphs = PROMO_GLYPH[promoSide(piece)];
    if (on && this.el.promoGrid) {
      for (const btn of this.el.promoGrid.querySelectorAll("[data-promo]")) {
        const slot = btn.querySelector(".promo__glyph");
        const key = btn.getAttribute("data-promo");
        if (slot && glyphs[key]) slot.textContent = glyphs[key];
      }
    }
    this._open(this.el.promo, on);
  }

  showDiff(on) { this._open(this.el.diff, on); }
  showShop(on) { this._open(this.el.shop, on); }

  /** 主菜单：金币 / 最佳 / 进度都是动态值，解锁状态决定「自由对局」是否可点 */
  setMenu({ best = 0, coins = 0, level = 1, total = 1, freeUnlocked = false } = {}) {
    if (this.el.menuBest) this.el.menuBest.textContent = String(best);
    if (this.el.menuCoins) this.el.menuCoins.textContent = String(coins);
    if (this.el.menuProgress) this.el.menuProgress.textContent = `${level}/${total}`;
    if (this.el.btnFree) {
      this.el.btnFree.disabled = !freeUnlocked;
      this.el.btnFree.textContent = t(freeUnlocked ? "menu.free" : "menu.freeLocked");
    }
  }

  showMenu(on) { this._open(this.el.menu, on); }

  showOver({ score = 0, best = 0, coins = 0, canRevive = false, canDouble = false, titleKey = "over.title" } = {}) {
    if (this.el.overTitle) this.el.overTitle.textContent = t(titleKey);
    if (this.el.overScore) this.el.overScore.textContent = String(score);
    if (this.el.overBest) this.el.overBest.textContent = String(best);
    if (this.el.overCoins) this.el.overCoins.textContent = String(coins);
    // revive 独占：有复活位时翻倍必须让位，同一断点叠两个激励入口 = 两个都不点
    if (this.el.btnRevive) this.el.btnRevive.hidden = !canRevive;
    if (this.el.btnDouble) this.el.btnDouble.hidden = !canDouble;
    this._open(this.el.over, true);
  }

  hideOver() { this._open(this.el.over, false); }

  hideAll() {
    this.showMenu(false);
    this.showPause(false);
    this.hideOver();
    this.showPromo(false);
    this.showDiff(false);
    this.showShop(false);
  }

  /** 工坊列表：皮肤是金币的消费出口，价格/拥有/使用中三态 */
  renderShop({ items = [], coins = 0, owned = [], current = "" } = {}) {
    const list = this.el.shopList;
    if (!list) return;
    list.textContent = "";
    for (const it of items) {
      const row = document.createElement("div");
      row.className = "shop-item";

      const swatch = document.createElement("span");
      swatch.className = "shop-swatch";
      swatch.style.background = `linear-gradient(135deg, ${it.light} 0 50%, ${it.dark} 50% 100%)`;
      swatch.style.borderColor = it.frameEdge;

      const meta = document.createElement("span");
      meta.className = "shop-meta";
      const name = document.createElement("span");
      name.className = "shop-name";
      name.textContent = t(it.nameKey);
      const state = document.createElement("span");
      state.className = "shop-state";
      const isOwned = owned.includes(it.id);
      state.textContent = isOwned ? t("shop.current") : t("shop.locked");
      meta.append(name, state);

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn";
      btn.dataset.theme = it.id;
      if (it.id === current) {
        btn.disabled = true;
        btn.textContent = t("btn.equipped");
      } else if (isOwned) {
        btn.textContent = t("btn.owned");
      } else {
        btn.disabled = coins < it.price;
        btn.textContent = t("btn.buy", { n: it.price });
      }
      btn.setAttribute("aria-label", t(it.nameKey));

      row.append(swatch, meta, btn);
      list.appendChild(row);
    }
  }

  // ---------------------------------------------------------------- 提示
  banner(text, ms = 1500) {
    if (!this.el.banner) return;
    this.el.banner.textContent = text;
    this.el.banner.classList.add("is-open");
    clearTimeout(this._bannerTimer);
    this._bannerTimer = setTimeout(() => this.el.banner.classList.remove("is-open"), ms);
  }

  toast(text, ms = 1800) {
    if (!this.el.toast) return;
    this.el.toast.textContent = text;
    this.el.toast.classList.add("is-open");
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => this.el.toast.classList.remove("is-open"), ms);
  }

  // ---------------------------------------------------------------- 新手引导
  /** 游戏内手势提示：照做后由调用方关闭（三段自动推进 → 结束清空） */
  hint(on, text = "", { x = 364, y = 620 } = {}) {
    if (!this.el.hint) return;
    if (text && this.el.hintText) this.el.hintText.textContent = text;
    this.el.hint.style.left = `${x}px`;
    this.el.hint.style.top = `${y}px`;
    this.el.hint.classList.toggle("is-open", !!on);
  }

  setMuted(muted) {
    document.body.classList.toggle("is-muted", !!muted);
    if (this.el.btnSound) {
      this.el.btnSound.setAttribute("aria-label", muted ? t("btn.soundOn") : t("btn.soundOff"));
    }
  }

  setTitle(text) {
    if (this.el.menuTitle) this.el.menuTitle.textContent = text;
    document.title = `${text} | pipygames.com`;
  }
}
