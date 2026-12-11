'use strict';

/**
 * MiniPet 控制台
 *
 * 面板上所有控件都是"即时生效"的: 拖动滑杆 -> 立刻推给主进程 -> 主进程写 config
 * 并广播给宠物窗口。下面的预览区用 assets/preview-bg.mp4 当背景, 实时按当前
 * 大小和速度把虫子放进去走一遍, 所见即所得。
 */

const $ = (id) => document.getElementById(id);

const canvas = $('preview');
const ctx = canvas.getContext('2d');
const stage = $('stage');
const video = $('bgvideo');

let state = { cfg: null, meta: null, paused: false, configError: null };
let sheet = null;
let ready = false;
let dpr = 1;

// 预览里虫子的位置/朝向
const walk = { x: 0, dir: 1, flip: false, clockStart: 0 };

const ASPECT_FALLBACK = 480 / 211;

/**
 * 滑杆清单。bindAll() 绑事件和 applyState() 回填共用这一份，
 * 别再各写一遍 id / 配置键 / 格式化函数 —— 以前两边对不上过一次。
 * 发呆的两个滑杆共用一个输出框，最终文本由 refreshIdleOut() 合成。
 */
const RANGE_FIELDS = [
  { id: 's-size', out: 'o-size', key: 'petWidth', fmt: (v) => Math.round(v) + ' px' },
  { id: 's-opacity', out: 'o-opacity', key: 'opacity', fmt: (v) => Math.round(v * 100) + '%' },
  { id: 's-shadow', out: 'o-shadow', key: 'shadowBlur', fmt: (v) => Math.round(v) },
  { id: 's-speed', out: 'o-speed', key: 'speed', fmt: (v) => Math.round(v) + ' px/s' },
  { id: 's-idlemin', out: 'o-idle', key: 'idleMin', fmt: (v) => v.toFixed(1) },
  { id: 's-idlemax', out: 'o-idle', key: 'idleMax', fmt: (v) => v.toFixed(1) },
  { id: 's-chatty', out: 'o-chatty', key: 'chattyEvery', fmt: (v) => Math.round(v) + ' 分钟' },
  { id: 's-focus', out: 'o-focus', key: 'focusWork', fmt: (v) => Math.round(v) + ' 分钟' },
  { id: 's-sitwarn', out: 'o-sitwarn', key: 'sitWarnMin', fmt: (v) => Math.round(v) + ' 分钟' }
];

// ---------------------------------------------------------------- 启动

async function boot() {
  state = await window.petAPI.panelInit();

  sheet = new Image();
  sheet.src = '../assets/pet-sheet.png';
  await sheet.decode();

  ready = true;
  bindAll();
  applyState(state);
  resizeCanvas();
  walk.clockStart = performance.now();
  requestAnimationFrame(loop);
}

window.petAPI.onPanelSync((s) => {
  state = s;
  if (!ready) return;
  applyState(s);
});

// ---------------------------------------------------------------- 控件绑定

function setPct(el) {
  const min = Number(el.min);
  const max = Number(el.max);
  const v = Number(el.value);
  el.style.setProperty('--pct', (((v - min) / (max - min)) * 100).toFixed(2) + '%');
}

/**
 * 把一个 range 绑定到配置键上。
 * @param {string} key       config 键名
 * @param {Function} format  值 -> 显示文本
 */
function bindRange(id, outId, key, format) {
  const el = $(id);
  const out = $(outId);

  el.addEventListener('input', () => {
    const v = Number(el.value);
    setPct(el);
    out.textContent = format(v);
    state.cfg[key] = v;
    const patch = { [key]: v };
    if (key === 'idleMin' && state.cfg.idleMax < v) {
      state.cfg.idleMax = v;
      const other = $('s-idlemax');
      other.value = v;
      setPct(other);
      patch.idleMax = v;
    }
    if (key === 'idleMax' && state.cfg.idleMin > v) {
      state.cfg.idleMin = v;
      const other = $('s-idlemin');
      other.value = v;
      setPct(other);
      patch.idleMin = v;
    }
    refreshIdleOut();
    syncChips();
    window.petAPI.panelSet(patch);
  });
}

function bindToggle(id, key) {
  const el = $(id);
  el.addEventListener('change', () => {
    state.cfg[key] = el.checked;
    window.petAPI.panelSet({ [key]: el.checked });
  });
  return el;
}

function syncChips() {
  document.querySelectorAll('.chip').forEach((chip) => {
    const target = chip.closest('.chips').dataset.target;
    if (!target) return;   // 互动区的分钟 chips 不驱动滑杆, 跳过
    const v = Number(chip.dataset.value);
    const cur = target === 's-size' ? state.cfg.petWidth : state.cfg.speed;
    chip.classList.toggle('on', Math.abs(cur - v) < 0.5);
  });
}

function refreshIdleOut() {
  $('o-idle').textContent =
    state.cfg.idleMin.toFixed(1) + ' ~ ' + state.cfg.idleMax.toFixed(1) + ' 秒';
}

function bindAll() {
  for (const f of RANGE_FIELDS) bindRange(f.id, f.out, f.key, f.fmt);

  bindToggle('c-shadow', 'shadow');
  bindToggle('c-wander', 'wander');
  bindToggle('c-ontop', 'alwaysOnTop');
  bindToggle('c-through', 'clickThrough');
  bindToggle('c-autostart', 'autoStart');
  bindToggle('c-chatty', 'chatty');
  bindToggle('c-sitwarn', 'sitWarn');

  document.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const target = chip.closest('.chips').dataset.target;
      if (!target) return;      // 分钟 chips 有自己的处理器
      const v = Number(chip.dataset.value);
      const slider = $(target);
      slider.value = v;
      slider.dispatchEvent(new Event('input'));
    });
  });

  $('btn-close').addEventListener('click', () => window.petAPI.panelClose());
  $('btn-open-config').addEventListener('click', () => window.petAPI.panelAction('openConfigFolder'));
  $('btn-recenter').addEventListener('click', () => window.petAPI.panelAction('recenter'));
  $('btn-reset').addEventListener('click', () => window.petAPI.panelAction('reset'));
  $('btn-pause').addEventListener('click', () => window.petAPI.panelAction('togglePause'));
  $('btn-chat-now').addEventListener('click', () => window.petAPI.panelAction('chatNow'));

  $('btn-chat-add').addEventListener('click', addChatLine);
  $('i-chat-line').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addChatLine(); }
  });
  renderBuiltin();

  $('btn-bg').addEventListener('click', () => {
    stage.classList.toggle('no-bg');
    const off = stage.classList.contains('no-bg');
    if (off) video.pause(); else video.play().catch(() => { /* 自动播放被拒就算了 */ });
  });

  // 投影关掉时, 强度滑杆变灰
  $('c-shadow').addEventListener('change', () => {
    $('s-shadow').classList.toggle('dim', !$('c-shadow').checked);
  });

  // 互动模式关掉时, 间隔滑杆变灰
  $('c-chatty').addEventListener('change', () => {
    $('s-chatty').classList.toggle('dim', !$('c-chatty').checked);
  });

  // 久坐提醒关掉时, 阈值滑杆变灰
  $('c-sitwarn').addEventListener('change', () => {
    $('s-sitwarn').classList.toggle('dim', !$('c-sitwarn').checked);
  });

  $('btn-focus').addEventListener('click', () => {
    const cfg = (state && state.cfg) || {};
    const on = cfg.focusUntil && cfg.focusUntil > Date.now();
    window.petAPI.panelAction(on ? 'focusStop' : 'focusStart');
  });

  bindReminder();
  bindCleaner();

  window.addEventListener('resize', resizeCanvas);
}

// ---------------------------------------------------------------- 互动：定时提醒

// 用户选中的时长只是"待发射"的值, 真正生效的是 config 里的 remindAt 绝对时间戳
let remindMs = 900000;   // 默认 15 分钟

function formatMs(ms) {
  if (ms < 60000) return Math.round(ms / 1000) + ' 秒';
  const m = Math.round(ms / 60000);
  return m >= 60 ? (m / 60) + ' 小时' : m + ' 分钟';
}

function syncRemindChips() {
  document.querySelectorAll('#remind-chips .chip').forEach((chip) => {
    chip.classList.toggle('on', Number(chip.dataset.ms) === remindMs);
  });
}

/** 每秒刷新一次顶部状态条。时间判断全看 config 里的 remindAt / focusUntil, 面板只是读 */
function tickRemind() {
  const cfg = (state && state.cfg) || {};
  const badge = $('remind-badge');
  if (!badge) return;
  const text = $('remind-strip-text');
  const cancelBtn = $('btn-remind-cancel');
  const startBtn = $('btn-remind-start');
  const focusBtn = $('btn-focus');

  const focusAt = cfg.focusUntil;
  const focusOn = !!(focusAt && focusAt > Date.now());
  if (focusBtn) focusBtn.textContent = focusOn ? '结束专注' : '开始专注';

  // 专注优先显示: 它是有明确结束时刻的"当前状态", 提醒只是待触发的定时器
  if (focusOn) {
    const s = Math.max(0, Math.round((focusAt - Date.now()) / 1000));
    const m = Math.floor(s / 60);
    const mm = (m > 0 ? m + ' 分 ' : '') + String(s % 60).padStart(2, '0') + ' 秒';
    const work = cfg.focusPhase === 'work';
    badge.textContent = work ? '专注' : '休息';
    text.textContent = '剩余 ' + mm + (work ? ' · 虫子安静陪着你' : ' · 起来活动一下');
    cancelBtn.hidden = false;
    cancelBtn.textContent = '结束专注';
    startBtn.textContent = '开始计时';
    return;
  }

  cancelBtn.textContent = '取消';
  const at = cfg.remindAt;
  if (at && at > Date.now()) {
    const left = Math.max(0, at - Date.now());
    const s = Math.round(left / 1000);
    const m = Math.floor(s / 60);
    const mm = (m > 0 ? m + ' 分 ' : '') + String(s % 60).padStart(2, '0') + ' 秒';
    badge.textContent = '⏱';
    text.textContent = '剩余 ' + mm + ' · ' + (cfg.remindText || '时间到了！');
    cancelBtn.hidden = false;
    startBtn.textContent = '重新计时';
  } else {
    badge.textContent = '互动';
    text.textContent = '定时提醒，到点虫子会喊出来';
    cancelBtn.hidden = true;
    startBtn.textContent = '开始计时';
  }
}

function bindReminder() {
  document.querySelectorAll('#remind-chips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      remindMs = Number(chip.dataset.ms);
      $('o-remind-min').textContent = formatMs(remindMs);
      syncRemindChips();
    });
  });

  $('i-remind-text').addEventListener('change', () => {
    const v = $('i-remind-text').value.trim() || '时间到了！';
    state.cfg.remindText = v;
    window.petAPI.panelSet({ remindText: v });
  });

  $('btn-remind-start').addEventListener('click', () => {
    const v = $('i-remind-text').value.trim() || '时间到了！';
    state.cfg.remindText = v;
    window.petAPI.panelSet({
      remindAt: Date.now() + remindMs,
      remindText: v
    });
  });

  $('btn-remind-cancel').addEventListener('click', () => {
    const cfg = (state && state.cfg) || {};
    // 状态条上这个按钮在专注期间是"结束专注", 别把它当成取消提醒
    if (cfg.focusUntil && cfg.focusUntil > Date.now()) {
      window.petAPI.panelAction('focusStop');
      return;
    }
    window.petAPI.panelSet({ remindAt: null });
  });

  setInterval(tickRemind, 1000);
}

// ---------------------------------------------------------------- 系统关怀

const cleaner = { junk: [], processes: [], startup: [] };
const armTimers = new WeakMap();

function formatBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return Math.round(n) + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function setCleanResult(id, text, isError) {
  const el = $(id);
  if (!el) return;
  el.textContent = text || '';
  el.hidden = !text;
  el.classList.toggle('error', !!isError);
}

/** 破坏性操作要点两下：第一下只是把它变成"再点一次确认"，4 秒后自动取消 */
function armButton(btn, onConfirm) {
  if (armTimers.has(btn)) {
    clearTimeout(armTimers.get(btn));
    armTimers.delete(btn);
    btn.textContent = btn.dataset.normal || btn.textContent;
    onConfirm();
    return;
  }
  btn.dataset.normal = btn.textContent;
  btn.textContent = '再点一次确认';
  const timer = setTimeout(() => {
    armTimers.delete(btn);
    btn.textContent = btn.dataset.normal || '确认';
  }, 4000);
  armTimers.set(btn, timer);
}

function checkedIds(listId) {
  return Array.from(document.querySelectorAll('#' + listId + ' input[type=checkbox]:checked'))
    .map((el) => el.dataset.id)
    .filter(Boolean);
}

function emptyItem(text) {
  const li = document.createElement('li');
  li.className = 'clean-empty';
  li.textContent = text;
  return li;
}

function addTag(parent, text, warn) {
  const tag = document.createElement('span');
  tag.className = 'clean-tag' + (warn ? ' warn' : '');
  tag.textContent = text;
  parent.appendChild(tag);
}

/** 三个清理列表共用的骨架：li > [checkbox, span.clean-main > (name, meta)] */
function renderCheckList(listId, items, emptyText, fill) {
  const list = $(listId);
  list.textContent = '';
  if (!items.length) {
    list.appendChild(emptyItem(emptyText));
    return;
  }
  for (const item of items) {
    const li = document.createElement('li');
    li.className = 'clean-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    const main = document.createElement('span');
    main.className = 'clean-main';
    const name = document.createElement('span');
    name.className = 'clean-name';
    const meta = document.createElement('span');
    meta.className = 'clean-meta';
    fill(item, { li, cb, name, meta });
    main.appendChild(name);
    main.appendChild(meta);
    li.appendChild(cb);
    li.appendChild(main);
    list.appendChild(li);
  }
}

function renderJunk(categories) {
  cleaner.junk = categories || [];
  renderCheckList('junk-list', cleaner.junk, '没有可清理的项目。', (c, { cb, name, meta }) => {
    cb.checked = !!c.defaultChecked;
    cb.dataset.id = c.id;
    name.textContent = c.label;
    if (c.warning) addTag(name, '不可恢复', true);
    if (c.truncated) addTag(name, '仅统计前 3 万项');
    meta.textContent = c.files + ' 个文件 · ' + formatBytes(c.bytes) + ' · ' + c.note;
  });
  $('o-junk').textContent = cleaner.junk.length ? '已扫描' : '无结果';
  $('btn-junk-clean').disabled = !cleaner.junk.length;
}

function renderProcesses(items) {
  cleaner.processes = items || [];
  renderCheckList('proc-list', cleaner.processes, '没有可安全结束的后台进程。', (p, { li, cb, name, meta }) => {
    cb.checked = !!p.recommend;
    cb.dataset.id = String(p.pid);
    name.textContent = p.name;
    if (p.recommend) addTag(name, '建议结束');
    meta.textContent = 'PID ' + p.pid + ' · ' + p.mem + ' MB · 运行 ' + p.ageMin +
      ' 分钟 · ' + p.path + (p.user ? ' · ' + p.user : '');
    li.title = p.cmd || p.path;
  });
  $('o-proc').textContent = cleaner.processes.length ? cleaner.processes.length + ' 个可选' : '无结果';
  $('btn-proc-kill').disabled = !cleaner.processes.length;
}

function refreshStartupButtons() {
  const n = checkedIds('startup-list').length;
  $('btn-startup-off').disabled = n === 0;
  $('btn-startup-on').disabled = n === 0;
  const backups = (state.cfg && state.cfg.startupBackups) || {};
  const canRestore = checkedIds('startup-list').some((id) => Object.prototype.hasOwnProperty.call(backups, id));
  $('btn-startup-restore').disabled = !canRestore;
}

function renderStartup(items) {
  cleaner.startup = items || [];
  const backups = (state.cfg && state.cfg.startupBackups) || {};
  renderCheckList('startup-list', cleaner.startup, '没读到开机启动项。', (item, { li, cb, name, meta }) => {
    cb.disabled = !item.editable;
    cb.dataset.id = item.id;
    cb.addEventListener('change', refreshStartupButtons);
    name.textContent = item.name;
    addTag(name, item.enabled ? '已启用' : '已禁用', !item.enabled);
    if (Object.prototype.hasOwnProperty.call(backups, item.id)) addTag(name, '可恢复');
    if (!item.editable) addTag(name, item.note || '只读', true);
    meta.textContent = item.command;
    li.title = item.command;
  });
  $('o-startup').textContent = cleaner.startup.length ? cleaner.startup.length + ' 项' : '无结果';
  refreshStartupButtons();
}

/**
 * 三个扫描按钮的差别只有：调哪个接口、结果挂在哪个字段、怎么渲染、怎么总结。
 * 把共同流程（忙态、失败提示、异常兜底）收在一处，避免三份几乎一样的 try/finally。
 */
const SCAN_KINDS = {
  junk: {
    btn: 'btn-junk-scan', label: '扫描垃圾', result: 'junk-result', key: 'categories',
    api: () => window.petAPI.sysScanJunk(), render: renderJunk,
    summary: (r) => {
      let files = 0;
      let bytes = 0;
      for (const c of r.categories) { files += c.files || 0; bytes += c.bytes || 0; }
      return '扫到 ' + files + ' 个过期文件，约 ' + formatBytes(bytes) + '。回收站需要单独勾选。';
    }
  },
  processes: {
    btn: 'btn-proc-scan', label: '扫描进程', result: 'proc-result', key: 'processes',
    api: () => window.petAPI.sysScanProcesses(), render: renderProcesses,
    summary: (r) => '检查了 ' + r.scanned + ' 个进程，' + r.processes.length +
      ' 个可以安全结束（默认只勾更新助手）。'
  },
  startup: {
    btn: 'btn-startup-scan', label: '扫描启动项', result: 'startup-result', key: 'items',
    api: () => window.petAPI.sysScanStartup(), render: renderStartup,
    summary: (r) => '读到 ' + r.items.length + ' 项；系统级和 MiniPet 自己的项目不能在这儿改。'
  }
};

async function doScan(kind, silent) {
  const k = SCAN_KINDS[kind];
  const btn = $(k.btn);
  btn.disabled = true;
  btn.textContent = '扫描中…';
  if (!silent) setCleanResult(k.result, '');
  try {
    const r = await k.api();
    if (!r.ok) {
      k.render([]);
      setCleanResult(k.result, r.error || '扫描失败', true);
      return;
    }
    k.render(r[k.key]);
    if (!silent) setCleanResult(k.result, k.summary(r));
  } catch (e) {
    setCleanResult(k.result, String(e && e.message || e), true);
  } finally {
    btn.disabled = false;
    btn.textContent = k.label;
  }
}

const doScanJunk = (silent) => doScan('junk', silent);
const doScanProcesses = (silent) => doScan('processes', silent);
const doScanStartup = (silent) => doScan('startup', silent);

/** 四个破坏性按钮共用的忙态 / 报错 / 恢复按钮文字流程 */
async function runCleanAction(btnId, defaultLabel, busyLabel, resultId, failText, apiCall, onSuccess) {
  const btn = $(btnId);
  const normal = btn.dataset.normal || defaultLabel;
  btn.disabled = true;
  btn.textContent = busyLabel;
  try {
    const r = await apiCall();
    if (!r.ok) { setCleanResult(resultId, r.error || failText, true); return; }
    await onSuccess(r);
  } catch (e) {
    setCleanResult(resultId, String(e && e.message || e), true);
  } finally {
    btn.disabled = false;
    btn.textContent = normal;
  }
}

function doCleanJunk() {
  const ids = checkedIds('junk-list');
  if (!ids.length) return;
  return runCleanAction('btn-junk-clean', '清理选中', '清理中…', 'junk-result', '清理失败',
    () => window.petAPI.sysCleanJunk(ids), async (r) => {
      let deleted = 0;
      let failed = 0;
      let freed = 0;
      const errors = [];
      for (const one of r.results || []) {
        deleted += one.deleted || 0;
        failed += one.failed || 0;
        freed += one.freed || 0;
        if (!one.ok) errors.push(one.error || one.id + ' 清理失败');
      }
      setCleanResult('junk-result', '删掉 ' + deleted + ' 个文件，腾出 ' + formatBytes(freed) +
        (failed ? '；' + failed + ' 个被占用已跳过' : '') + '。' +
        (errors.length ? ' ' + errors.join('；') : ''), errors.length > 0);
      await doScanJunk(true);
    });
}

function doKillProcesses() {
  const pids = checkedIds('proc-list').map(Number).filter((n) => n > 0);
  if (!pids.length) return;
  return runCleanAction('btn-proc-kill', '结束选中', '结束中…', 'proc-result', '结束失败',
    () => window.petAPI.sysKillProcesses(pids), async (r) => {
      let failed = 0;
      for (const one of r.results || []) if (!one.ok) failed++;
      setCleanResult('proc-result', '结束了 ' + r.killed + ' 个进程' +
        (failed ? '，' + failed + ' 个失败（可能已退出或需要管理员权限）' : '') + '。');
      await doScanProcesses(true);
    });
}

function doStartupAction(enable) {
  const ids = checkedIds('startup-list');
  if (!ids.length) return;
  return runCleanAction(
    enable ? 'btn-startup-on' : 'btn-startup-off',
    enable ? '启用选中' : '禁用选中', '处理中…', 'startup-result', '修改失败',
    () => window.petAPI.sysSetStartup(ids.map((id) => ({ id, enable }))),
    async (r) => {
      setCleanResult('startup-result', '已' + (enable ? '启用' : '禁用') + ' ' + (r.changed || 0) +
        ' 项，原设置已备份，随时可以恢复。');
      await doScanStartup(true);
    });
}

function doRestoreStartup() {
  const ids = checkedIds('startup-list');
  if (!ids.length) return;
  return runCleanAction('btn-startup-restore', '恢复选中', '恢复中…', 'startup-result', '恢复失败',
    () => window.petAPI.sysRestoreStartup(ids), async (r) => {
      setCleanResult('startup-result', '恢复了 ' + (r.changed || 0) + ' 项。');
      await doScanStartup(true);
    });
}

function bindCleaner() {
  $('btn-junk-scan').addEventListener('click', () => doScanJunk(false));
  $('btn-proc-scan').addEventListener('click', () => doScanProcesses(false));
  $('btn-startup-scan').addEventListener('click', () => doScanStartup(false));

  $('btn-junk-clean').addEventListener('click', () => armButton($('btn-junk-clean'), doCleanJunk));
  $('btn-proc-kill').addEventListener('click', () => armButton($('btn-proc-kill'), doKillProcesses));
  $('btn-startup-off').addEventListener('click', () => armButton($('btn-startup-off'), () => doStartupAction(false)));
  $('btn-startup-on').addEventListener('click', () => armButton($('btn-startup-on'), () => doStartupAction(true)));
  $('btn-startup-restore').addEventListener('click', () => armButton($('btn-startup-restore'), doRestoreStartup));
}

// ---------------------------------------------------------------- 互动：常用语

const CHAT_LINE_MAX = 50;    // 跟主进程 sanitizeLines 的上限保持一致

function chatLines() {
  return (state.cfg && Array.isArray(state.cfg.chatLines)) ? state.cfg.chatLines : [];
}

/**
 * 重画常用语列表。
 *
 * 全部用 createElement + textContent 拼, 不碰 innerHTML —— 这些字符串是用户自己
 * 敲的, 面板又带着 CSP, 走文本节点最省事, 也顺手把「<」之类的东西当普通字符。
 */
function renderChatLines() {
  const lines = chatLines();
  const list = $('chat-line-list');
  list.textContent = '';

  if (!lines.length) {
    const empty = document.createElement('li');
    empty.className = 'line-empty';
    empty.textContent = '还没有自定义常用语，虫子现在只说内置的那些。';
    list.appendChild(empty);
  } else {
    lines.forEach((text, i) => {
      const li = document.createElement('li');
      li.className = 'line-item';

      const span = document.createElement('span');
      span.className = 'line-text';
      span.textContent = text;
      span.title = text;

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'line-del';
      del.title = '删掉这句';
      del.textContent = '×';
      del.addEventListener('click', () => removeChatLine(i));

      li.appendChild(span);
      li.appendChild(del);
      list.appendChild(li);
    });
  }

  $('o-chat-count').textContent = lines.length + ' 条';
  $('btn-chat-add').disabled = lines.length >= CHAT_LINE_MAX;
  $('i-chat-line').disabled = lines.length >= CHAT_LINE_MAX;
}

function commitChatLines(next) {
  state.cfg.chatLines = next;
  window.petAPI.panelSet({ chatLines: next });
  renderChatLines();
}

function addChatLine() {
  const input = $('i-chat-line');
  const text = input.value.replace(/\s+/g, ' ').trim().slice(0, 16);
  if (!text) return;
  const lines = chatLines().slice();
  // 重复的、或者已经存满 50 条, 就当没点过 —— 静默忽略比弹个提示框轻
  if (lines.length >= CHAT_LINE_MAX || lines.indexOf(text) >= 0) { input.value = ''; return; }
  lines.push(text);
  commitChatLines(lines);
  input.value = '';
  input.focus();
}

function removeChatLine(index) {
  const lines = chatLines().slice();
  if (index < 0 || index >= lines.length) return;
  lines.splice(index, 1);
  commitChatLines(lines);
}

/** 内置台词只读展示。数据来自 chat-lines.js, 和宠物窗口用的是同一份 */
function renderBuiltin() {
  const box = $('chat-builtin');
  if (!box || typeof CHAT_LINES === 'undefined') return;
  box.textContent = '';

  for (const [key, label] of CHAT_POOL_LABELS) {
    const items = CHAT_LINES[key];
    if (!items || !items.length) continue;

    const group = document.createElement('div');
    group.className = 'builtin-group';

    const title = document.createElement('div');
    title.className = 'builtin-title';
    title.textContent = label;

    const chips = document.createElement('div');
    chips.className = 'builtin-chips';
    for (const s of items) {
      const chip = document.createElement('span');
      chip.className = 'builtin-chip';
      chip.textContent = s;
      chips.appendChild(chip);
    }

    group.appendChild(title);
    group.appendChild(chips);
    box.appendChild(group);
  }
}

// ---------------------------------------------------------------- 状态回填

function applyState(s) {
  state = s;
  const cfg = s.cfg;

  for (const f of RANGE_FIELDS) {
    const el = $(f.id);
    el.value = cfg[f.key];
    setPct(el);
    $(f.out).textContent = f.fmt(cfg[f.key]);
  }
  refreshIdleOut();   // 两个发呆滑杆共用一个输出框，这里覆盖成 "a ~ b 秒"

  $('c-shadow').checked = cfg.shadow !== false;
  $('c-wander').checked = cfg.wander !== false;
  $('c-ontop').checked = cfg.alwaysOnTop !== false;
  $('c-through').checked = cfg.clickThrough !== false;
  $('c-autostart').checked = cfg.autoStart === true;
  $('c-chatty').checked = cfg.chatty !== false;
  $('c-sitwarn').checked = cfg.sitWarn !== false;
  $('s-shadow').classList.toggle('dim', !$('c-shadow').checked);
  $('s-chatty').classList.toggle('dim', cfg.chatty === false);
  $('s-sitwarn').classList.toggle('dim', cfg.sitWarn === false);

  $('i-remind-text').value = cfg.remindText || '时间到了！';

  $('btn-pause').textContent = s.paused ? '继续活动' : '暂停活动';
  $('btn-pause').classList.toggle('primary', !!s.paused);

  syncChips();
  syncRemindChips();
  renderChatLines();
  tickRemind();
  renderConfigAlert(s);
}

/**
 * 配置读写出问题时在顶部挂一条横幅。
 *
 * 写失败是最阴的一种 bug: 面板上滑杆照动、数字照变, 用户以为改好了, 重启才发现
 * 全没了 —— 而且因为没有任何报错, 只会怀疑是自己点错了。所以这里必须显眼、
 * 常驻(主进程某次写盘成功后会把它清掉), 并且直接给出路径。
 */
function renderConfigAlert(s) {
  const box = $('config-alert');
  const text = $('config-alert-text');
  const err = s && s.configError;
  if (!err) { box.hidden = true; return; }
  box.hidden = false;
  const what = err.kind === 'read'
    ? '配置文件读不出来，当前是按默认值在跑。'
    : '设置存不进去，重启后会恢复成原来的样子。';
  text.textContent = what + ' ' + err.path + '（' + err.message + '）';
}

// ---------------------------------------------------------------- 预览

function resizeCanvas() {
  dpr = Math.max(1, window.devicePixelRatio || 1);
  const w = stage.clientWidth;
  const h = stage.clientHeight;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
}

function metrics() {
  const aspect = state.meta ? state.meta.frameWidth / state.meta.frameHeight : ASPECT_FALLBACK;
  const petW = Math.max(20, state.cfg.petWidth);
  const stageW = stage.clientWidth;
  const scale = Math.min(1, (stageW - 56) / petW);
  const w = petW * scale;
  const h = w / aspect;
  const pad = Math.max(2, Math.round(w * 0.07));
  return { scale, w, h, pad, stageW };
}

function loop(now) {
  requestAnimationFrame(loop);
  if (!ready || !sheet) return;

  let dt = (now - (loop.last || now)) / 1000;
  loop.last = now;
  if (!(dt > 0)) dt = 1 / 60;
  if (dt > 0.1) dt = 0.1;

  const m = metrics();

  // 虫子沿地面左右走, 走到头就掉头 —— 顺便演示左右翻转
  walk.x += walk.dir * state.cfg.speed * m.scale * dt;
  const leftLimit = 12;
  const rightLimit = Math.max(leftLimit + 1, m.stageW - m.w - 12);
  if (walk.x <= leftLimit) { walk.x = leftLimit; walk.dir = 1; }
  if (walk.x >= rightLimit) { walk.x = rightLimit; walk.dir = -1; }
  walk.flip = walk.dir > 0;      // 素材头朝左, 往右走就镜像

  // 缩放提示
  const tag = $('stage-tag');
  const label = m.scale >= 0.999 ? '1:1' : '缩放 ' + Math.round(m.scale * 100) + '%';
  if (tag.textContent !== label) tag.textContent = label;

  draw(m, now);
}

function draw(m, now) {
  const meta = state.meta;
  const cfg = state.cfg;

  const total = meta ? meta.frameCount : 30;
  const fps = meta ? meta.fps : 30;
  const idx = ((Math.floor((now - walk.clockStart) / 1000 * fps) % total) + total) % total;
  const cols = meta ? meta.columns : 6;
  const fw = meta ? meta.frameWidth : 480;
  const fh = meta ? meta.frameHeight : 211;
  const col = idx % cols;
  const row = Math.floor(idx / cols);

  const groundY = canvas.height / dpr - m.h - Math.round(canvas.height / dpr * 0.16);

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalAlpha = cfg.opacity == null ? 1 : cfg.opacity;

  ctx.save();
  if (walk.flip) {
    ctx.translate(walk.x + m.w / 2, 0);
    ctx.scale(-1, 1);
    ctx.translate(-(walk.x + m.w / 2), 0);
  }
  if (cfg.shadow) {
    ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
    ctx.shadowBlur = (cfg.shadowBlur || 12) * m.scale;
    ctx.shadowOffsetY = 3 * m.scale;
  }
  ctx.drawImage(sheet, col * fw, row * fh, fw, fh,
    walk.x, groundY, m.w, m.h);
  ctx.restore();

  ctx.globalAlpha = 1;
}

boot().catch((err) => console.error('控制台初始化失败:', err));
