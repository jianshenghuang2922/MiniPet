'use strict';

/**
 * MiniPet —— 渲染进程
 *
 * 整屏透明窗口里只有一块"虫子大小"的 canvas, 靠 CSS transform 移动它。
 * 这里同时负责:
 *   - 30fps 循环播放精灵图 (虫子原地蠕动)
 *   - 左右方向变化时把画面水平镜像 —— 这就是"翻转素材"表现左右移动
 *   - 60Hz 的漫步物理: 随机挑目标点 -> 平滑爬过去 -> 发呆 -> 再挑
 *   - 拖拽 / 单击 / 右键
 *   - 命中测试: 只有光标真的压在虫子身上, 才让窗口接管鼠标
 *     (命中区取 30 帧的并集包络, 见 rebuildHitMap)
 */

const canvas = document.getElementById('pet');
const ctx = canvas.getContext('2d', { alpha: true });

let meta = null;
let sheet = null;
let ready = false;
let pendingEnv = null;

const cfg = {
  petWidth: 150,
  speed: 55,
  wander: true,
  shadow: true,
  shadowBlur: 12,
  idleMin: 2.0,
  idleMax: 7.0,
  opacity: 1,
  chatty: true,
  chattyEvery: 3,
  chatLines: [],
  aware: true,
  focusPhase: null,
  focusUntil: null
};

// box = 虫子 + 投影留白。pet.x / pet.y 指的是这个 box 左上角在窗口里的坐标
let box = { spriteW: 150, spriteH: 66, pad: 9, boxW: 168, boxH: 84 };
let dpr = 1;
let flip = false;
let placed = false;
let clockStart = 0;
let drawnIdx = -1;
let drawnFlip = null;
let drawnBubble = false;

const pet = {
  x: 0, y: 0,
  vx: 0, vy: 0,
  tx: 0, ty: 0,
  mode: 'idle',      // idle | walk | drag
  idleUntil: 0,
  paused: false
};

let hitW = 0;
let hitH = 0;
let hitData = null;
let hitKey = '';   // 命中图对应的 (尺寸, 帧布局), 用来判断能不能跳过重算

// 右键菜单开着的时候, 主进程把整个窗口临时设成了不穿透(让点在菜单外的
// 点击能被菜单的模态循环收到、从而关掉菜单)。这期间 hover 逻辑不能插手
// 穿透开关, 否则会把窗口又设回穿透, 菜单又关不掉了。
let menuOpen = false;

let ignoring = true;
let hovering = false;
const cursor = { x: -99999, y: -99999 };

let dragging = false;
let moved = false;
let activePointer = null;
const down = { x: 0, y: 0 };
const grab = { x: 0, y: 0 };

const EDGE = 4;                                   // 离屏幕边缘留的余量
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const rand = (a, b) => a + Math.random() * (b - a);
const maxX = () => Math.max(EDGE, window.innerWidth - box.boxW - EDGE);
const maxY = () => Math.max(EDGE, window.innerHeight - box.boxH - EDGE);

// ---------------------------------------------------------------- 初始化

async function boot() {
  meta = await window.petAPI.getMeta();

  sheet = new Image();
  sheet.src = '../assets/pet-sheet.png';
  await sheet.decode();

  ready = true;
  applyEnv(pendingEnv || {});
  pendingEnv = null;

  clockStart = performance.now();
  requestAnimationFrame(frame);
  window.petAPI.ready();

  // 调试用: 报告几何参数, 好把 CSS 坐标换算成屏幕物理坐标
  // (tools/probe_aware.py 要按屏幕坐标去点它, 而窗口在缩放屏上不等于 1:1)
  if (meta.debug) {
    console.log('geom dpr=' + window.devicePixelRatio + ' origin=' + window.screenX + ',' +
      window.screenY + ' inner=' + window.innerWidth + 'x' + window.innerHeight +
      ' box=' + Math.round(box.boxW) + 'x' + Math.round(box.boxH));
  }
}

window.petAPI.onEnv((s) => applyEnv(s));

window.petAPI.onCmd((cmd) => {
  if (!ready) return;
  if (cmd.type === 'pause') {
    pet.paused = true;
  } else if (cmd.type === 'resume') {
    pet.paused = false;
    goIdle(0.6);
  } else if (cmd.type === 'recenter') {
    pet.vx = pet.vy = 0;
    pet.x = (window.innerWidth - box.boxW) / 2;
    pet.y = (window.innerHeight - box.boxH) / 2;
    goIdle(0.8);
  } else if (cmd.type === 'click-through-changed') {
    // 主进程刚改过穿透开关(面板勾选, 或者右键菜单刚关掉、状态恢复),
    // 把本地状态对齐, 免得两边打架
    menuOpen = false;
    ignoring = !!cmd.value;
    hovering = false;
    setIgnore(ignoring);
  } else if (cmd.type === 'say') {
    // 主进程转发过来的台词(目前只用于定时提醒)
    say(cmd.text, cmd.holdMs);
  } else if (cmd.type === 'chat-now') {
    // 手动让它说一句: 不看互动模式开没开, 用户明确点了就一定要有反应
    sayChat(['any', periodKey()]);
    scheduleChat(performance.now(), false);
  }
});

function applyEnv(s) {
  if (!ready) {
    pendingEnv = Object.assign(pendingEnv || {}, s);
    return;
  }
  if (s.meta) meta = s.meta;

  const prevSpriteW = box.spriteW;
  const prevChatty = cfg.chatty;
  const prevEvery = cfg.chattyEvery;
  ['petWidth', 'speed', 'wander', 'shadow', 'shadowBlur', 'idleMin', 'idleMax', 'opacity',
    'chatty', 'chattyEvery', 'chatLines', 'aware', 'focusPhase', 'focusUntil']
    .forEach((k) => { if (s[k] !== undefined) cfg[k] = s[k]; });

  // 开关或间隔刚改过 -> 重新排期。否则把间隔从 30 分钟调到 1 分钟, 用户还得等
  // 原来的 30 分钟过完才听得到第一句, 会以为没生效。
  if (prevChatty !== cfg.chatty || prevEvery !== cfg.chattyEvery) chat.next = 0;

  box = computeBox();
  document.body.style.opacity = String(cfg.opacity == null ? 1 : cfg.opacity);

  resizeCanvas();
  rebuildHitMap();

  if (!placed) {
    placed = true;
    pet.x = (window.innerWidth - box.boxW) / 2;
    pet.y = window.innerHeight - box.boxH - Math.round(window.innerHeight * 0.08);
    goIdle(1.0);
  } else if (prevSpriteW !== box.spriteW) {
    clampPet();
  }
}

function computeBox() {
  const aspect = meta.frameWidth / meta.frameHeight;
  const spriteW = Math.max(40, Math.round(cfg.petWidth));
  const spriteH = Math.max(16, Math.round(spriteW / aspect));
  const pad = Math.max(3, Math.round(spriteW * 0.07));
  // 顶部常驻一块气泡区。气泡永远画在虫子上方, 预留好空间, 就不用等它出现
  // 再把 canvas 撑大 —— 那样虫子会突然往下跳一格。空间要装得下气泡本体加小尾巴。
  const bubbleSize = Math.max(10, Math.round(spriteW * 0.085));
  const padTop = Math.max(bubbleSize + 24, Math.round(spriteH * 0.5));
  return {
    spriteW: spriteW,
    spriteH: spriteH,
    pad: pad,
    padTop: padTop,
    bubbleSize: bubbleSize,
    boxW: spriteW + pad * 2,
    boxH: spriteH + pad + padTop
  };
}

function resizeCanvas() {
  dpr = Math.max(1, window.devicePixelRatio || 1);
  canvas.style.width = box.boxW + 'px';
  canvas.style.height = box.boxH + 'px';
  canvas.width = Math.round(box.boxW * dpr);
  canvas.height = Math.round(box.boxH * dpr);
  drawnIdx = -1;   // 强制重画
}

/**
 * 命中图: 取精灵图**所有帧 alpha 的并集包络**, 而不是只烘第 0 帧。
 *
 * 虫子是蠕动动画, 各帧的身体位置和第 0 帧差着几个像素。只烘第 0 帧的话,
 * 某些姿态下会出现"光标明明压在虫身上, 窗口却不接管鼠标"(或者反过来, 虫身外
 * 多出一小条死区)。虫子很扁, 误差不大, 但这是纯浪费: 30 帧 150x66 逐像素取最大,
 * 一次不到 3ms, 而且只在尺寸变化时才重算。
 *
 * 并集包络 = 每个像素取 30 帧里的最大 alpha。代价是命中区比"当前这一帧"略胖一圈
 * (最坏就是那几像素的差值), 换来的是任何姿态下都不会漏点 —— 对桌宠来说,
 * "点不中"比"多拦几个像素"难受得多。
 */
function rebuildHitMap() {
  const w = Math.max(1, box.spriteW);
  const h = Math.max(1, box.spriteH);
  const fw = meta.frameWidth;
  const fh = meta.frameHeight;
  const cols = Math.max(1, Math.round(meta.columns));
  const total = Math.max(1, Math.round(meta.frameCount));
  const key = w + 'x' + h + '@' + fw + 'x' + fh + 'x' + cols + 'x' + total;

  // 拖别的滑杆也会走 applyEnv, 尺寸没变就别重算这 30 帧
  if (hitData && hitKey === key) return;

  const off = document.createElement('canvas');
  off.width = w;
  off.height = h;
  const octx = off.getContext('2d', { alpha: true, willReadFrequently: true });

  const acc = new Uint8Array(w * h);
  for (let i = 0; i < total; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    octx.clearRect(0, 0, w, h);
    octx.drawImage(sheet, col * fw, row * fh, fw, fh, 0, 0, w, h);
    const data = octx.getImageData(0, 0, w, h).data;
    for (let p = 0, q = 3; p < acc.length; p++, q += 4) {
      if (data[q] > acc[p]) acc[p] = data[q];
    }
  }

  hitData = acc;
  hitW = w;
  hitH = h;
  hitKey = key;
}

function clampPet() {
  pet.x = clamp(pet.x, EDGE, maxX());
  pet.y = clamp(pet.y, EDGE, maxY());
}

// ---------------------------------------------------------------- 行为

function pickTarget() {
  pet.tx = rand(EDGE, maxX());
  pet.ty = rand(EDGE, maxY());
  pet.mode = 'walk';
}

function goIdle(seconds) {
  pet.mode = 'idle';
  pet.idleUntil = performance.now() + seconds * 1000;
}

function poke() {
  const cx = pet.x + box.boxW / 2;
  const cy = pet.y + box.boxH / 2;
  let dx = cx - cursor.x;
  let dy = cy - cursor.y;
  const d = Math.hypot(dx, dy);
  if (d < 3) { dx = -1; dy = -0.4; }
  const n = Math.hypot(dx, dy) || 1;
  const sp = Math.max(60, cfg.speed) * 3.2;
  pet.vx = dx / n * sp;
  pet.vy = dy / n * sp;
  pet.mode = 'idle';
  pet.idleUntil = performance.now() + 900;
}

function update(dt, now) {
  if (pet.paused) return;
  if (pet.mode === 'drag') { pet.vx = pet.vy = 0; return; }

  if (pet.mode === 'idle') {
    // 快速摩擦停下 (时间常数约 0.26s)
    const damp = Math.pow(0.02, dt);
    pet.vx *= damp;
    pet.vy *= damp;
    if (Math.abs(pet.vx) < 2 && Math.abs(pet.vy) < 2) { pet.vx = 0; pet.vy = 0; }
    // 光标就在旁边 / 正在生气 / 专注中, 都别乱走 —— 待着才像有反应
    const hold = aware.near || isAnnoyed(now) || isFocusWork();
    if (cfg.wander && !hold && now >= pet.idleUntil) pickTarget();
  } else if (pet.mode === 'walk') {
    const dx = pet.tx - pet.x;
    const dy = pet.ty - pet.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 8) {
      goIdle(rand(cfg.idleMin, cfg.idleMax));
    } else {
      const sp = Math.max(1, cfg.speed);
      const k = 1 - Math.pow(0.0015, dt);   // 速度平滑, 起步和转向不生硬
      pet.vx += (dx / dist * sp - pet.vx) * k;
      pet.vy += (dy / dist * sp - pet.vy) * k;
    }
  }

  pet.x += pet.vx * dt;
  pet.y += pet.vy * dt;

  // 撞到屏幕边缘: 弹一下并重新挑目标
  if (pet.x <= EDGE || pet.x >= maxX()) {
    pet.x = clamp(pet.x, EDGE, maxX());
    pet.vx = -pet.vx * 0.4;
    // 生气时到了边就贴着, 别再随机挑目标跑回屏幕中间
    if (pet.mode === 'walk') {
      if (isAnnoyed(now)) headToEdge();
      else pickTarget();
    }
  }
  if (pet.y <= EDGE || pet.y >= maxY()) {
    pet.y = clamp(pet.y, EDGE, maxY());
    pet.vy = -pet.vy * 0.4;
    if (pet.mode === 'walk') {
      // 生气时只改纵向目标, 继续往边上走
      if (isAnnoyed(now)) pet.ty = pet.y;
      else pickTarget();
    }
  }

  // 水平方向决定是否镜像: 素材原始朝向是"头朝左"
  if (pet.vx > 5) flip = true;         // 往右爬 -> 翻转
  else if (pet.vx < -5) flip = false;  // 往左爬 -> 保持原样
}

// ---------------------------------------------------------------- 互动: 对鼠标有反应

/**
 * 虫子对光标的三层反应。
 *
 * 以前它对光标完全无感 —— 只有压在身上才响应, 其余时候自己走自己的, 看起来像
 * 一段循环动画而不是一只活物。这里补上三层:
 *
 *   注视  光标靠近 -> 停下漫步, 头转向光标
 *   怕痒  光标快速逼近 -> 缩一下窜开 (按住 / 拖动时不躲, 否则永远点不着)
 *   嫌烦  2 秒内被戳 3 次 -> 翻脸, 跑到最近的竖边, 30 秒不理人
 */
const aware = {
  near: false,
  px: -99999, py: -99999,   // 上一帧的光标位置, 用来算速度
  flinchAt: 0,              // 上次躲开的时刻 (冷却)
  pokes: [],                // 最近几次被戳的时刻
  annoyedUntil: 0
};

const ANNOY_MS = 30000;     // 生一次气持续多久
const POKE_WINDOW = 2000;   // 多短时间内的连续戳算"烦"
const POKE_LIMIT = 3;       // 戳几下翻脸

const awareRadius = () => Math.max(90, box.boxW * 1.15);

/**
 * 感知状态的调试输出。只有带 MINIPET_DEBUG=1 启动时才会真的打日志
 * (主进程会把渲染进程的 console 转发到 stdout), 平时零开销。
 * tools/probe_aware.py 用它做验收, 比截图猜像素可靠得多。
 */
function dbgAware(msg) {
  if (meta.debug) console.log('t=' + Date.now() + ' aware ' + msg);
}
const isAnnoyed = (now) => aware.annoyedUntil > now;

/** 专注(工作)期间: 不漫步、不说话 —— 虫子安静下来陪着你 */
function isFocusWork() {
  return cfg.focusPhase === 'work' && cfg.focusUntil && cfg.focusUntil > Date.now();
}

function petCenter() {
  return { x: pet.x + box.boxW / 2, y: pet.y + box.boxH / 2 };
}

/** 从光标方向反着弹开。dx/dy 是"虫子 -> 光标"的向量, 所以要取负 */
function hopAway(dx, dy, k) {
  const n = Math.hypot(dx, dy) || 1;
  const sp = Math.max(80, cfg.speed) * 2.6 * (k || 1);
  pet.vx = -dx / n * sp;
  pet.vy = -dy / n * sp;
  pet.mode = 'idle';
  pet.idleUntil = performance.now() + 700;
}

/** 往最近的那条竖边跑 —— 生气的时候赖在边上, 不让人接着戳 */
function headToEdge() {
  const c = petCenter();
  pet.tx = c.x < window.innerWidth / 2 ? EDGE : maxX();
  pet.ty = clamp(pet.y, EDGE, maxY());
  pet.mode = 'walk';
}

function startAnnoyed(now) {
  aware.annoyedUntil = now + ANNOY_MS;
  aware.pokes.length = 0;
  if (cfg.chatty) sayChat(['angry'], 2600);
  headToEdge();
}

function onPoke(now) {
  if (!cfg.aware) return;
  aware.pokes.push(now);
  while (aware.pokes.length && now - aware.pokes[0] > POKE_WINDOW) aware.pokes.shift();
  if (aware.pokes.length >= POKE_LIMIT && !isAnnoyed(now)) startAnnoyed(now);
}

function tickAware(now, dt) {
  if (!cfg.aware) {
    aware.near = false;
    aware.annoyedUntil = 0;
    return;
  }

  const c = petCenter();
  const dx = cursor.x - c.x;
  const dy = cursor.y - c.y;
  const dist = Math.hypot(dx, dy);
  // 光标速度用帧间位移算, 比在 mousemove 里自己记时间戳稳
  const spd = Math.hypot(cursor.x - aware.px, cursor.y - aware.py) / Math.max(dt, 0.004);
  aware.px = cursor.x;
  aware.py = cursor.y;

  // 气消了, 主动找个台阶下
  if (aware.annoyedUntil && now >= aware.annoyedUntil) {
    aware.annoyedUntil = 0;
    if (cfg.chatty) sayChat(['calm'], 2400);
  }

  if (isAnnoyed(now)) {
    // 翻脸期间别碰它: 再凑近就躲。但不能用 hopAway —— 那会把 mode 改成 idle,
    // 而生气期间又不许重新挑目标, 结果它就杵在原地不动了 (实测卡在半路上)。
    // 这里只给一个反向的初速, 再重新指向边, 让它边躲边往边上跑。
    if (dist < 90 && now - aware.flinchAt > 900 && pet.mode !== 'drag') {
      const n = Math.hypot(dx, dy) || 1;
      const sp = Math.max(80, cfg.speed) * 2.2;
      pet.vx = -dx / n * sp;
      pet.vy = -dy / n * sp;
      headToEdge();
      aware.flinchAt = now;
    }
    if (meta.debug && now - (aware.dbgAt || 0) > 120) {
      aware.dbgAt = now;
      dbgAware('ANNOYED dist=' + Math.round(dist) + ' mode=' + pet.mode +
        ' x=' + Math.round(pet.x) + ' left=' + Math.round(aware.annoyedUntil - now));
    }
    return;
  }

  // 注视: 光标一进感知范围, 正在走的那段路就地放弃, 停下来看你
  // (只在"刚进来"的那一帧打断, 否则光标在边缘抖一下它就一抽一抽的)
  const wasNear = aware.near;
  aware.near = dist < awareRadius();
  if (aware.near && !wasNear && pet.mode === 'walk') goIdle(0.8);

  // 怕痒: 又快又近。必须加冷却 —— 不然想点它一下永远点不着
  if (spd > 900 && dist < 70 && now - aware.flinchAt > 2000 && pet.mode !== 'drag') {
    dbgAware('FLINCH spd=' + Math.round(spd) + ' dist=' + Math.round(dist));
    hopAway(dx, dy, 0.9);
    aware.flinchAt = now;
    return;
  }

  // 注视: 停在那儿, 头转向光标那一侧
  if (aware.near && pet.mode === 'idle' && Math.abs(dx) > 8) {
    flip = dx > 0;
  }

  // [临时] 验证用
  if (meta.debug && now - (aware.dbgAt || 0) > 120) {
    aware.dbgAt = now;
    dbgAware('near=' + (aware.near ? 1 : 0) + ' dist=' + Math.round(dist) +
      ' spd=' + Math.round(spd) + ' mode=' + pet.mode + ' x=' + Math.round(pet.x) +
      ' y=' + Math.round(pet.y) + ' flip=' + (flip ? 1 : 0));
  }
}

// ---------------------------------------------------------------- 气泡

// 画在同一块 canvas 上而不是单独一个 div: canvas 反正已经在跟着虫子移动了,
// 多画一个圆角矩形就完事; 而且天然不接鼠标事件, 不会破坏现在的点击穿透。
const bubble = { text: '', born: 0, until: 0 };

/** 在虫子头顶冒出一句话。holdMs 是停留时长, 提醒这类重要信息给久一点 */
function say(text, holdMs) {
  bubble.text = String(text == null ? '' : text).slice(0, 40);
  bubble.born = performance.now();
  bubble.until = bubble.born + (Number(holdMs) || 2200);
}

function drawBubble(now) {
  if (!bubble.text) return;

  const FADE_IN = 140;
  const FADE_OUT = 240;
  // 注意这里的时间基准: now 是**本帧的起始时间戳**, 而 say() 里取的是"调用那一刻"
  // 的 performance.now()。闲聊是在 frame() 内部触发的, 那一瞬间 now 已经比
  // performance.now() 早了几百微秒, 于是 age 是负数。
  // 老代码直接 `alpha = age / FADE_IN` 会算出负的 alpha, 走到下面 `alpha <= 0` 的
  // 分支把台词清空 —— 气泡一次都不会出现(定时提醒走 IPC, 在帧外触发, 所以没暴露)。
  // 所以: age 夹到 0(这一帧透明, 下一帧开始淡入), 而"过期"只认 until。
  const age = Math.max(0, now - bubble.born);
  const left = bubble.until - now;
  if (left <= 0) { bubble.text = ''; return; }

  let alpha = 1;
  if (age < FADE_IN) alpha = age / FADE_IN;
  if (left < FADE_OUT) alpha = Math.min(alpha, left / FADE_OUT);

  const size = box.bubbleSize;
  const pad = 5;
  const maxTextW = box.boxW - pad * 2 - 10;
  ctx.font = '600 ' + size + 'px "Segoe UI", "Microsoft YaHei", sans-serif';

  // 放不下就先砍字, 保证不超出 canvas —— 超出去会被直接裁掉
  let text = bubble.text;
  if (ctx.measureText(text).width > maxTextW) {
    while (text.length > 1 && ctx.measureText(text + '…').width > maxTextW) {
      text = text.slice(0, -1);
    }
    text += '…';
  }

  const w = ctx.measureText(text).width;
  const bw = Math.min(box.boxW - pad * 2, w + 14);
  const bh = size + 11;
  const cx = box.boxW / 2;
  const bx = Math.max(pad, Math.min(box.boxW - pad - bw, cx - bw / 2));
  const by = 2;
  const r = Math.min(6, bh / 2);
  const tail = 5;

  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, alpha));

  // 深色底白字。虫子是白身体, 气泡用浅色会和它糊在一起, 而且浅色底在深色
  // 壁纸上会看不见 —— 反过来就没有这个问题。
  ctx.beginPath();
  ctx.moveTo(bx + r, by);
  ctx.lineTo(bx + bw - r, by);
  ctx.quadraticCurveTo(bx + bw, by, bx + bw, by + r);
  ctx.lineTo(bx + bw, by + bh - r);
  ctx.quadraticCurveTo(bx + bw, by + bh, bx + bw - r, by + bh);
  ctx.lineTo(cx + tail, by + bh);          // 朝下的小尾巴, 指向虫子
  ctx.lineTo(cx, by + bh + tail);
  ctx.lineTo(cx - tail, by + bh);
  ctx.lineTo(bx + r, by + bh);
  ctx.quadraticCurveTo(bx, by + bh, bx, by + bh - r);
  ctx.lineTo(bx, by + r);
  ctx.quadraticCurveTo(bx, by, bx + r, by);
  ctx.closePath();
  ctx.fillStyle = '#17160f';
  ctx.fill();

  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, bx + bw / 2, by + bh / 2 + 0.5);
  ctx.restore();
}

// ---------------------------------------------------------------- 互动: 闲聊

// 台词库在 chat-lines.js 里(控制台要展示同一份), index.html 先引它再引本文件。
// 用户自己加的常用语存在 config 的 chatLines 里, 由 applyEnv 送进来。

// 最近说过的几句, 抽台词时先避开 —— 同一句连说两遍, 立刻就露馅成复读机了
const chat = { next: 0, recent: [] };

function periodKey() {
  const h = new Date().getHours();
  if (h >= 5 && h < 11) return 'morning';
  if (h >= 11 && h < 14) return 'noon';
  if (h >= 14 && h < 18) return 'afternoon';
  if (h >= 18 && h < 23) return 'evening';
  return 'night';
}

function remember(line) {
  chat.recent.push(line);
  if (chat.recent.length > 8) chat.recent.shift();
}

/** 从一堆候选里挑一句, 优先挑最近没说过的 */
function pickFrom(list) {
  if (!list.length) return '';
  const fresh = list.filter((s) => chat.recent.indexOf(s) < 0);
  const pool = fresh.length ? fresh : list;
  const line = pool[Math.floor(Math.random() * pool.length)];
  remember(line);
  return line;
}

function pickLine(pools) {
  const all = [];
  for (const k of pools) {
    const list = CHAT_LINES[k];
    if (list) for (const s of list) all.push(s);
  }
  return pickFrom(all);
}

/**
 * 抽一句话说出来。
 *
 * 用户自己加的常用语(config 的 chatLines)只在"闲聊"场合参与, 占一半概率 ——
 * 加了台词却总也听不到, 会以为没生效; 全都说自己的, 内置的那些又白写了。
 * 戳它 / 放下这种即时反应不掺常用语, 那些是"对动作的回应", 不是闲聊。
 */
function sayChat(pools, holdMs) {
  let line = '';
  const custom = cfg.chatLines || [];
  if (custom.length && pools.indexOf('any') >= 0 && Math.random() < 0.5) {
    line = pickFrom(custom);
  }
  if (!line) line = pickLine(pools);
  if (line) say(line, holdMs || 3800);
}

/**
 * 排下一次闲聊。基准间隔来自配置, 再乘一个随机系数 —— 严格按固定周期说话像闹钟,
 * 不像活物。首次(刚启动 / 刚打开开关)只等几秒, 让用户立刻看到效果。
 */
function scheduleChat(now, first) {
  const base = Math.max(1, Number(cfg.chattyEvery) || 3) * 60000;
  const k = first ? rand(0.06, 0.16) : rand(0.55, 1.45);
  chat.next = now + base * k;
}

function tickChat(now) {
  if (!ready) return;
  if (!cfg.chatty) { chat.next = 0; return; }   // 关掉时清空, 重新打开会重新排期
  if (pet.paused) return;                       // 暂停活动 = 连话也不说
  if (isAnnoyed(now)) return;                   // 正在生气, 不理人
  if (isFocusWork()) return;                    // 专注中闭嘴, 安静陪着
  if (!chat.next) { scheduleChat(now, true); return; }
  if (now < chat.next) return;
  // 正在冒别的气泡(定时提醒) / 用户正拎着它 —— 让一让, 十秒后再看
  if (bubble.text || pet.mode === 'drag') { chat.next = now + 10000; return; }
  sayChat(['any', periodKey()]);
  scheduleChat(now, false);
}

// ---------------------------------------------------------------- 绘制

function frame(now) {
  requestAnimationFrame(frame);
  if (!ready) return;

  let dt = (now - (frame.last || now)) / 1000;
  frame.last = now;
  if (!(dt > 0)) dt = 1 / 60;
  if (dt > 0.1) dt = 0.1;

  update(dt, now);
  tickAware(now, dt);
  tickChat(now);

  const total = meta.frameCount;
  const idx = ((Math.floor((now - clockStart) / 1000 * meta.fps) % total) + total) % total;
  // 有气泡时要每帧重画 —— 淡入淡出是连续变化的。气泡是瞬时状态, 不常驻, 所以
  // 平时该省还是省: 没气泡时仍然只按动画帧和翻转来重画。
  const bubbleOn = !!bubble.text;
  if (idx !== drawnIdx || flip !== drawnFlip || bubbleOn || drawnBubble) {
    draw(idx, flip, now);
    drawnIdx = idx;
    drawnFlip = flip;
    drawnBubble = bubbleOn;
  }

  const px = Math.round(pet.x * dpr) / dpr;
  const py = Math.round(pet.y * dpr) / dpr;
  if (px !== placedAt.x || py !== placedAt.y) {
    placedAt.x = px;
    placedAt.y = py;
    canvas.style.transform = 'translate3d(' + px + 'px, ' + py + 'px, 0)';
  }

  updateHover();
}

const placedAt = { x: NaN, y: NaN };

function draw(idx, mirrored, now) {
  const fw = meta.frameWidth;
  const fh = meta.frameHeight;
  const col = idx % meta.columns;
  const row = Math.floor(idx / meta.columns);

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  ctx.save();
  if (mirrored) {
    // 以 box 中线为轴水平镜像 —— 虫子的头从朝左变成朝右
    ctx.translate(box.boxW / 2, 0);
    ctx.scale(-1, 1);
    ctx.translate(-box.boxW / 2, 0);
  }
  if (cfg.shadow) {
    ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
    ctx.shadowBlur = cfg.shadowBlur || 12;
    ctx.shadowOffsetY = 3;
  }
  ctx.drawImage(sheet, col * fw, row * fh, fw, fh,
    box.pad, box.padTop, box.spriteW, box.spriteH);
  ctx.restore();

  // 气泡在 restore 之后画, 不跟着镜像 —— 文字被翻过来就没法读了
  drawBubble(now);
}

// ---------------------------------------------------------------- 命中 / 穿透

function hitTest(cx, cy) {
  if (!hitData) return false;
  let x = Math.round(cx - pet.x - box.pad);
  let y = Math.round(cy - pet.y - box.padTop);
  if (x < 0 || y < 0 || x >= hitW || y >= hitH) return false;
  if (flip) x = hitW - 1 - x;
  return hitData[y * hitW + x] > 90;
}

function setIgnore(next) {
  if (next === ignoring) return;
  ignoring = next;
  window.petAPI.setIgnoreMouse(next);
}

function updateHover() {
  if (dragging || menuOpen) return;
  // 光标不动但虫子爬过来时, 这里也能把状态纠正过来
  const over = hitTest(cursor.x, cursor.y);
  if (over === hovering) return;
  hovering = over;
  document.body.style.cursor = over ? 'grab' : 'default';
  setIgnore(!over);
}

// ---------------------------------------------------------------- 鼠标

window.addEventListener('mousemove', (e) => {
  cursor.x = e.clientX;
  cursor.y = e.clientY;
});

window.addEventListener('mouseleave', () => {
  cursor.x = cursor.y = -99999;
});

canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  // 菜单开着: 这次点击是用来关菜单的, 别顺手把虫子拎走(也不会触发戳一下)
  if (menuOpen) return;
  if (!hitTest(e.clientX, e.clientY)) return;
  dragging = true;
  moved = false;
  activePointer = e.pointerId;
  down.x = e.clientX;
  down.y = e.clientY;
  grab.x = e.clientX - pet.x;
  grab.y = e.clientY - pet.y;
  pet.mode = 'drag';
  pet.vx = pet.vy = 0;
  canvas.classList.add('grabbing');
  try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
  e.preventDefault();
});

canvas.addEventListener('pointermove', (e) => {
  cursor.x = e.clientX;
  cursor.y = e.clientY;
  if (!dragging || e.pointerId !== activePointer) return;
  if (Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) > 4) moved = true;
  pet.x = clamp(e.clientX - grab.x, EDGE, maxX());
  pet.y = clamp(e.clientY - grab.y, EDGE, maxY());
});

function endDrag(e) {
  if (!dragging) return;
  if (e && activePointer !== null && e.pointerId !== activePointer) return;
  const id = activePointer;
  dragging = false;
  activePointer = null;
  canvas.classList.remove('grabbing');
  if (id !== null) {
    try { canvas.releasePointerCapture(id); } catch (_) { /* ignore */ }
  }
  if (moved) {
    goIdle(1.5);
    // 被拎起来放下的反应。不是每次都吭声, 不然挪个位置就叨叨一句太吵
    if (cfg.chatty && Math.random() < 0.6) sayChat(['drop'], 2200);
  } else {
    poke();
    // 先说话再判"烦" —— 翻脸的台词要盖过这一句
    if (cfg.chatty) sayChat(['poke'], 2200);
    onPoke(performance.now());
  }
}

canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);
window.addEventListener('blur', () => { if (dragging) endDrag(null); });

canvas.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  // 主进程随即把窗口临时设为不穿透; 恢复时会发 click-through-changed 清掉这个标记
  menuOpen = true;
  window.petAPI.openMenu();
});

canvas.addEventListener('dragstart', (e) => e.preventDefault());

window.addEventListener('resize', () => {
  if (!ready) return;
  resizeCanvas();
  clampPet();
});

boot().catch((err) => console.error('MiniPet 初始化失败:', err));

