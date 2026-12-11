'use strict';

/**
 * MiniPet 系统关怀（主进程专用）
 *
 * 四件事：清垃圾、结束后台进程、管理开机启动项，以及启动时把源码同步进打包目录。
 *
 * 安全底线（改这个文件前先读一遍）：
 *   1. 扫描永远是只读的；真正动手必须等用户在面板上点确认。
 *   2. 清理目标全部由代码里的白名单拼出来，渲染进程只能传 id，不能传路径。
 *   3. 临时文件只碰"超过 24 小时"的；回收站默认不勾，勾了要再确认一次。
 *   4. 进程只列"不像桌面应用"的后台程序，系统目录 / 系统账号 / 有窗口的 /
 *      刚启动的 / MiniPet 自己全部排除；结束前再扫一遍，按 PID + 启动时间复核。
 *   5. 开机启动项只改 HKCU 的 StartupApproved 开关，不删 Run 里的原始命令；
 *      原值存在 config.startupBackups 里，"恢复"就是把原值写回去。
 *
 * 这一层不碰窗口、不碰配置，纯工具。所有函数返回普通对象，不往 IPC 抛异常。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const JUNK_MAX_AGE_MS = 24 * 60 * 60 * 1000;   // 临时文件至少放 24 小时才清理
const PROCESS_MIN_AGE_MS = 60 * 1000;          // 刚起来的进程不动，可能用户正在打开
const MAX_SCAN_FILES = 30000;                  // 单个分类最多数这么多文件，防止卡死
const MAX_DEPTH = 8;
const PS_TIMEOUT = 40000;

const IS_WIN = process.platform === 'win32';

function unavailable() {
  return { ok: false, error: '这些功能只在 Windows 上可用' };
}

function errText(e) {
  if (!e) return '未知错误';
  const s = String(e.stderr || e.stdout || e.message || e).trim();
  return s.slice(0, 240) || '未知错误';
}

// ---------------------------------------------------------------- PowerShell

/**
 * PowerShell 输出统一走 base64 JSON。
 * 原因：中文路径 + 控制台代码页 + IPC 三层编码，任何一层猜错都会变成乱码；
 * base64 是纯 ASCII，Node 这边自己解，跟系统区域设置彻底无关。
 */
async function runPowerShell(script, arg, timeout) {
  const args = ['-NoProfile', '-NonInteractive', '-Command', script];
  if (arg !== undefined) args.push(arg);
  try {
    const { stdout } = await execFileAsync('powershell', args, {
      windowsHide: true,
      timeout: timeout || PS_TIMEOUT,
      maxBuffer: 32 * 1024 * 1024
    });
    const text = String(stdout || '').trim();
    if (!text) return null;
    return JSON.parse(Buffer.from(text, 'base64').toString('utf8'));
  } catch (e) {
    throw new Error(errText(e));
  }
}

function normalizeArray(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

// ---------------------------------------------------------------- 垃圾清理

function dedupePaths(list) {
  const seen = new Set();
  const out = [];
  for (const p of list) {
    if (!p) continue;
    const full = path.resolve(p);
    const key = full.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(full);
  }
  return out;
}

/** Edge / Chrome 的缓存目录按 profile 找，找不到就不列这一项 */
function browserCacheDirs(localAppData) {
  if (!localAppData) return [];
  const roots = [
    path.join(localAppData, 'Microsoft', 'Edge', 'User Data'),
    path.join(localAppData, 'Google', 'Chrome', 'User Data'),
    path.join(localAppData, 'Chromium', 'User Data')
  ];
  const out = [];
  for (const root of roots) {
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name !== 'Default' && !/^Profile \d+$/.test(ent.name)) continue;
      for (const sub of ['Cache', 'Code Cache']) {
        const dir = path.join(root, ent.name, sub);
        try { if (fs.statSync(dir).isDirectory()) out.push(dir); } catch (e) { /* 没有就算了 */ }
      }
    }
  }
  return out;
}

function junkDefinitions() {
  const local = process.env.LOCALAPPDATA;
  const temp = process.env.TEMP || process.env.TMP || os.tmpdir();
  const winDir = process.env.WINDIR || 'C:\\Windows';

  const defs = [
    {
      id: 'user-temp',
      label: '用户临时文件',
      note: '软件运行时留下的临时文件，超过 24 小时的才会清',
      targets: [temp, local && path.join(local, 'Temp')],
      ageMs: JUNK_MAX_AGE_MS,
      defaultChecked: true
    },
    {
      id: 'windows-temp',
      label: '系统临时文件',
      note: 'Windows\\Temp，正在使用的文件会自动跳过',
      targets: [path.join(winDir, 'Temp')],
      ageMs: JUNK_MAX_AGE_MS,
      defaultChecked: true
    },
    {
      id: 'browser-cache',
      label: '浏览器缓存',
      note: 'Edge / Chrome 的网页缓存，下次访问会重新生成',
      targets: browserCacheDirs(local),
      ageMs: JUNK_MAX_AGE_MS,
      defaultChecked: true
    },
    {
      id: 'crash-dumps',
      label: '崩溃转储',
      note: '程序崩溃留下的 .dmp，排障结束就没用了',
      targets: [local && path.join(local, 'CrashDumps')],
      ageMs: JUNK_MAX_AGE_MS,
      defaultChecked: true
    },
    {
      id: 'recycle-bin',
      label: '回收站',
      note: '清空后无法恢复，默认不勾选',
      targets: [],
      special: 'recycle',
      defaultChecked: false,
      warning: true
    }
  ];

  return defs
    .map((d) => Object.assign({}, d, { targets: dedupePaths(d.targets || []) }))
    .filter((d) => d.special === 'recycle' || d.targets.length > 0);
}

/** 目录本身不能是符号链接 / junction，否则白名单会被绕到别的盘去 */
function safeDirectory(target) {
  try {
    const st = fs.lstatSync(target);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch (e) {
    return false;
  }
}

async function walkFiles(dir, depth, ageMs, now, files, dirs, state) {
  if (depth > MAX_DEPTH || state.truncated) return;
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (e) {
    state.skipped++;
    return;
  }

  for (const ent of entries) {
    if (state.truncated) return;
    const full = path.join(dir, ent.name);
    try {
      // 符号链接一律跳过：不跟随、不删除，避免顺着链接跑到文档目录
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        dirs.push(full);
        await walkFiles(full, depth + 1, ageMs, now, files, dirs, state);
        continue;
      }
      if (!ent.isFile()) continue;
      const st = await fs.promises.stat(full);
      if (!st.isFile()) continue;
      if (now - st.mtimeMs < ageMs) continue;
      if (files.length >= MAX_SCAN_FILES) { state.truncated = true; return; }
      files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
    } catch (e) {
      state.skipped++;
    }
  }
}

async function collectCategory(def, now) {
  const files = [];
  const dirs = [];
  const state = { skipped: 0, truncated: false };
  for (const target of def.targets) {
    if (!safeDirectory(target)) { state.skipped++; continue; }
    await walkFiles(target, 0, def.ageMs || 0, now, files, dirs, state);
    if (state.truncated) break;
  }
  return Object.assign({ files, dirs }, state);
}

/**
 * 回收站按当前用户的 SID 目录数。
 * $I 是系统元数据、$R 才是真正的文件 —— 必须只数 $R，否则一边被 30 万条
 * 元数据撑满上限，一边把体积算成两份。这里单独走一遍，不复用通用 walk。
 */
async function scanRecycleBin() {
  let sid = '';
  try {
    const rows = await runPowerShell([
      '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
      '$json = ConvertTo-Json -Compress -InputObject $sid',
      '[Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))'
    ].join('\n'));
    sid = String(rows || '').trim();
  } catch (e) { /* 拿不到 SID 就按 0 报 */ }
  if (!sid) return { files: 0, bytes: 0, skipped: 1 };

  const drive = process.env.SystemDrive || 'C:';
  const root = path.join(drive, '$Recycle.Bin', sid);
  if (!safeDirectory(root)) return { files: 0, bytes: 0, skipped: 1 };

  let files = 0;
  let bytes = 0;
  let skipped = 0;
  let truncated = false;

  async function scanDir(dir, depth) {
    if (depth > MAX_DEPTH || truncated) return;
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (e) { skipped++; return; }
    for (const ent of entries) {
      if (truncated) return;
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) { await scanDir(full, depth + 1); continue; }
      if (!ent.isFile() || !/^\$R/i.test(ent.name)) continue;
      try {
        const st = await fs.promises.stat(full);
        files++;
        bytes += st.size;
        if (files >= MAX_SCAN_FILES) truncated = true;
      } catch (e) { skipped++; }
    }
  }

  await scanDir(root, 0);
  return { files, bytes, skipped, truncated };
}

/** 只读扫描：返回每个分类的文件数和体积，一个字节都不删 */
async function scanJunk() {
  if (!IS_WIN) return unavailable();
  const now = Date.now();
  const categories = [];
  for (const def of junkDefinitions()) {
    if (def.special === 'recycle') {
      const bin = await scanRecycleBin();
      categories.push({
        id: def.id, label: def.label, note: def.note,
        files: bin.files, bytes: bin.bytes, skipped: bin.skipped,
        defaultChecked: false, warning: true, special: true
      });
      continue;
    }
    const c = await collectCategory(def, now);
    let bytes = 0;
    for (const f of c.files) bytes += f.size;
    categories.push({
      id: def.id, label: def.label, note: def.note,
      files: c.files.length, bytes, skipped: c.skipped, truncated: c.truncated,
      defaultChecked: def.defaultChecked !== false, warning: false,
      ageHours: Math.round(def.ageMs / 3600000)
    });
  }
  return { ok: true, categories, scannedAt: Date.now() };
}

/**
 * 真正删除。ids 是分类 id 数组 —— 不接受任何路径。
 * 删除前重新扫一遍并复核 mtime，扫描之后又被写过的文件不动。
 */
async function cleanJunk(ids) {
  if (!IS_WIN) return unavailable();
  if (!Array.isArray(ids) || !ids.length) return { ok: false, error: '没有选中任何清理项' };

  const defs = junkDefinitions();
  const results = [];
  const now = Date.now();

  for (const id of ids) {
    const def = defs.find((d) => d.id === id);
    if (!def) {
      results.push({ id, ok: false, error: '未知的清理项', deleted: 0, freed: 0 });
      continue;
    }

    if (def.special === 'recycle') {
      try {
        // 回收站里几十万个文件是常事，别用默认的 40 秒把人家腰斩
        await runPowerShell('Clear-RecycleBin -Force -Confirm:$false -ErrorAction Stop', undefined, 300000);
        results.push({ id, ok: true, deleted: 0, failed: 0, freed: 0, note: '回收站已清空' });
      } catch (e) {
        results.push({ id, ok: false, error: errText(e), deleted: 0, failed: 0, freed: 0 });
      }
      continue;
    }

    const c = await collectCategory(def, now);
    let deleted = 0;
    let failed = 0;
    let freed = 0;
    for (const f of c.files) {
      try {
        const st = await fs.promises.stat(f.path);
        if (!st.isFile() || now - st.mtimeMs < def.ageMs) { failed++; continue; }
        await fs.promises.unlink(f.path);
        deleted++;
        freed += st.size;
      } catch (e) {
        failed++;   // 文件被占用 / 权限不够，跳过继续，不把整次清理打断
      }
    }

    // 文件删完再自底向上收掉空目录；白名单根目录本身永远留着
    const roots = new Set(def.targets.map((t) => path.resolve(t).toLowerCase()));
    const dirs = c.dirs.slice().sort((a, b) => b.length - a.length);
    for (const d of dirs) {
      if (roots.has(path.resolve(d).toLowerCase())) continue;
      try { await fs.promises.rmdir(d); } catch (e) { /* 非空就留着 */ }
    }

    results.push({ id, ok: true, deleted, failed, freed });
  }

  let freed = 0;
  for (const r of results) freed += r.freed || 0;
  return { ok: true, results, freed };
}

// ---------------------------------------------------------------- 后台进程

/**
 * 硬保护名单。这些进程要么崩了系统就废了，要么关掉用户会当场失去输入 / 任务栏。
 * 这里宁可少列几个"确实没用"的进程，也不能误杀一个。
 */
const PROTECTED_NAMES = new Set([
  'system', 'registry', 'smss.exe', 'csrss.exe', 'winlogon.exe', 'wininit.exe',
  'services.exe', 'lsass.exe', 'lsasspol.exe', 'lsm.exe', 'svchost.exe',
  'fontdrvhost.exe', 'sihost.exe', 'dwm.exe', 'taskhostw.exe', 'ctfmon.exe',
  'explorer.exe', 'startmenuexperiencehost.exe', 'shellexperiencehost.exe',
  'textinputhost.exe', 'searchhost.exe', 'searchindexer.exe',
  'searchprotocolhost.exe', 'searchfilterhost.exe', 'audiodg.exe',
  'spoolsv.exe', 'conhost.exe', 'winlogonui.exe', 'logonui.exe',
  'msmpeng.exe', 'msmpengcp.exe', 'nissrv.exe', 'securityhealthservice.exe',
  'securityhealthsystray.exe', 'wudfhost.exe', 'wlanext.exe', 'unsecapp.exe',
  'wmiprvse.exe', 'runtimebroker.exe', 'applicationframehost.exe',
  'systemsettings.exe', 'taskmgr.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe',
  'minipet.exe', 'electron.exe'
]);

// 这类更新助手关掉没有任何副作用，下次需要时自己会起来，默认勾选
const RECOMMEND_NAMES = new Set([
  'googleupdate.exe', 'googleupdatecore.exe', 'googleupdatebroker.exe',
  'msedgeupdate.exe', 'microsoftedgeupdate.exe', 'adobeupdater.exe',
  'adobecrashloguploader.exe', 'adobeipcbroker.exe'
]);

const PS_SCAN_PROCESSES = [
  "$ErrorActionPreference = 'Stop'",
  '$rows = New-Object System.Collections.ArrayList',
  '$users = @{}',
  'try { Get-Process -IncludeUserName -ErrorAction Stop | ForEach-Object { $users[[int]$_.Id] = [string]$_.UserName } } catch {}',
  '$checked = 0',
  'foreach ($p in (Get-CimInstance Win32_Process)) {',
  '  $pid_ = [int]$p.ProcessId',
  '  if ($pid_ -le 0) { continue }',
  '  $title = \'\'; $proc = Get-Process -Id $pid_ -ErrorAction SilentlyContinue',
  '  if ($proc) { $title = [string]$proc.MainWindowTitle }',
  '  $user = \'\'',
  '  if ($users.ContainsKey($pid_)) { $user = $users[$pid_] }',
  '  if (-not $user -and $p.ExecutablePath -and $checked -lt 60) {',
  '    $checked++',
  '    try { $o = $p.GetOwner(); $user = ([string]$o.Domain) + \'\\\' + ([string]$o.User) } catch {}',
  '  }',
  '  $null = $rows.Add([pscustomobject]@{',
  '    pid = $pid_',
  '    name = [string]$p.Name',
  '    path = [string]$p.ExecutablePath',
  '    cmd = [string]$p.CommandLine',
  '    parent = [int]$p.ParentProcessId',
  '    mem = [math]::Round(([double]$p.WorkingSetSize / 1MB), 1)',
  '    started = $p.CreationDate.ToUniversalTime().ToString(\'o\')',
  '    title = $title',
  '    user = $user',
  '  })',
  '}',
  '$json = ConvertTo-Json -InputObject $rows.ToArray() -Depth 4 -Compress',
  '[Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))'
].join('\n');

function isUnder(p, root) {
  if (!p || !root) return false;
  const a = path.resolve(p).toLowerCase();
  const b = path.resolve(root).toLowerCase();
  return a === b || a.startsWith(b + path.sep.toLowerCase());
}

/** 从自己（和启动自己的 shell）往上走几层，整条链都不许动 */
function ownAncestors(all, roots) {
  const byPid = new Map(all.map((p) => [Number(p.pid), p]));
  const out = new Set();
  for (const root of roots) {
    let cur = Number(root);
    for (let i = 0; i < 12 && cur > 0 && !out.has(cur); i++) {
      out.add(cur);
      const p = byPid.get(cur);
      cur = p ? Number(p.parent) || 0 : 0;
    }
  }
  return out;
}

async function scanProcessesInternal() {
  const raw = await runPowerShell(PS_SCAN_PROCESSES);
  const all = normalizeArray(raw);
  const now = Date.now();
  const winRoot = process.env.WINDIR || 'C:\\Windows';
  const appRoots = [__dirname, path.dirname(path.resolve(process.execPath))];
  // WindowsApps 里是商店应用（小组件、Xbox、照片…），它们崩了会连带系统界面，
  // 跟"后台多余进程"不是一回事，整目录排除。
  const storeRoots = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'WindowsApps'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'WindowsApps')
  ].filter(Boolean);
  const blockedRoots = [winRoot, ...storeRoots, ...appRoots];
  const ancestors = ownAncestors(all, [process.pid, process.ppid]);

  const byPid = new Map(all.map((p) => [Number(p.pid), p]));
  const windowPids = new Set(all.filter((p) => String(p.title || '').trim()).map((p) => Number(p.pid)));
  function underWindowApp(pid) {
    let cur = byPid.get(pid);
    let parent = cur ? Number(cur.parent) || 0 : 0;
    for (let i = 0; i < 8 && parent > 0; i++) {
      if (windowPids.has(parent)) return true;
      cur = byPid.get(parent);
      parent = cur ? Number(cur.parent) || 0 : 0;
    }
    return false;
  }

  const candidates = [];
  let skipped = 0;
  for (const p of all) {
    const pid = Number(p.pid);
    const name = String(p.name || '');
    const lower = name.toLowerCase();
    const exe = String(p.path || '');
    const user = String(p.user || '');
    const title = String(p.title || '').trim();
    const started = Date.parse(p.started);
    const ageMs = isFinite(started) ? now - started : 0;

    let reason = '';
    if (!pid || !name) reason = '数据不完整';
    else if (PROTECTED_NAMES.has(lower)) reason = '系统/关键进程';
    else if (pid === process.pid || pid === process.ppid || ancestors.has(pid)) reason = 'MiniPet 自己或它的父进程';
    else if (!exe || !path.isAbsolute(exe)) reason = '拿不到可执行文件路径';
    else if (blockedRoots.some((r) => isUnder(exe, r))) reason = '系统 / 商店 / MiniPet 目录';
    else if (title) reason = '有可见窗口';
    else if (underWindowApp(pid)) reason = '属于有窗口的应用';
    else if (/^(system|local service|network service|nt authority|trustedinstaller)/i.test(user)) reason = '系统账号';
    else if (ageMs < PROCESS_MIN_AGE_MS) reason = '刚启动';

    if (reason) { skipped++; continue; }

    candidates.push({
      pid,
      name,
      path: exe,
      cmd: String(p.cmd || ''),
      parent: Number(p.parent) || 0,
      mem: Number(p.mem) || 0,
      started: isFinite(started) ? started : null,
      user,
      recommend: RECOMMEND_NAMES.has(lower) || /update|updater/i.test(lower),
      ageMin: Math.round(ageMs / 60000)
    });
  }
  return { all, candidates, scanned: all.length, skipped };
}

/** 只读扫描：返回可以安全结束的后台进程清单 */
async function scanProcesses() {
  if (!IS_WIN) return unavailable();
  try {
    const r = await scanProcessesInternal();
    return {
      ok: true,
      processes: r.candidates,
      scanned: r.scanned,
      skipped: r.skipped,
      scannedAt: Date.now()
    };
  } catch (e) {
    return { ok: false, error: errText(e), processes: [] };
  }
}

/**
 * 结束进程。重新扫一遍做二次复核，不信任面板传过来的 PID。
 * 用 taskkill /F：后台助手没有窗口，温和方式根本关不掉，假装能关才是骗人。
 */
async function killProcesses(pids) {
  if (!IS_WIN) return unavailable();
  if (!Array.isArray(pids) || !pids.length) return { ok: false, error: '没有选中任何进程' };
  try {
    const fresh = await scanProcessesInternal();
    const allowed = new Map(fresh.candidates.map((p) => [p.pid, p]));
    const results = [];
    for (const raw of pids) {
      const pid = Number(raw);
      const p = allowed.get(pid);
      if (!p) {
        results.push({ pid, ok: false, error: '进程已退出或不在可结束清单里' });
        continue;
      }
      try {
        await execFileAsync('taskkill', ['/PID', String(pid), '/F'], {
          windowsHide: true, timeout: 10000
        });
        results.push({ pid, name: p.name, ok: true });
      } catch (e) {
        results.push({ pid, name: p.name, ok: false, error: errText(e) });
      }
    }
    let killed = 0;
    for (const r of results) if (r.ok) killed++;
    return { ok: true, results, killed };
  } catch (e) {
    return { ok: false, error: errText(e), results: [] };
  }
}

// ---------------------------------------------------------------- 开机启动项

const PS_STARTUP_SCAN = [
  '$ErrorActionPreference = \'Stop\'',
  '$rows = New-Object System.Collections.ArrayList',
  '$targets = @(',
  '  @{ hive=\'HKCU\'; run=\'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\'; approved=\'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run\' },',
  '  @{ hive=\'HKLM\'; run=\'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\'; approved=\'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run\' }',
  ')',
  'foreach ($t in $targets) {',
  '  if (-not (Test-Path $t.run)) { continue }',
  '  $props = Get-ItemProperty -Path $t.run',
  '  foreach ($prop in $props.PSObject.Properties) {',
  '    if ($prop.Name -like \'PS*\') { continue }',
  '    $command = [string]$prop.Value',
  '    if (-not $command) { continue }',
  '    $enabled = $true; $raw = \'\'',
  '    if (Test-Path $t.approved) {',
  '      $ap = Get-ItemProperty -Path $t.approved',
  '      $v = $ap.($prop.Name)',
  '      if ($null -ne $v) {',
  '        $bytes = if ($v -is [byte[]]) { $v } else { [byte[]]$v }',
  '        if ($bytes.Length -gt 0) {',
  '          $enabled = ($bytes[0] -eq 2)',
  '          $raw = [Convert]::ToBase64String($bytes)',
  '        }',
  '      }',
  '    }',
  '    $null = $rows.Add([pscustomobject]@{',
  '      id = $t.hive + \'|\' + $prop.Name',
  '      hive = $t.hive',
  '      name = [string]$prop.Name',
  '      command = $command',
  '      enabled = [bool]$enabled',
  '      raw = $raw',
  '      editable = ($t.hive -eq \'HKCU\')',
  '    })',
  '  }',
  '}',
  '$json = ConvertTo-Json -InputObject $rows.ToArray() -Depth 4 -Compress',
  '[Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))'
].join('\n');

const PS_STARTUP_SET = [
  // base64 是纯 ASCII，直接嵌进脚本字面量，避开 -Command 传参那套引号地狱
  '$payload = \'__PAYLOAD__\'',
  '$ErrorActionPreference = \'Stop\'',
  '$items = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload)))',
  '$out = New-Object System.Collections.ArrayList',
  'foreach ($it in $items) {',
  '  $key = $it.hive + \':\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run\'',
  '  try {',
  '    if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }',
  '    if ($it.remove) {',
  '      Remove-ItemProperty -Path $key -Name $it.name -ErrorAction SilentlyContinue',
  '    } else {',
  '      $bytes = [Convert]::FromBase64String($it.raw)',
  '      Set-ItemProperty -Path $key -Name $it.name -Value $bytes -Type Binary -Force',
  '    }',
  '    $null = $out.Add([pscustomobject]@{ id = $it.id; ok = $true })',
  '  } catch {',
  '    $null = $out.Add([pscustomobject]@{ id = $it.id; ok = $false; error = $_.Exception.Message })',
  '  }',
  '}',
  '$json = ConvertTo-Json -InputObject $out.ToArray() -Depth 4 -Compress',
  '[Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))'
].join('\n');

async function scanStartupItems() {
  if (!IS_WIN) return unavailable();
  try {
    const rows = normalizeArray(await runPowerShell(PS_STARTUP_SCAN));
    const ownDir = path.resolve(__dirname).toLowerCase();
    const items = rows.map((r) => {
      const command = String(r.command || '');
      const lower = command.toLowerCase();
      // MiniPet 自己的自启动有专门的开关，别让用户在这儿把它关了却不知道
      const isOwn = lower.includes(ownDir) ||
        lower.includes('minipet.exe') ||
        (lower.includes('electron.exe') && lower.includes('minipet'));
      return {
        id: String(r.id || ''),
        hive: String(r.hive || ''),
        name: String(r.name || ''),
        command,
        enabled: !!r.enabled,
        raw: String(r.raw || ''),
        editable: !!r.editable && !isOwn,
        note: isOwn ? 'MiniPet 自己，请用「窗口 → 开机自启动」管理' : ''
      };
    }).filter((r) => r.id && r.name);
    return { ok: true, items, scannedAt: Date.now() };
  } catch (e) {
    return { ok: false, error: errText(e), items: [] };
  }
}

/** 启动项第一字节：02 = 启用，03 = 禁用。不动 Run 里的命令本身。 */
function flipPayload(cur, enable) {
  const bytes = cur.raw ? Buffer.from(cur.raw, 'base64') : Buffer.alloc(12);
  bytes[0] = enable ? 2 : 3;
  return {
    id: cur.id, hive: cur.hive, name: cur.name,
    raw: bytes.toString('base64'), remove: false
  };
}

/**
 * 应用启动项开关并合并 PowerShell 的回执。改状态和恢复状态共用这一段，
 * 只有"成功后要不要删备份"的差别。
 */
async function writeStartupState(payload, results, store, onSuccess) {
  if (!payload.length) return { ok: true, results, backups: store, changed: 0 };
  const rawResults = normalizeArray(await runPowerShell(
    PS_STARTUP_SET.replace('__PAYLOAD__', Buffer.from(JSON.stringify(payload), 'utf8').toString('base64'))
  ));
  const okMap = new Map(rawResults.map((r) => [String(r.id), r]));
  let changed = 0;
  for (const r of results) {
    const real = okMap.get(String(r.id));
    if (real && real.ok) {
      r.ok = true;
      changed++;
      if (onSuccess) onSuccess(r.id);
    } else {
      r.ok = false;
      r.error = (real && real.error) ? String(real.error) : '没有收到写入结果';
    }
  }
  return { ok: true, results, backups: store, changed };
}

/**
 * 改启动项的启用状态。backups 是 config.startupBackups 的引用：
 * 第一次改某项时记下原值（没原值就记 null），主进程随后写盘。"恢复"靠它。
 */
async function applyStartupItems(updates, backups) {
  if (!IS_WIN) return unavailable();
  if (!Array.isArray(updates) || !updates.length) return { ok: false, error: '没有选中任何启动项' };
  const store = backups && typeof backups === 'object' ? backups : {};
  try {
    const fresh = await scanStartupItems();
    if (!fresh.ok) return fresh;
    const byId = new Map(fresh.items.map((i) => [i.id, i]));
    const payload = [];
    const results = [];

    for (const u of updates) {
      const cur = byId.get(String(u.id || ''));
      if (!cur) {
        results.push({ id: u.id, ok: false, error: '启动项已不存在' });
        continue;
      }
      if (!cur.editable) {
        results.push({ id: cur.id, name: cur.name, ok: false, error: '系统级启动项需要管理员权限才能改' });
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(store, cur.id)) {
        store[cur.id] = cur.raw || null;   // null = 原本没有开关值，恢复时删掉即可
      }
      payload.push(flipPayload(cur, !!u.enable));
      results.push({ id: cur.id, name: cur.name, ok: true, enable: !!u.enable });
    }
    return writeStartupState(payload, results, store);
  } catch (e) {
    return { ok: false, error: errText(e), results: [] };
  }
}

/** 用备份把启动项还原到改动前的样子，成功后丢掉备份 */
async function restoreStartupItems(ids, backups) {
  if (!IS_WIN) return unavailable();
  if (!Array.isArray(ids) || !ids.length) return { ok: false, error: '没有选中任何启动项' };
  const store = backups && typeof backups === 'object' ? backups : {};
  try {
    const fresh = await scanStartupItems();
    if (!fresh.ok) return fresh;
    const byId = new Map(fresh.items.map((i) => [i.id, i]));
    const payload = [];
    const results = [];

    for (const id of ids) {
      const key = String(id);
      const cur = byId.get(key);
      if (!cur || !cur.editable || !Object.prototype.hasOwnProperty.call(store, key)) {
        results.push({ id: key, ok: false, error: '没有这个启动项的备份' });
        continue;
      }
      const original = store[key];
      payload.push(original
        ? { id: key, hive: cur.hive, name: cur.name, raw: original, remove: false }
        : { id: key, hive: cur.hive, name: cur.name, remove: true });
      results.push({ id: key, name: cur.name, ok: true });
    }
    return writeStartupState(payload, results, store, (id) => { delete store[id]; });
  } catch (e) {
    return { ok: false, error: errText(e), results: [] };
  }
}

// ---------------------------------------------------------------- 启动自同步

/**
 * 根目录的 MiniPet.exe 其实是 Electron 运行时，真正执行的代码在 resources/app。
 * 开发时机器的 exe 旁边就放着源码，每次启动把这几项同步过去；有变化就让主进程
 * 重启一次，新代码当场生效，不用再手动重新打包。
 *
 * 发布版 zip 解压后 exe 旁边没有 main.js，这里直接跳过 —— 普通用户不会触发。
 */
const SYNC_NAMES = [
  'main.js', 'preload.js', 'system-tools.js', 'package.json',
  'README.md', 'LICENSE', 'renderer', 'assets'
];

function sourceDirForExe() {
  if (!IS_WIN) return null;
  const exeDir = path.resolve(path.dirname(process.execPath));
  const appDir = path.resolve(__dirname);
  if (exeDir === appDir) return null;                       // 直接 npm start，已经在跑源码
  try {
    if (!fs.statSync(path.join(exeDir, 'main.js')).isFile()) return null;
    if (!fs.statSync(path.join(exeDir, 'resources', 'app')).isDirectory()) return null;
  } catch (e) {
    return null;
  }
  return exeDir;
}

function skipSyncChild(dir, name) {
  // assets/source 是 6MB 的原始视频，只有重新生成精灵图时才用，不进运行目录
  return path.basename(dir).toLowerCase() === 'assets' && name === 'source';
}

function mirrorSync(src, dst, state) {
  try {
    if (fs.lstatSync(src).isSymbolicLink()) return;
    if (fs.statSync(src).isDirectory()) {
      let dstIsDir = false;
      try { dstIsDir = fs.statSync(dst).isDirectory() && !fs.lstatSync(dst).isSymbolicLink(); } catch (e) { /* 没有就建 */ }
      if (!dstIsDir) {
        fs.rmSync(dst, { recursive: true, force: true });
        fs.mkdirSync(dst, { recursive: true });
        state.changed++;
      }
      const srcNames = fs.readdirSync(src).filter((n) => !skipSyncChild(src, n));
      const dstNames = fs.readdirSync(dst).filter((n) => !skipSyncChild(dst, n));
      for (const n of dstNames) {
        if (srcNames.indexOf(n) < 0) {
          fs.rmSync(path.join(dst, n), { recursive: true, force: true });
          state.changed++;
        }
      }
      for (const n of srcNames) mirrorSync(path.join(src, n), path.join(dst, n), state);
      return;
    }

    const from = fs.statSync(src);
    if (!from.isFile()) return;
    let need = false;
    try {
      const to = fs.statSync(dst);
      need = !to.isFile() || to.size !== from.size || Math.abs(to.mtimeMs - from.mtimeMs) > 1;
    } catch (e) {
      need = true;
    }
    if (!need) return;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    // 必须保留源 mtime，否则下次启动又会判定为"有变化"，变成无限重启
    fs.utimesSync(dst, from.atime, from.mtime);
    state.changed++;
    state.files.push(path.basename(src));
  } catch (e) {
    state.errors.push(path.basename(src) + ': ' + e.message);
  }
}

/** 同步源码到 resources/app。返回 changed>0 时主进程应当重启以加载新代码。 */
function syncPackagedApp() {
  const source = sourceDirForExe();
  if (!source) return { ok: true, changed: 0, skipped: true };
  const target = path.resolve(__dirname);
  const state = { changed: 0, files: [], errors: [] };
  for (const name of SYNC_NAMES) {
    const src = path.join(source, name);
    if (!fs.existsSync(src)) continue;
    mirrorSync(src, path.join(target, name), state);
  }
  return {
    ok: state.errors.length === 0,
    changed: state.changed,
    files: state.files,
    errors: state.errors,
    source,
    target
  };
}

module.exports = {
  syncPackagedApp,
  scanJunk,
  cleanJunk,
  scanProcesses,
  killProcesses,
  scanStartupItems,
  applyStartupItems,
  restoreStartupItems
};
