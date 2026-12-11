'use strict';

/**
 * MiniPet —— 桌面宠物主进程
 *
 * 架构说明 (重要):
 *   早期版本用的是"一个小窗口在桌面上不停 setPosition"的做法, 在 Windows 上
 *   透明窗口每移动一次就要重新合成一次, 会明显闪烁。现在改成:
 *
 *     - 一个覆盖整个工作区、位置永不改变的透明窗口
 *     - 窗口里放一块只有虫子那么大的 canvas, 用 CSS transform 移动它
 *
 *   窗口不动 -> 不会闪烁; transform 走 GPU 合成 -> 移动丝滑。
 *   副作用是物理模拟和拖拽全部可以放在渲染进程里做, 没有 IPC 延迟。
 *
 *   主进程只负责: 窗口 / 托盘 / 右键菜单 / 配置读写。
 */

const { app, BrowserWindow, ipcMain, Menu, Tray, screen, nativeImage, shell, dialog, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const systemTools = require('./system-tools');

const ROOT = __dirname;                                    // 应用代码目录 (打包后 = resources/app)
const META_PATH = path.join(ROOT, 'assets', 'pet.json');

/**
 * 启动自同步：exe 旁边如果有源码目录，就把最新代码同步进 resources/app。
 * 有变化就重启一次让新代码生效；发布版 zip 里没有源码，自动跳过。
 * 用 MINIPET_NO_SYNC=1 可以临时关掉，排查同步本身引起的问题。
 */
if (process.env.MINIPET_NO_SYNC !== '1') {
  try {
    const sync = systemTools.syncPackagedApp();
    if (sync.ok && sync.changed > 0) {
      console.log('[MiniPet] 源码有更新，已同步 ' + sync.changed + ' 项，重启以生效');
      app.relaunch();
      app.exit(0);
    } else if (sync.errors && sync.errors.length) {
      console.error('[MiniPet] 自动同步出错：' + sync.errors.join('；'));
    }
  } catch (err) {
    console.error('[MiniPet] 自动同步失败，继续使用当前版本：' + err.message);
  }
}

/**
 * 配置文件必须落在"用户数据目录", 不能落在应用目录。
 *
 * 老版本是 path.join(__dirname, 'config.json') —— 开发态没事(项目根目录可写),
 * 打包成便携版之后就是 resources/app/config.json。用户只要把 zip 解压到
 * C:\Program Files\ 这类只读目录, writeFileSync 就会抛 EPERM/EACCES, 而
 * saveConfig() 只 console.error 一句就咽下去了 —— 用户拖完滑杆重启, 设置全丢,
 * 界面上却一句提示都没有。解压到普通目录时一切正常, 所以这个坑一直没暴露。
 *
 * app.getPath('userData') 在 Windows 上是 %APPDATA%\minipet (目录名取自
 * package.json 的 name), 一定可写, 而且跟"是否打包 / 解压到哪儿"完全无关。
 * 实测这个 API 在 app ready 之前就能取到值, 所以模块顶层直接用是安全的。
 */
const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');
const LEGACY_CONFIG_PATH = path.join(ROOT, 'config.json');   // 老版本的位置, 只用于一次性迁移

const DEFAULT_CONFIG = {
  petWidth: 150,        // 虫子显示宽度 (px)
  speed: 55,            // 爬行速度 (px/s)
  wander: true,         // 是否自动随机漫步
  alwaysOnTop: true,    // 始终置顶
  shadow: true,         // 投影, 保证浅色壁纸上也看得清
  shadowBlur: 12,
  clickThrough: true,   // 只有虫子实体区域接收鼠标, 其余区域穿透
  focusable: false,     // 点虫子不抢走当前应用的焦点
  idleMin: 2.0,         // 发呆时长下限 (秒)
  idleMax: 7.0,         // 发呆时长上限 (秒)
  opacity: 1,
  autoStart: false,     // 开机自启动
  remindAt: null,       // 定时提醒的触发时刻 (epoch ms), null = 未设置
  remindText: '时间到了！', // 到点时虫子在头顶喊出来的那句话
  chatty: true,         // 互动模式: 隔一阵子随机冒一句日常话
  chattyEvery: 3,       // 闲聊的基准间隔 (分钟), 实际会在上下浮动
  chatLines: [],        // 用户自己加的常用语, 会掺进闲聊里一起说
  aware: true,          // 对鼠标有反应: 注视 / 怕痒 / 被戳烦了会跑
  sitWarn: true,        // 久坐提醒
  sitWarnMin: 90,       // 连续无操作多少分钟算久坐
  focusWork: 25,        // 一次专注多少分钟
  focusBreak: 5,        // 专注之间的休息时长
  focusPhase: null,     // 'work' | 'break' | null
  focusUntil: null,     // 当前阶段结束时刻 (epoch ms)
  // 开机启动项被改过时的原始值: id -> base64 字节串, null 表示原本没有开关值。
  // 留在配置里是为了"恢复"能跨重启用, 清掉它就真没法还原了。
  startupBackups: {},
  // 显卡驱动有问题 / Chromium 沙箱起不来时可以打开, 强制走软件渲染
  disableGpu: false
};

// ---------------------------------------------------------------- 崩溃自愈

/**
 * 有些机器上 Chromium 的 GPU 进程在沙箱里会直接崩 (exit_code 0xC0000005),
 * 然后整个应用 FATAL: "GPU process isn't usable. Goodbye." —— 用户只会看到
 * 什么都没发生。
 *
 * 这里只负责"发现异常并让位": 以 99 退出, 由 tools/launch.js 带 --no-sandbox
 * 重新拉起一次。不在应用内 app.relaunch 是因为新进程会和旧进程的单实例锁抢时序,
 * 结果是被顶掉、什么都不剩。
 */
const CRASH_EXIT_CODE = 99;
const NOSANDBOX_FLAG = '--minipet-nosandbox';
const alreadyFellBack = process.argv.includes(NOSANDBOX_FLAG);
let crashing = false;

// 定时提醒预设。第一个是 10 秒 —— 用户要的快速档, 点完就能盯着看气泡,
// 不用等 5 分钟。控制选项里的 chips 是同一组值写在 HTML 上, 改这里记得同步。
const REMIND_PRESETS = [
  { label: '10 秒后', ms: 10 * 1000 },
  { label: '5 分钟后', ms: 5 * 60000 },
  { label: '15 分钟后', ms: 15 * 60000 },
  { label: '25 分钟后', ms: 25 * 60000 },
  { label: '45 分钟后', ms: 45 * 60000 },
  { label: '1 小时后', ms: 60 * 60000 }
];

function crashExit(reason) {
  if (crashing || alreadyFellBack) return;
  crashing = true;
  console.error('[MiniPet] ' + reason);
  if (app.isPackaged) {
    // 打包版没有 tools/launch.js 这个外部启动器, 自己带 --no-sandbox 重来一次。
    // 不用 app.relaunch: 实测在这个 GPU 崩溃场景下它没把新进程拉起来。
    // 直接 detached spawn 自己的 exe, 但**必须先释放单实例锁**, 否则新进程会被
    // 旧进程还没释放的锁顶掉、直接退出。
    console.error('[MiniPet] 打包版: 带 --no-sandbox 自行重启');
    const args = process.argv.slice(1).filter((a) => a !== '--no-sandbox')
      .concat(['--no-sandbox', NOSANDBOX_FLAG]);
    try { app.releaseSingleInstanceLock(); } catch (err) { /* 没锁就算了 */ }
    try {
      const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore' });
      child.unref();
    } catch (err) {
      console.error('[MiniPet] 重启失败:', err.message);
    }
    app.exit(0);
  } else {
    console.error('[MiniPet] 开发态: 交给 tools/launch.js 重试');
    app.exit(CRASH_EXIT_CODE);
  }
}

// 宠物渲染进程死了之后不能只是"退出重来"——在 --no-sandbox 降级实例里
// crashExit 是 no-op, 窗口会变成一个"死壳": 还挂在桌面上, 但再也不画东西,
// 定时提醒命令发进去也没人接。所以这里直接把窗口重建一个。
let petRebuilds = 0;
let lastRebuildAt = 0;

function rebuildPetWindow(reason) {
  const now = Date.now();
  if (now - lastRebuildAt > 60000) petRebuilds = 0; // 距上次重建超过 1 分钟就清零
  lastRebuildAt = now;
  if (petRebuilds >= 3) {
    console.error('[MiniPet] 宠物窗口 1 分钟内反复崩溃，放弃重建');
    crashExit('渲染进程反复崩溃');
    return;
  }
  petRebuilds += 1;
  console.error('[MiniPet] 宠物渲染进程退出(' + reason + ')，重建窗口 #' + petRebuilds);
  const old = win;
  win = null;
  if (old && !old.isDestroyed()) {
    try { old.destroy(); } catch (err) { /* 已经没了就算了 */ }
  }
  createWindow();
}

app.on('child-process-gone', (_e, details) => {
  if (details.type === 'GPU' && details.reason !== 'clean-exit') {
    crashExit('GPU 进程异常退出');
  }
});

app.on('render-process-gone', (_e, wc, details) => {
  if (details.reason === 'clean-exit') return;
  // 只有宠物窗口值得重建; 控制面板挂了用户重新打开就行
  if (win && !win.isDestroyed() && wc === win.webContents) {
    rebuildPetWindow(details.reason);
  } else {
    console.error('[MiniPet] 非宠物窗口的渲染进程退出(' + details.reason + ')，忽略');
  }
});

// ---------------------------------------------------------------- 配置

/**
 * 最近一次配置出错的信息, 会通过 panel:init / panel:sync 发给控制台显示成横幅。
 * 没出错时是 null。
 *   { kind: 'read' | 'write', message, path }
 */
let configError = null;

let writeErrorDialogShown = false;   // 对话框只弹一次, 拖滑杆时别刷屏
let writeErrorPending = false;       // ready 之前就失败了, 等 ready 再弹

/** 首次升级时把老位置的 config.json 搬到新位置。只在"新位置还没有配置"时搬一次。 */
function migrateLegacyConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) return false;
    if (!fs.existsSync(LEGACY_CONFIG_PATH)) return false;
    const raw = fs.readFileSync(LEGACY_CONFIG_PATH, 'utf8');
    JSON.parse(raw);                                  // 老文件本身就是坏的, 别搬
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, raw, 'utf8');
    console.log('[MiniPet] 旧配置已迁移: ' + LEGACY_CONFIG_PATH + ' -> ' + CONFIG_PATH);
    return true;
  } catch (err) {
    console.error('[MiniPet] 迁移旧配置失败(忽略, 继续用默认值):', err.message);
    return false;
  }
}

function configDir() {
  return path.dirname(CONFIG_PATH);
}

/** 打开配置文件; 文件还没落盘(第一次启动就写失败)就退而求其次打开目录 */
function openConfigFile() {
  try {
    if (fs.existsSync(CONFIG_PATH)) { shell.openPath(CONFIG_PATH); return; }
  } catch (err) { /* 落到下面打开目录 */ }
  openConfigFolder();
}

function openConfigFolder() {
  try {
    fs.mkdirSync(configDir(), { recursive: true });
  } catch (err) { /* 建不出来就让 openPath 自己报错 */ }
  shell.openPath(configDir());
}

/**
 * 写盘失败必须让用户**看见**。
 *
 * 这里最坏的情况是"设置看起来改成功了, 重启后全没了"——静默失败, 用户会一直以为
 * 是自己操作错了。所以三路同时提示:
 *   1. 系统对话框(最可靠, 不依赖任何窗口还开着)
 *   2. 虫子头顶的气泡
 *   3. 控制选项顶部的横幅(常驻, 直到某次写成功为止)
 * 对话框只弹一次: 拖一格滑杆写一次盘, 每次都弹窗会把应用变成砖头。
 */
function reportConfigError(kind, err) {
  const message = (err && err.message) ? err.message : String(err);
  configError = { kind: kind, message: message, path: CONFIG_PATH };
  console.error('[MiniPet] 配置' + (kind === 'read' ? '读取' : '写入') + '失败:', message);

  if (kind !== 'write') return;

  // loadConfig() 在模块顶层就执行了, 那一刻 win / panel 这些 let 还在 TDZ 里,
  // 所以 ready 之前只记账, 等 whenReady 再补提示(见 app.whenReady 里的 writeErrorPending)。
  if (!app.isReady()) { writeErrorPending = true; return; }

  if (!writeErrorDialogShown) {
    writeErrorDialogShown = true;
    showConfigErrorDialog();
  }
  sendCmd('say', { text: '设置存不下来…', holdMs: 8000 });
  syncPanel();
}

function showConfigErrorDialog() {
  if (!configError) return;
  const isRead = configError.kind === 'read';
  dialog.showMessageBox({
    type: 'error',
    title: 'MiniPet 无法' + (isRead ? '读取' : '保存') + '设置',
    message: isRead
      ? '配置文件读不出来，这次是按默认设置启动的。'
      : '设置改不进去，重启后会恢复成原来的样子。',
    detail: '配置路径：' + configError.path + '\n错误：' + configError.message + '\n\n' +
      '常见原因是这个目录没有写权限（安全软件拦截、磁盘只读等）。\n' +
      (isRead
        ? '继续改任何一项设置都会把这个文件覆盖掉，先确认一下里面是不是有你要保留的东西。'
        : '可以先把路径里的权限放开，或者手动把设置写进这个文件，然后重启 MiniPet。'),
    buttons: ['知道了', '打开配置文件夹'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  }).then((r) => {
    if (r.response === 1) openConfigFolder();
  }).catch(() => { /* 弹窗本身失败就算了, 横幅还在 */ });
}

/** 低层写盘。成功返回 true; 失败会把错误记下来并提示用户。 */
function writeConfig(obj) {
  try {
    fs.mkdirSync(configDir(), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(obj, null, 2), 'utf8');
    if (configError && configError.kind === 'write') {
      // 之前写不进去, 现在好了 —— 把横幅撤掉
      configError = null;
      writeErrorDialogShown = false;
      syncPanel();
    }
    return true;
  } catch (err) {
    reportConfigError('write', err);
    return false;
  }
}

function loadConfig() {
  const loaded = Object.assign({}, DEFAULT_CONFIG);
  migrateLegacyConfig();
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      Object.assign(loaded, JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
    } else {
      // 第一次跑: 立刻落一份默认配置, 这样右键菜单里的"打开配置文件"能直接打开它
      writeConfig(loaded);
    }
  } catch (err) {
    // 读失败(文件坏了 / 没权限)不致命, 用默认值继续跑, 但要留痕
    reportConfigError('read', err);
  }
  return loaded;
}

function saveConfig() {
  writeConfig(cfg);
}

let cfg = loadConfig();
if (cfg.disableGpu) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
}

let win = null;
let panel = null;
let tray = null;
let taskWin = null;
let panelClosedAt = 0;   // 面板关闭时刻, 用来区分"用户点了任务栏"和"焦点被动甩过来"
let paused = false;
let meta = { frameWidth: 480, frameHeight: 211, columns: 6, rows: 5, frameCount: 30, fps: 30 };

// 调试开关: 带 MINIPET_DEBUG=1 启动时, 渲染进程的内部状态会打到 stdout,
// 并且主进程会把渲染进程的 console 转发出来。tools/probe_aware.py 靠它取证。
const DEBUG = !!process.env.MINIPET_DEBUG;

// ---------------------------------------------------------------- 工具

function readMeta() {
  try {
    Object.assign(meta, JSON.parse(fs.readFileSync(META_PATH, 'utf8')));
  } catch (err) {
    console.error('读取 assets/pet.json 失败, 使用默认值:', err.message);
  }
  return meta;
}

function primaryWorkArea() {
  return screen.getPrimaryDisplay().workArea;
}

// 命令队列。渲染进程还没起来时 webContents.send 会被静默丢掉 —— 定时提醒
// 恰好会在开机后 1 秒内触发, 窗口八成还没加载完, 所以先攒着, 等 sendEnv 时补发。
const pendingCmds = [];

function sendCmd(type, extra) {
  if (!win || win.isDestroyed()) return;
  const msg = Object.assign({ type }, extra || {});
  if (win.webContents.isLoading()) { pendingCmds.push(msg); return; }
  win.webContents.send('pet:cmd', msg);
}

function flushCmds() {
  if (!win || win.isDestroyed()) return;
  while (pendingCmds.length) win.webContents.send('pet:cmd', pendingCmds.shift());
}

function sendEnv() {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('pet:env', Object.assign({ meta: Object.assign({ debug: DEBUG }, meta) }, cfg));
  flushCmds();
}

function syncPanel() {
  if (!panel || panel.isDestroyed()) return;
  panel.webContents.send('panel:sync', { cfg, meta, paused, configError });
}

// ---------------------------------------------------------------- 配置写入

// 控制台和右键菜单都走这里, 保证两边的数值永远一致
const RANGE = {
  petWidth: [60, 480],
  speed: [0, 400],
  opacity: [0.2, 1],
  shadowBlur: [0, 40],
  idleMin: [0, 20],
  idleMax: [0, 30],
  chattyEvery: [1, 60],
  sitWarnMin: [10, 240],
  focusWork: [5, 120],
  focusBreak: [1, 30]
};
const BOOLEANS = ['wander', 'shadow', 'alwaysOnTop', 'clickThrough', 'autoStart', 'chatty', 'aware', 'sitWarn'];

/**
 * 开机自启动。走 Electron 官方的 setLoginItemSettings —— Windows 上它写的
 * 就是 HKCU\Software\Microsoft\Windows\CurrentVersion\Run 这个键。
 *
 * 注意开发态: process.execPath 是 electron.exe, 不带项目根目录的话开机只会
 * 拉起一个空壳, 所以在未打包时把根目录显式塞回去。打包版不需要, 反而可能是
 * 多余的参数, 所以用 isPackaged 分开处理。
 */
function setAutoStart(on) {
  try {
    app.setLoginItemSettings({
      openAtLogin: !!on,
      args: on && !app.isPackaged ? [__dirname] : []
    });
  } catch (err) {
    console.error('设置开机自启动失败:', err.message);
  }
}

// ---------------------------------------------------------------- 定时提醒

/**
 * 提醒的触发时刻存在 config 里(绝对时间戳), 而不是存"还剩多少秒"。
 * 这样中途崩溃重启、甚至关机再开, 时间都还对得上 —— 存相对秒数的话,
 * 每次重启都会偷偷把截止时间往后推。
 */
let remindTimer = null;

/**
 * 菜单/托盘里只显示**绝对触发时刻**, 不显示"还剩多少秒"。
 *
 * Windows 的原生菜单打开之后就是一张快照: 托盘菜单是资源管理器弹的,
 * 右键菜单是 popup 出来的原生窗口, 都没有任何办法在开着的时候往里刷标签。
 * "剩余 X 分 XX 秒"这种会跳字的文案放进去, 用户盯着它一秒秒不动, 只会
 * 觉得坏了。绝对时刻是永不过期的正确答案, 要看实时倒计时去控制选项。
 */
function fmtRemindAt(at) {
  const d = new Date(at);
  const now = new Date();
  const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return '今天 ' + hm;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (d.getFullYear() === tomorrow.getFullYear() &&
      d.getMonth() === tomorrow.getMonth() &&
      d.getDate() === tomorrow.getDate()) return '明天 ' + hm;
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm;
}

function fireRemind() {
  const text = cfg.remindText || '时间到了！';
  cfg.remindAt = null;
  saveConfig();
  // 提醒要比闲聊的台词挂得久一些, 不然一晃就没了
  sendCmd('say', { text: text, holdMs: 8000 });
  refreshTray();
  syncPanel();
}

function startRemindTimer() {
  if (remindTimer) clearInterval(remindTimer);
  remindTimer = setInterval(() => {
    // 专注和提醒共用一个 1 秒的节拍, 没必要再开一个定时器
    focusTick();
    if (!cfg.remindAt) return;
    if (Date.now() >= cfg.remindAt) { fireRemind(); return; }
    // 不再每秒重建菜单: 菜单标签是绝对触发时刻, 打开后本来也不需要动;
    // 每秒 setContextMenu 纯属浪费, 菜单开着的时候重建还可能捣乱。
    // 状态变化(设置/取消/触发)各自都会调 refreshTray, 菜单不会过期。
  }, 1000);
}

// ---------------------------------------------------------------- 久坐提醒

/**
 * powerMonitor.getSystemIdleTime() 给的是"系统空闲了多少秒"—— 统计的是**全局**
 * 键鼠输入, 不管用户正在用哪个应用, 也不需要任何权限。
 *
 * 它比定时提醒聪明的地方就在这儿: 定时提醒只知道"时间到了", 这个知道你其实
 * 一直没起身。15 秒查一次足够, 再密没有意义。
 *
 * 提醒过一次就置 sitArmed=false, 直到用户真的动过(idle 掉回 60 秒内)才重新武装 ——
 * 否则人不在电脑前, 虫子会每 15 秒喊一次。
 */
let sitTimer = null;
let sitArmed = true;
const SIT_POLL_MS = 15000;

function startSitWatch() {
  if (sitTimer) clearInterval(sitTimer);
  sitTimer = setInterval(() => {
    if (!cfg.sitWarn) { sitArmed = true; return; }
    let idle = 0;
    try {
      idle = powerMonitor.getSystemIdleTime();
    } catch (err) {
      return;                                    // 拿不到就算了, 别让异常打断定时器
    }
    if (idle < 60) { sitArmed = true; return; }
    const need = Math.max(10, Number(cfg.sitWarnMin) || 90) * 60;
    if (idle < need || !sitArmed) return;
    sitArmed = false;
    if (DEBUG) console.log('t=' + Date.now() + ' sit fire idle=' + idle + 's');
    sendCmd('say', { text: Math.round(idle / 60) + ' 分钟没动了', holdMs: 9000 });
  }, SIT_POLL_MS);
}

// ---------------------------------------------------------------- 专注模式

/**
 * 番茄钟。状态全落在 config 里(focusPhase + focusUntil 绝对时刻), 而不是内存里
 * 的倒计时 —— 中途重启, 剩下的时间照样对得上, 跟定时提醒是一个道理。
 *
 * 渲染进程读这两个字段自己决定行为: 工作阶段不漫步、不说话(见 pet.js 的 isFocusWork)。
 * 主进程只管推进阶段和喊话。
 */
function isFocusOn() {
  return !!(cfg.focusUntil && cfg.focusUntil > Date.now());
}

function focusTick() {
  if (!cfg.focusUntil) return;
  if (Date.now() < cfg.focusUntil) return;

  if (cfg.focusPhase === 'work') {
    const brk = Math.max(1, Number(cfg.focusBreak) || 5);
    applyConfig({ focusPhase: 'break', focusUntil: Date.now() + brk * 60000 }, 'system');
    sendCmd('say', { text: '休息 ' + brk + ' 分钟吧', holdMs: 9000 });
  } else {
    applyConfig({ focusPhase: null, focusUntil: null }, 'system');
    sendCmd('say', { text: '回来继续吧', holdMs: 6000 });
  }
}

function clampCfg(cfgObj) {
  for (const k of Object.keys(RANGE)) {
    const n = Number(cfgObj[k]);
    if (!isFinite(n)) continue;
    cfgObj[k] = Math.min(RANGE[k][1], Math.max(RANGE[k][0], n));
  }
  if (cfgObj.idleMax < cfgObj.idleMin) cfgObj.idleMax = cfgObj.idleMin;
}

/**
 * 常用语清洗。
 *
 * 用户是在控制台里一句句加的, 但 config.json 是纯文本文件, 谁都能手改 —— 数组里
 * 混进数字、空串、一句三百字的长文, 都得在**入口**挡掉。渲染进程那边气泡是单行
 * 文本, 长句会被逐字砍成「今天过得怎…」, 超长到离谱还会把测量逻辑拖慢。
 * 顺便去重: 同一句存两遍, 抽中的概率就翻倍, 而且看起来像 bug。
 */
const CHAT_LINE_MAX = 50;   // 最多存多少条
const CHAT_LINE_LEN = 24;   // 单条最长多少个字

function sanitizeLines(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const raw of v) {
    if (typeof raw !== 'string') continue;
    const s = raw.replace(/\s+/g, ' ').trim().slice(0, CHAT_LINE_LEN);
    if (!s || out.indexOf(s) >= 0) continue;
    out.push(s);
    if (out.length >= CHAT_LINE_MAX) break;
  }
  return out;
}

function sameLines(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * 应用一批配置改动。
 * @param {object} patch  只包含要改的键
 * @param {'panel'|'menu'|'system'} source  改动来源, 用来决定要不要回推给控制台
 */
function applyConfig(patch, source) {
  if (!patch || typeof patch !== 'object') return;

  const before = {
    alwaysOnTop: cfg.alwaysOnTop,
    clickThrough: cfg.clickThrough,
    autoStart: cfg.autoStart
  };

  let touched = false;
  let addedLine = '';
  for (const k of Object.keys(patch)) {
    if (!(k in DEFAULT_CONFIG)) continue;         // 白名单, 防止写入奇怪的东西
    if (k === 'disableGpu' || k === 'focusable') continue;  // 这两个要重启才生效
    if (k === 'chatLines') {
      const next = sanitizeLines(patch.chatLines);
      if (sameLines(cfg.chatLines, next)) continue;
      // 记下这次新加的那句, 待会儿让它当场念一遍
      for (const s of next) if (cfg.chatLines.indexOf(s) < 0) addedLine = s;
      cfg.chatLines = next;
      touched = true;
      continue;
    }
    const v = BOOLEANS.includes(k) ? !!patch[k] : patch[k];
    if (cfg[k] === v) continue;
    cfg[k] = v;
    touched = true;
  }
  if (!touched) {
    if (source !== 'panel') syncPanel();
    return;
  }

  clampCfg(cfg);

  // 需要立刻作用到窗口上的两项
  if (win && !win.isDestroyed()) {
    if (before.alwaysOnTop !== cfg.alwaysOnTop) {
      win.setAlwaysOnTop(cfg.alwaysOnTop !== false, 'screen-saver');
    }
    if (before.clickThrough !== cfg.clickThrough) {
      win.setIgnoreMouseEvents(cfg.clickThrough !== false, { forward: true });
      sendCmd('click-through-changed', { value: cfg.clickThrough !== false });
    }
  }

  // 自启动不进窗口, 直接动系统登录项
  if (before.autoStart !== cfg.autoStart) {
    setAutoStart(cfg.autoStart !== false);
  }

  saveConfig();
  sendEnv();
  // 新加的常用语当场念一遍。不这么做的话, 用户加完得等下一次闲聊(默认最长半小时)
  // 才知道有没有生效 —— 中间这段时间足够让人怀疑是不是没存上。
  if (addedLine) sendCmd('say', { text: addedLine, holdMs: 3000 });
  refreshTray();
  if (source !== 'panel') syncPanel();
}

/**
 * 右键菜单 / 托盘菜单里的一键清理：不弹面板、不问第二下，点了就干。
 * 只碰最保守的那一份 —— 白名单里过期的临时文件和缓存 + 工具自己标了
 * recommend 的更新助手。回收站、用户勾选过的其他进程，一律不碰。
 */
let quickCleanRunning = false;

async function quickClean() {
  if (quickCleanRunning) {
    sendCmd('say', { text: '正忙着清呢', holdMs: 2500 });
    return;
  }
  quickCleanRunning = true;
  const say = (text, holdMs) => sendCmd('say', { text, holdMs: holdMs || 3500 });
  say('我把垃圾扫一扫', 3000);
  try {
    const junk = await systemTools.scanJunk();
    const ids = junk.ok
      ? junk.categories.filter((c) => !c.special && !c.warning && c.files > 0).map((c) => c.id)
      : [];
    const cleaned = ids.length ? await systemTools.cleanJunk(ids) : { ok: true, freed: 0 };

    const procs = await systemTools.scanProcesses();
    const pids = procs.ok ? procs.processes.filter((p) => p.recommend).map((p) => p.pid) : [];
    const killed = pids.length ? await systemTools.killProcesses(pids) : { ok: true, killed: 0 };

    const freed = cleaned.ok ? cleaned.freed || 0 : 0;
    const n = killed.ok ? killed.killed || 0 : 0;
    if (!junk.ok || !cleaned.ok || !procs.ok || !killed.ok) {
      console.error('[quickClean] 部分失败:', { junk, cleaned, procs, killed });
      say('清了一部分，详情看控制台', 5000);
      return;
    }
    if (!freed && !n) say('挺干净的，没啥要清', 3500);
    else say('腾出 ' + fmtBytes(freed) + '，送走 ' + n + ' 个进程', 4500);
  } catch (err) {
    console.error('[quickClean] 失败:', err);
    say('清理没成，看控制台', 4000);
  } finally {
    quickCleanRunning = false;
  }
}

function runAction(action) {
  switch (action) {
    case 'openConfigFolder':
      openConfigFolder();
      break;
    case 'quickClean':
      quickClean();
      break;
    case 'recenter':
      sendCmd('recenter');
      break;
    case 'chatNow':
      // 台词库和选句逻辑都在渲染进程里(那边才知道现在几点、上一句说了什么),
      // 主进程只负责说"现在说一句"
      sendCmd('chat-now');
      break;
    case 'focusStart': {
      const mins = Math.max(5, Number(cfg.focusWork) || 25);
      applyConfig({ focusPhase: 'work', focusUntil: Date.now() + mins * 60000 }, 'system');
      sendCmd('say', { text: '专注 ' + mins + ' 分钟', holdMs: 4000 });
      break;
    }
    case 'focusStop':
      applyConfig({ focusPhase: null, focusUntil: null }, 'system');
      sendCmd('say', { text: '好，不专注了', holdMs: 3000 });
      break;
    case 'togglePause':
      paused = !paused;
      sendCmd(paused ? 'pause' : 'resume');
      syncPanel();
      refreshTray();
      break;
    case 'toggleVisible':
      if (!win || win.isDestroyed()) break;
      if (win.isVisible()) {
        win.hide();
      } else {
        win.showInactive();
        if (cfg.clickThrough !== false) win.setIgnoreMouseEvents(true, { forward: true });
        sendEnv();
      }
      refreshTray();   // 菜单里"隐藏它/显示它"的标签要跟着变
      break;
    case 'reset': {
      // 这两个要重启才生效; 启动项备份是"恢复"的唯一凭据, 恢复默认也不能抹掉
      const keep = {
        disableGpu: cfg.disableGpu,
        focusable: cfg.focusable,
        startupBackups: cfg.startupBackups || {}
      };
      Object.assign(cfg, DEFAULT_CONFIG, keep);
      // DEFAULT_CONFIG.chatLines 是个共享的空数组, 拷贝一份, 免得以后哪儿就地 push 把它污染了
      cfg.chatLines = [];
      // autoStart 默认 false, 得顺手把系统登录项也撤掉, 否则配置和系统对不上
      setAutoStart(cfg.autoStart === true);
      if (win && !win.isDestroyed()) {
        win.setAlwaysOnTop(cfg.alwaysOnTop !== false, 'screen-saver');
        win.setIgnoreMouseEvents(cfg.clickThrough !== false, { forward: true });
        sendCmd('click-through-changed', { value: cfg.clickThrough !== false });
      }
      saveConfig();
      sendEnv();
      syncPanel();
      refreshTray();
      break;
    }
    default:
      break;
  }
}

// ---------------------------------------------------------------- 控制台窗口

function openPanel() {
  if (panel && !panel.isDestroyed()) {
    panel.show();
    panel.focus();
    syncPanel();
    return;
  }

  // 内容实测要 1165px 才完全不滚, 但工作区只有 1019 —— 所以 body 仍会滚一点。
  // 这里尽量给高(留 40px 余量), 滚动条交给 .body 自己扛, 底部按钮是 flex:none 永远看得见。
  const wa = primaryWorkArea();
  const panelH = Math.min(950, Math.max(480, wa.height - 40));
  const panelW = 420;

  panel = new BrowserWindow({
    width: panelW,
    height: panelH,
    minWidth: 380,
    minHeight: 420,
    frame: false,
    transparent: false,
    backgroundColor: '#f5f3ee',
    resizable: true,
    maximizable: false,
    fullscreenable: false,
    // 面板自己不占任务栏: 任务栏上永远只有一个 "MiniPet" 按钮(见 createTaskbarEntry),
    // 点它就打开/前置本面板。否则 Win11 会把两个窗口合并成一个图标, 点下去先弹
    // 缩略图选择框, 反而绕远。
    skipTaskbar: true,
    title: 'MiniPet 控制选项',
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  // 显式居中。不给 x/y 时 Electron 会自己居中, 但被夹高/夹矮后最好再算一次, 免得贴边
  panel.setBounds({
    x: Math.round(wa.x + (wa.width - panelW) / 2),
    y: Math.round(wa.y + (wa.height - panelH) / 2),
    width: panelW,
    height: panelH
  });

  panel.setMenu(null);
  panel.loadFile(path.join(ROOT, 'renderer', 'panel.html'));
  panel.once('ready-to-show', () => { panel.show(); panel.focus(); });
  panel.on('closed', () => { panel = null; panelClosedAt = Date.now(); });
}

// ---------------------------------------------------------------- 窗口

function createWindow() {
  const wa = primaryWorkArea();

  win = new BrowserWindow({
    x: wa.x,
    y: wa.y,
    width: wa.width,
    height: wa.height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: cfg.focusable !== false,
    alwaysOnTop: cfg.alwaysOnTop !== false,
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });

  win.setAlwaysOnTop(cfg.alwaysOnTop !== false, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.loadFile(path.join(ROOT, 'renderer', 'index.html'));

  win.once('ready-to-show', () => {
    win.showInactive();
    // 整个窗口默认鼠标穿透, 只有光标压在虫子身上时才接管
    if (cfg.clickThrough !== false) win.setIgnoreMouseEvents(true, { forward: true });
    sendEnv();
  });

  win.webContents.on('did-finish-load', sendEnv);
  if (DEBUG) {
    win.webContents.on('console-message', (e) => {
      if (e && e.message) console.log('[render]', e.message);
    });
  }
  win.on('closed', () => { win = null; });
}

function fitToWorkArea() {
  if (!win || win.isDestroyed()) return;
  const wa = primaryWorkArea();
  win.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
  positionTaskbarEntry();
  sendEnv();
}

// ---------------------------------------------------------------- 任务栏入口

/**
 * 桌宠主窗口是 skipTaskbar 的 —— 用户从任务栏根本找不到它, 也就没法"点任务栏图标
 * 打开设置"。这里单独开一个**只为占一个任务栏按钮**的窗口:
 *
 *   - 1x1 像素、全透明、贴在工作区右下角 -> 肉眼看不见, 也挡不住任何东西
 *   - 但它是个真实"可见"窗口, Windows 就会给它一个任务栏按钮, 标题 MiniPet
 *   - 建完立刻最小化 -> 点按钮时从最小化恢复 -> restore 事件 -> 打开控制面板
 *
 * 为什么不直接给桌宠主窗口加任务栏按钮:
 *   1. 主窗口默认 focusable:false(点虫子不抢当前应用焦点), 收不到 focus 事件;
 *   2. 它是覆盖整屏的透明窗口, 任务栏缩略图会是一片空白, 鼠标悬停预览很怪。
 *
 * 为什么不用 hide(): Windows 上被隐藏的窗口**没有**任务栏按钮, 必须真的可见。
 */
function createTaskbarEntry() {
  if (taskWin && !taskWin.isDestroyed()) return;

  taskWin = new BrowserWindow({
    // 贴住工作区右下角, 1x1 且全透明 —— 等同于不存在
    x: -1,
    y: -1,
    width: 1,
    height: 1,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: false,   // ← 关键: 要的就是这个任务栏按钮
    title: 'MiniPet',
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });

  taskWin.setMenu(null);
  positionTaskbarEntry();
  // Windows 会把窗口夹到最小跟踪尺寸(实测 32x37), 做不到真正的 1x1。万一它没被
  // 最小化、就那么贴在右下角, 这 32x37 会吃掉鼠标点击 —— 所以让它整体穿透。
  // 穿透只影响窗口自身的鼠标输入, 任务栏按钮是 shell 的东西, 照常能点。
  taskWin.setIgnoreMouseEvents(true);
  taskWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    '<!doctype html><meta charset="utf-8"><title>MiniPet</title>' +
    '<body style="margin:0;background:transparent"></body>'));
  // 让它保持"最小化"状态: 任务栏按钮照样在(最小化窗口一定带按钮), 但窗口永远
  // 不是前台窗口 —— 这样就不会出现"控制面板关掉后 Windows 把焦点甩过来、又自动
  // 弹开面板"的死循环。
  taskWin.showInactive();
  taskWin.minimize();

  // 点任务栏按钮 -> 窗口从最小化恢复 -> 打开控制面板, 然后立刻再最小化回去
  taskWin.on('restore', () => {
    openPanel();
    if (taskWin && !taskWin.isDestroyed()) taskWin.minimize();
  });
  // 兜底: 某些情况下点击只给 focus 不给 restore
  taskWin.on('focus', () => {
    if (Date.now() - panelClosedAt < 800) return;  // 面板刚关, 这个焦点是被动甩来的
    openPanel();
  });

  taskWin.on('closed', () => { taskWin = null; });
}

/** 把任务栏入口窗口钉回工作区右下角(显示器变化后要重新钉一次)。 */
function positionTaskbarEntry() {
  if (!taskWin || taskWin.isDestroyed()) return;
  const wa = primaryWorkArea();
  taskWin.setBounds({ x: wa.x + wa.width - 1, y: wa.y + wa.height - 1, width: 1, height: 1 });
}

// ---------------------------------------------------------------- 菜单

function buildMenuTemplate() {
  // 面板滑杆的 5 档大小和这里保持一致, 免得右键菜单和控制窗口给出同样的值却显示不同的名字
  const sizeLabel = (w) => (w <= 100 ? '很小' : w <= 150 ? '小' : w <= 220 ? '中' : w <= 440 ? '大' : '巨大');
  const SIZES = [90, 150, 220, 320, 440];
  const SPEEDS = [
    { label: '慢吞吞', v: 22 },
    { label: '正常', v: 55 },
    { label: '挺快', v: 110 },
    { label: '起飞', v: 220 }
  ];
  return [
    { label: '一键清理（垃圾 + 无用进程）', click: () => runAction('quickClean') },
    { label: '打开控制选项…', click: openPanel },
    {
      label: paused ? '继续活动' : '虫子暂时停止',
      click: () => runAction('togglePause')
    },
    { type: 'separator' },
    ...(cfg.remindAt && cfg.remindAt > Date.now()
      ? [{ label: '⏱ ' + fmtRemindAt(cfg.remindAt) + ' 触发', enabled: false }, { type: 'separator' }]
      : []),
    {
      label: '大小',
      submenu: SIZES.map((w) => ({
        label: sizeLabel(w) + '（' + w + ' px）',
        type: 'radio',
        checked: cfg.petWidth === w,
        click: () => applyConfig({ petWidth: w }, 'menu')
      }))
    },
    {
      label: '速度',
      submenu: SPEEDS.map((o) => ({
        label: o.label + '（' + o.v + ' px/s）',
        type: 'radio',
        checked: cfg.speed === o.v,
        click: () => applyConfig({ speed: o.v }, 'menu')
      }))
    },
    {
      label: '不透明度',
      submenu: [0.2, 0.4, 0.6, 0.8, 1].map((v) => ({
        label: Math.round(v * 100) + '%',
        type: 'radio',
        checked: Math.abs((cfg.opacity == null ? 1 : cfg.opacity) - v) < 0.01,
        click: () => applyConfig({ opacity: v }, 'menu')
      }))
    },
    { type: 'separator' },
    {
      label: '开机自启动',
      type: 'checkbox',
      checked: cfg.autoStart === true,
      click: (item) => applyConfig({ autoStart: item.checked }, 'menu')
    },
    {
      // 互动栏的定时提醒: 和控制选项里同一套预设。第一个是 10 秒, 专门用来
      // 快速验证"到点冒气泡"整条链路; 提醒语沿用控制选项里设的那句。
      label: '定时提醒',
      submenu: [
        ...REMIND_PRESETS.map((p) => ({
          label: p.label,
          click: () => applyConfig({
            remindAt: Date.now() + p.ms,
            remindText: cfg.remindText || '时间到了！'
          }, 'menu')
        })),
        ...(cfg.remindAt && cfg.remindAt > Date.now()
          ? [
              { type: 'separator' },
              { label: '取消提醒', click: () => applyConfig({ remindAt: null }, 'menu') }
            ]
          : [])
      ]
    },
    { type: 'separator' },
    {
      label: '互动模式（随机说点话）',
      type: 'checkbox',
      checked: cfg.chatty !== false,
      click: (item) => applyConfig({ chatty: item.checked }, 'menu')
    },
    { label: '让它说一句', click: () => runAction('chatNow') },
    // 专注只留一个入口: 没在专注时是"专注 N 分钟", 专注中变成"结束专注"。
    // 两个都摆出来的话总有一个是灰的, 反而要先读一遍才知道当前什么状态。
    isFocusOn()
      ? { label: '结束专注', click: () => runAction('focusStop') }
      : { label: '专注 ' + (cfg.focusWork || 25) + ' 分钟', click: () => runAction('focusStart') },
    { type: 'separator' },
    {
      label: '对鼠标有反应',
      type: 'checkbox',
      checked: cfg.aware !== false,
      click: (item) => applyConfig({ aware: item.checked }, 'menu')
    },
    {
      label: '久坐提醒',
      type: 'checkbox',
      checked: cfg.sitWarn !== false,
      click: (item) => applyConfig({ sitWarn: item.checked }, 'menu')
    },
    {
      label: '自动漫步',
      type: 'checkbox',
      checked: cfg.wander !== false,
      click: (item) => applyConfig({ wander: item.checked }, 'menu')
    },
    {
      label: '投影',
      type: 'checkbox',
      checked: cfg.shadow !== false,
      click: (item) => applyConfig({ shadow: item.checked }, 'menu')
    },
    {
      label: '始终置顶',
      type: 'checkbox',
      checked: cfg.alwaysOnTop !== false,
      click: (item) => applyConfig({ alwaysOnTop: item.checked }, 'menu')
    },
    {
      label: '空白处鼠标穿透',
      type: 'checkbox',
      checked: cfg.clickThrough !== false,
      click: (item) => applyConfig({ clickThrough: item.checked }, 'menu')
    },
    { type: 'separator' },
    { label: '叫它回到屏幕中间', click: () => runAction('recenter') },
    { label: win && win.isVisible() ? '隐藏它' : '显示它', click: () => runAction('toggleVisible') },
    { label: '打开配置文件', click: openConfigFile },
    { label: '打开配置文件夹', click: openConfigFolder },
    { type: 'separator' },
    { label: '退出', click: () => { app.isQuitting = true; app.quit(); } }
  ];
}

function popupMenu() {
  if (!win || win.isDestroyed()) return;
  // 菜单开着期间临时关掉鼠标穿透 —— 这是"点哪儿都能关菜单"的关键。
  // 背景: 虫窗除了虫身那一小块, 其余全是鼠标穿透的。点在菜单以外的地方,
  // 点击会被"转发"给下面的窗口, 菜单的模态循环根本收不到这次点击, 于是
  // 菜单永远不关, 用户只能点回虫身(唯一把点击交给本窗口的区域)才关得掉。
  // 整块窗口都收点击之后, 点在菜单外的点击才会被模态循环当成"取消"。
  // 菜单项照样点得动: popup 的 window 参数让菜单成为本窗口的 owned 窗口,
  // owned 窗口在 z 序上恒在 owner 之上, 菜单区域里的点击先命中菜单自己。
  // 副作用(可接受): 菜单开着的时候点击不会穿透到别的应用 —— 这正是模态菜单
  // 该有的行为, 和系统里任何右键菜单一样。
  const restoreThrough = cfg.clickThrough !== false;
  if (restoreThrough) win.setIgnoreMouseEvents(false);

  const finish = () => {
    if (restoreThrough && win && !win.isDestroyed()) {
      win.setIgnoreMouseEvents(true, { forward: true });
      // 渲染进程缓存了 ignoring/hovering, 这条命令让它重新对齐
      sendCmd('click-through-changed', { value: true });
    }
  };

  try {
    Menu.buildFromTemplate(buildMenuTemplate()).popup({
      window: win,
      callback: finish   // 菜单关闭时恢复穿透(sync / async 两种模式都走这里)
    });
  } catch (err) {
    console.error('弹出右键菜单失败:', err.message);
    finish();   // 别把窗口留在不穿透的状态
  }
}

/** 配置变了以后刷新托盘菜单, 让勾选状态跟着走 */
function refreshTray() {
  if (!tray || tray.isDestroyed()) return;
  // 悬停托盘图标就能看到提醒状态, 不用开菜单 —— 工具提示是可以实时刷新的
  const active = cfg.remindAt && cfg.remindAt > Date.now();
  tray.setToolTip('MiniPet —— 一只在桌面上蠕动的小虫子' +
    (active ? '，⏱ ' + fmtRemindAt(cfg.remindAt) + ' 触发' : ''));
  tray.setContextMenu(Menu.buildFromTemplate(buildMenuTemplate()));
}

function createTray() {
  const iconPath = path.join(ROOT, 'assets', 'tray.png');
  let img = nativeImage.createFromPath(iconPath);
  if (img.isEmpty()) img = nativeImage.createEmpty();
  tray = new Tray(img.resize({ width: 16, height: 16 }));
  tray.setToolTip('MiniPet —— 一只在桌面上蠕动的小虫子');
  refreshTray();
  tray.on('click', () => runAction('toggleVisible'));
  tray.on('double-click', openPanel);
}

// ---------------------------------------------------------------- IPC

function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return Math.round(n) + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

/**
 * 面板传过来的 id / PID 不能在 IPC 边界上胡来: 全是数字或短字符串, 数量也设上限。
 * 系统工具那边还会按白名单再查一遍, 这里是第一道门。
 */
function cleanList(v, kind, max) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const item of v) {
    if (kind === 'pid') {
      const n = Number(item);
      if (Number.isInteger(n) && n > 0 && out.indexOf(n) < 0) out.push(n);
    } else if (typeof item === 'string' && item.length <= 120 && out.indexOf(item) < 0) {
      out.push(item);
    }
    if (out.length >= max) break;
  }
  return out;
}

function setupIpc() {
  ipcMain.handle('pet:meta', () => meta);
  ipcMain.on('pet:ready', sendEnv);
  ipcMain.on('pet:menu', popupMenu);

  // ---- 控制台 ----
  ipcMain.handle('panel:init', () => ({ cfg, meta, paused, configError }));
  ipcMain.on('panel:set', (_e, patch) => applyConfig(patch, 'panel'));
  ipcMain.on('panel:action', (_e, action) => runAction(action));
  ipcMain.on('panel:close', () => { if (panel && !panel.isDestroyed()) panel.close(); });

  // ---- 系统关怀: 面板只能传 id / PID, 路径与进程名单全在主进程现扫现算 ----
  ipcMain.handle('sys:scanJunk', () => systemTools.scanJunk());
  ipcMain.handle('sys:cleanJunk', async (_e, ids) => {
    const r = await systemTools.cleanJunk(cleanList(ids, 'id', 20));
    if (r.ok && r.freed > 0) sendCmd('say', { text: '清掉 ' + fmtBytes(r.freed), holdMs: 4000 });
    return r;
  });
  ipcMain.handle('sys:scanProcesses', () => systemTools.scanProcesses());
  ipcMain.handle('sys:killProcesses', async (_e, pids) => {
    const r = await systemTools.killProcesses(cleanList(pids, 'pid', 100));
    if (r.ok && r.killed > 0) sendCmd('say', { text: '送走 ' + r.killed + ' 个进程', holdMs: 4000 });
    return r;
  });
  ipcMain.handle('sys:scanStartup', () => systemTools.scanStartupItems());
  ipcMain.handle('sys:setStartup', async (_e, items) => {
    const patch = (Array.isArray(items) ? items : []).slice(0, 50)
      .filter((x) => x && typeof x === 'object' && typeof x.id === 'string')
      .map((x) => ({ id: x.id.slice(0, 120), enable: !!x.enable }));
    if (!cfg.startupBackups || typeof cfg.startupBackups !== 'object') cfg.startupBackups = {};
    const r = await systemTools.applyStartupItems(patch, cfg.startupBackups);
    if (r.ok) { saveConfig(); syncPanel(); }
    return r;
  });
  ipcMain.handle('sys:restoreStartup', async (_e, ids) => {
    if (!cfg.startupBackups || typeof cfg.startupBackups !== 'object') cfg.startupBackups = {};
    const r = await systemTools.restoreStartupItems(cleanList(ids, 'id', 50), cfg.startupBackups);
    if (r.ok) { saveConfig(); syncPanel(); }
    return r;
  });

  // 只有鼠标真的压在虫子实体上时才接管鼠标, 其余时候让点击穿透到桌面
  ipcMain.on('pet:set-ignore-mouse', (_e, ignore) => {
    if (!win || win.isDestroyed()) return;
    if (cfg.clickThrough === false) return;
    win.setIgnoreMouseEvents(!!ignore, { forward: true });
  });
}

// ---------------------------------------------------------------- 生命周期

app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    if (win && !win.isDestroyed()) {
      win.showInactive();
      if (cfg.clickThrough !== false) win.setIgnoreMouseEvents(true, { forward: true });
      sendEnv();
    }
    // 已经有一个实例在跑时, `minipet --panel` 就当作"打开控制台"
    if (argv.includes('--panel')) openPanel();
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    readMeta();
    setupIpc();
    createWindow();
    createTaskbarEntry();
    createTray();
    if (process.argv.includes('--panel')) openPanel();
    // 配置是在 app ready 之前读的, 那会儿还没法弹窗, 这里补上
    if (writeErrorPending) {
      writeErrorPending = false;
      writeErrorDialogShown = true;
      showConfigErrorDialog();
    }
    // 上次开着自启动退出的, 这次把系统登录项对齐一下, 防止有人手动清了注册表
    if (cfg.autoStart !== false) setAutoStart(true);
    startRemindTimer();
    startSitWatch();

    screen.on('display-metrics-changed', fitToWorkArea);
    screen.on('display-added', fitToWorkArea);
    screen.on('display-removed', fitToWorkArea);
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    app.isQuitting = true;
    if (remindTimer) clearInterval(remindTimer);
    if (sitTimer) clearInterval(sitTimer);
  });
}
