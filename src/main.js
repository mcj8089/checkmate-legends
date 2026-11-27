// src/main.js — 启动编排：域名锁 → 主题 → 词条 → 预载（真实百分比）→ SDK → 游戏 → 输入/UI 绑定
import { GAME } from "config/game.config.js";
import { LEVELS } from "config/levels.js";
import { applyTheme } from "art/theme.js";
import { enforceDomainLock } from "core/domainlock.js";
import { applyStatic, t } from "core/i18n.js";
import { preloadArt } from "core/assets.js";
import { createViewport } from "core/viewport.js";
import { Animator } from "core/animator.js";
import { GameAudio } from "core/audio.js";
import { Ads } from "core/ads.js";
import { Assist } from "core/assist.js";
import { UI } from "ui/ui.js";
import { Game } from "game/main.js";
import { Input, isTouchDevice } from "game/input.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 视口适配：逻辑坐标固定 1280×720，映射层自适应（bleed/contain/cover + 真实像素比 + 安全区） */
let viewport = null;
function fitStage() {
  viewport = createViewport(GAME.design, {
    fit: GAME.design.fit,
    safe: GAME.design.safe,
    maxPixelRatio: GAME.design.maxPixelRatio
  });
  return viewport;
}

async function loadManifest() {
  try {
    const res = await fetch(GAME.frames.manifest, { cache: "no-store" });
    if (!res.ok) throw new Error(String(res.status));
    return await res.json();
  } catch (err) {
    console.warn("[boot] 帧清单读取失败，按空清单启动：", err?.message || err);
    return { dir: GAME.frames.dir, ext: GAME.frames.ext, characters: {}, fx: {} };
  }
}

async function boot() {
  fitStage();

  applyTheme(GAME.theme);
  applyStatic(document);

  const ui = new UI();
  ui.setBoot(0);
  ui.setTitle(t("brand.name"));

  // 域名锁：未授权域名 3 秒后跳 pipygames.com，期间给可见提示（不阻断初始化）
  enforceDomainLock(() => {
    ui.toast(t("toast.redirect"), 3200);
  });

  const started = performance.now();
  const manifest = await loadManifest();
  const { images, missing } = await preloadArt(GAME, manifest, (p) => ui.setBoot(p));
  if (missing.length) console.info(`[boot] ${missing.length} 个资源未就绪（占位或未生成）`);

  const audio = new GameAudio(GAME.audio).build();
  const ads = new Ads(GAME.ads);
  const sdkOk = await ads.init();
  if (!sdkOk) console.info("[boot] pipysdk 未就绪，广告入口自动隐藏");

  const animator = new Animator({ images, manifest });
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-label", GAME.name);
  document.getElementById("game-root").appendChild(canvas);

  const game = new Game({
    canvas, ui, audio, ads, animator, input: null,
    isTouch: isTouchDevice(), viewport
  });
  // 视口变化（含旋转、地址栏伸缩）时只重建画布后备分辨率，逻辑坐标不变
  viewport.onChange(() => game.resize());

  // 点格子的输入挂在渲染层上：覆盖层打开时事件被上层吃掉，不会误落子
  const input = new Input(document.getElementById("game-root"), {
    onPause: () => game.togglePause(),
    onFirstAction: () => audio.unlock(),
    viewport
  });
  game.input = input;

  // 首次交互解锁音频（自动播放策略）：播成功才摘监听，被拦就留着下次交互再试
  const unlock = () => {
    audio.unlock().then((ok) => {
      if (!ok) return;
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    });
  };
  window.addEventListener("pointerdown", unlock);
  window.addEventListener("keydown", unlock);

  // 广告期间暂停 + 静音，结束后恢复
  ads.onStart(() => {
    audio.suspend();
    if (game.state === "play") { game.pause(); game._resumeAfterAd = true; }
  });
  ads.onEnd(() => {
    audio.restore();
    if (game._resumeAfterAd) { game._resumeAfterAd = false; game.resume(); }
  });

  // ---------------------------------------------------------------- UI → 游戏
  const syncMenu = () => {
    ui.setMenu({
      best: game.best, coins: game.coins,
      level: game.levelIndex + 1, total: LEVELS.length,
      freeUnlocked: !!game.saved.freeUnlocked
    });
  };

  const toMenu = () => {
    game.state = "menu";
    game.phase = "done";
    ui.hideAll();
    ui.showHud(false);
    ui.hint(false);
    syncMenu();
    ui.showMenu(true);
  };

  const renderShop = () => {
    ui.renderShop({
      items: game.themes(), coins: game.coins,
      owned: game.saved.owned, current: game.themeId
    });
  };

  ui.on("play", () => { audio.play("click"); game.startRun(); });
  ui.on("free", () => {
    if (!game.saved.freeUnlocked) { ui.toast(t("menu.freeLocked"), 1600); return; }
    audio.play("click");
    ui.showDiff(true);
  });
  ui.on("difficulty", (depth) => {
    audio.play("click");
    ui.showDiff(false);
    game.startFree(depth);
  });
  ui.on("shop", () => { audio.play("click"); renderShop(); ui.showShop(true); });
  ui.on("theme", (id) => {
    const owned = game.ownsTheme(id);
    audio.play("click");
    if (owned) game.setTheme(id);
    else game.buyTheme(id);
    renderShop();
    syncMenu();
  });
  ui.on("back", () => {
    audio.play("click");
    ui.showShop(false);
    ui.showDiff(false);
    if (game.state === "menu") ui.showMenu(true);
  });
  ui.on("promo", (letter) => { audio.play("click"); game.choosePromo(letter); });
  ui.on("resume", () => { audio.play("click"); game.resume(); });
  ui.on("pause", () => { audio.play("click"); game.pause(); });
  ui.on("home", () => { audio.play("click"); toMenu(); });
  ui.on("retry", () => { audio.play("click"); game.startRun(); });
  ui.on("revive", () => { audio.play("click"); game.revive(); });
  ui.on("double", () => { audio.play("click"); game.doubleCoins(); });
  ui.on("assist", () => { audio.play("click"); game.assistAction(); });
  ui.on("sound", () => {
    const muted = audio.toggleMute();
    ui.setMuted(muted);
    ui.toast(muted ? t("toast.audioOff") : t("toast.audioOn"), 1200);
    if (!muted) audio.play("click");
  });

  ui.setMuted(audio.muted);
  ui.setAssist(new Assist(GAME.ads.assists).snapshot());   // 首屏按配置显示初始次数，别写死 DOM
  syncMenu();

  // 切后台自动暂停：谜题虽然不吃反应速度，但回来时棋钟已经走掉了
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && game.state === "play") {
      game.pause();
      audio.suspend?.();
    }
  });

  // 主循环：performance.now 驱动 + dt 夹紧（后台节流不会让状态机瞬移）
  let last = performance.now();
  let scene = "";
  const frame = (now) => {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    game.update(dt);
    game.render();
    if (game.state !== scene) { scene = game.state; document.body.dataset.scene = scene; }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  // 开屏至少停留 600ms，避免 0→100 闪一下就消失
  await sleep(Math.max(0, 600 - (performance.now() - started)));
  ui.setBoot(1);
  ui.bootDone();
  ui.showHud(false);
  ui.showMenu(true);

  // 调试与冒烟契约：tools/smoke.cjs 只认这一份接口。
  // 别让测试去翻 game.chess / game.sprites 这类内部字段——换玩法时它们一定会改名。
  window.PipyGame = {
    api: 1,
    game, ui, audio, ads, input, manifest, viewport,
    debug: {
      start: () => { game.startRun(); return game.state; },
      snapshot: () => game.snapshot(),
      pause: () => { game.pause(); return game.state; },
      resume: () => { game.resume(); return game.state; }
    }
  };
}

boot().catch((err) => {
  console.error("[boot] 启动失败", err);
  const tip = document.getElementById("boot-tip");
  if (tip) tip.textContent = "Load failed";
});
