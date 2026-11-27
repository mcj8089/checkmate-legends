// config/game.config.js — 全局配置。所有 {{占位}} 必须替换，残留即交付失败。
export const GAME = {
  id: "checkmate-legends",
  name: "Checkmate Legends",
  nameZh: "将杀传奇",
  slug: "checkmate-legends",
  version: "1.0.0",

  // 画面固定配置：横屏全屏渲染，禁止 9:16 竖屏。
  // 1280×720 是「逻辑坐标系」，不是固定显示像素：碰撞/摆位/生成范围都在里面算，
  // 真实视口由 src/core/viewport.js 做等比映射（自适应发生在这层）。
  design: {
    width: 1280,
    height: 720,
    // bleed   背景出血铺满整屏，玩法层居中不裁（推荐：宽屏手机/带鱼屏不掉黑边）
    // contain 整幅可见，留白由背景光晕兜底（玩法安全，但非 16:9 会有边）
    // cover   铺满裁边，HUD 与玩法元素必须落在 viewport.safe 里
    fit: "bleed",
    safe: 0.05,           // 安全区内缩比例（cover 时会被自动放大到躲开裁剪）
    // 后备分辨率上限取 2：2.6/3 倍屏多出的那几百万像素是纯填充成本（软渲染下 -30% 帧率），
    // 而 1280×720 逻辑层在 2 倍下已经没有肉眼可见的发虚；像素比本身走 viewport.pixelRatio，不写死
    maxPixelRatio: 2
  },

  // 美术风格：默认 3d-cartoon（技能默认推荐，用户可在 Step 2 改成 2.5d / 2d-cartoon / pixel）
  // framing：strip = 逐帧条带（默认，播放仍走 animator）；three = 真 3D 场景，必须放 lib/three.module.js
  art: {
    style: "3d-cartoon",
    framing: "strip",
    // 造型锁定串：与 tools/gen_batch.py 的 LOCK 同源，全项目只写一次
    styleLock: "cute chunky clay-toy figurine, glossy soft ivory cream plasticine, rounded beveled forms, Pixar-like soft shading, warm key light top left, soft cool rim light, consistent 3D render, single unified light rig, same character rig"
  },

  // UI 世界观主题：toy（黏土玩具质感，与棋子美术同源），色相走暖陶土金
  theme: { world: "toy", hue: 34 },

  // 逐帧资产：manifest 是唯一事实来源（产图 / 运行时 / 校验三方共用）
  frames: {
    dir: "assets/images/frames/",
    manifest: "assets/images/frame-manifest.json",
    canvas: 512,        // 切帧画布边长（ComfyUI 通道 512，ImageGen 通道 256）
    baseline: 20,       // 脚底基准线距画布底部像素
    ext: "webp"         // 交付图统一 WebP；PNG 仅用于中间条带
  },

  // 静态背景（≤3 张，靠 tint / 视差出关卡变体；正式游戏必须 ≥1 张，禁止纯色背景）
  images: {
    dir: "assets/images/",
    backgrounds: ["bg_game.webp", "bg_menu.webp"]
  },

  audio: {
    dir: "assets/audio/",
    master: 0.8,
    bgm: "bgm_main.wav",
    // 键名 = 语义名（src/core/audio.js 按名播放）；扩展名 wav/ogg/mp3 均可
    files: {
      click: "sfx_click.wav",
      move: "sfx_move.wav",
      capture: "sfx_capture.wav",
      check: "sfx_check.wav",
      castle: "sfx_castle.wav",
      promote: "sfx_promote.wav",
      hint: "sfx_hint.wav",
      coin: "sfx_coin.wav",
      mate: "sfx_mate.wav",
      win: "sfx_win.wav",
      lose: "sfx_lose.wav"
    }
  },

  // SDK 广告位（placement 名必须与 pipysdk-developer-guide.md 第 2 节一致；assist 是扩展位）
  // 变现设计（点位 / 次数经济 / 频控红线）见 references/ads-design.md
  ads: {
    revive: "revive",            // 激励视频｜复活，每局 1 次
    doubleCoins: "doubleCoins",  // 激励视频｜结算金币翻倍，每局 1 次
    assist: "assist",            // 激励视频｜助攻次数补充（扩展位，站方后台需开启）
    stageClear: "stageClear",    // 插屏｜过关，每 3 关 1 次 + 45s 冷却

    // 助攻次数经济：初始 3 次 ≈ 前 3 个难点用光；每局最多补 2 次（封顶 6 次），防刷也防广告位贬值
    assists: {
      perRun: 3,            // 每局初始次数（跨关保留，只在 startRun 重置；每关回满＝白送）
      refill: 3,            // 看一次广告补几次（补 1 次太抠，补 10 次贬值）
      maxRefillPerRun: 2    // 每局补充次数上限，达上限后按钮禁用「本局已用完」
    },

    // 插屏保护：前 N 关不弹。第 1 关是教学关，绝对不能有任何广告
    interstitial: { skipFirstLevels: 3 }
  },

  // 玩法数值基线：棋盘几何固定在逻辑坐标 1280×720 里（cell 78 → 手机横屏缩放后仍有 44px 触点）
  play: {
    startFen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
    cell: 78,
    boardX: 52,
    boardY: 48,
    panelX: 712,
    panelY: 120,               // 侧栏从 DOM HUD（顶栏 20..102）下方开始，两者不重叠
    panelW: 540,
    pieceScale: 0.16,          // 帧画布 512 → 格子 78 的缩放系数
    moveAnimSec: 0.26,
    revertSec: 0.2,            // 无效着法滑回原格的时长，比正解略快，反馈要「看得见但不拖」
    aiThinkSec: 0.7,           // 对手「思考」延迟，拟真 + 给玩家看清局面
    mateScore: 500,
    coinsBase: 40,
    timeBonus: 60,
    captureBonus: 40,
    forkBonus: 80,
    chainStep: 0.25,
    sweepRate: 8,
    freeWinCoins: 150,
    bgGame: "bg_game.webp",
    bgMenu: "bg_menu.webp",
    bgTint: "#241a2c",
    pieceValues: { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 },
    // 棋盘主题（金币消费出口：doubleCoins 翻倍的就是 coins，必须能花掉）
    themes: [
      { id: "clay", nameKey: "theme.clay", price: 0, light: "#f0dfc0", dark: "#c8a06a", frame: "#7a5530", frameEdge: "#4a3118" },
      { id: "moss", nameKey: "theme.moss", price: 180, light: "#dcecc6", dark: "#7fa874", frame: "#3f5b3a", frameEdge: "#263020" },
      { id: "royal", nameKey: "theme.royal", price: 420, light: "#dfe7f7", dark: "#6d7fa8", frame: "#2f3a5c", frameEdge: "#1b2137" }
    ]
  }
};
