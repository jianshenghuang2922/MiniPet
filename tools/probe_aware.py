"""
互动行为验证 —— 用真实（注入的）鼠标输入驱动, 以渲染进程的调试日志为准。

为什么不能只看截图: 虫子在整屏乱爬, 靠像素找它既慢又容易被面板上的文字变化骗到;
而"注视 / 怕痒 / 被戳烦了"这三件事本来就有明确的状态机, 直接读它的内部状态
(near / spd / mode / annoyed) 才是可信的证据。

前提: 应用要用 MINIPET_DEBUG=1 启动, 并且 stdout 重定向到 .tmp_probe\\run.log:

    MINIPET_DEBUG=1 electron . > .tmp_probe/run.log 2>&1

用法:

    python tools\\probe_aware.py geom      # 检查几何换算: 光标能不能精确落到虫子身上
    python tools\\probe_aware.py gaze      # 注视: 光标靠近后停下漫步、转向光标
    python tools\\probe_aware.py flinch    # 怕痒: 快速逼近时窜开
    python tools\\probe_aware.py annoy     # 被戳烦了: 连点 3 下跑到竖边
    python tools\\probe_aware.py sit --wait 14   # 久坐提醒: 不动鼠标, 等它冒泡

踩过的坑: 光调 SetCursorPos 是不够的。桌宠窗口鼠标穿透, Electron 靠低级鼠标钩子把
move 转发给渲染进程, 而低级钩子只在系统处理**输入事件**时才被调用 —— SetCursorPos
只挪光标不产生输入事件。所以每次定位之后都要再注入一个 1px 的相对移动把钩子叫醒。
"""

import argparse
import ctypes
import os
import re
import sys
import time

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass

import cv2                                              # noqa: E402
import numpy as np                                      # noqa: E402
from PIL import ImageGrab                               # noqa: E402

user32 = ctypes.windll.user32
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, ".tmp_probe")
LOG = os.path.join(OUT_DIR, "run.log")

MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004


def keep_awake():
    ES_CONTINUOUS, ES_SYSTEM_REQUIRED, ES_DISPLAY_REQUIRED = 0x80000000, 0x1, 0x2
    ctypes.windll.kernel32.SetThreadExecutionState(
        ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED
    )


# ------------------------------------------------------------------ 日志解析

def log_text():
    try:
        with open(LOG, "r", encoding="utf-8", errors="ignore") as f:
            return f.read()
    except OSError:
        return ""


GEOM_RE = re.compile(
    r"geom dpr=([\d.]+) origin=(-?\d+),(-?\d+) inner=(\d+)x(\d+) box=(\d+)x(\d+)")
STATE_RE = re.compile(
    r"t=(\d+) aware near=(\d+) dist=(-?\d+) spd=(-?\d+) mode=(\w+) x=(-?\d+) y=(-?\d+) flip=(\d)")


class Geom:
    def __init__(self):
        m = GEOM_RE.search(log_text())
        if not m:
            raise SystemExit("日志里没有 geom 行 —— 应用是不是没带 MINIPET_DEBUG=1 启动?")
        self.dpr = float(m.group(1))
        self.ox, self.oy = int(m.group(2)), int(m.group(3))
        self.inner_w, self.inner_h = int(m.group(4)), int(m.group(5))
        self.box_w, self.box_h = int(m.group(6)), int(m.group(7))

    def to_phys(self, css_x, css_y):
        """窗口客户区 CSS 坐标 -> 屏幕物理像素。"""
        return (self.ox + css_x) * self.dpr, (self.oy + css_y) * self.dpr

    def __str__(self):
        return (f"dpr={self.dpr} origin=({self.ox},{self.oy}) inner={self.inner_w}x{self.inner_h} "
                f"box={self.box_w}x{self.box_h}")


def last_state():
    """最近一条 aware 状态。返回 dict, 没有就 None。"""
    hits = STATE_RE.findall(log_text())
    if not hits:
        return None
    t, near, dist, spd, mode, x, y, flip = hits[-1]
    return dict(t=int(t), near=int(near), dist=int(dist), spd=int(spd),
                mode=mode, x=int(x), y=int(y), flip=int(flip))


def wait_state(timeout=3.0):
    """等日志里出现一条新的状态 (避免读到旧行)。"""
    t0 = time.time()
    base = last_state()
    while time.time() - t0 < timeout:
        s = last_state()
        if s and (base is None or s["t"] != base["t"]):
            return s
        time.sleep(0.05)
    return last_state()


def events_since(mark, kind):
    """取 mark 之后包含 kind 的事件行。"""
    return [ln for ln in log_text().splitlines() if kind in ln and ln.startswith("[render]")
            and int(re.search(r"t=(\d+)", ln).group(1)) >= mark]


def now_ms():
    return int(time.time() * 1000)


# ------------------------------------------------------------------ 鼠标注入

def wake(x, y):
    user32.SetCursorPos(int(x), int(y))
    user32.mouse_event(MOUSEEVENTF_MOVE, 1, 0, 0, 0)
    user32.mouse_event(MOUSEEVENTF_MOVE, -1, 0, 0, 0)


def move_slow(x0, y0, x1, y1, px_per_step=9, step_ms=24):
    """约 375 px/s —— 低于"怕痒"的 900 px/s 阈值。"""
    n = max(1, int(round(max(abs(x1 - x0), abs(y1 - y0)) / px_per_step)))
    for k in range(1, n + 1):
        t = k / n
        wake(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t)
        time.sleep(step_ms / 1000.0)


def click(x, y):
    wake(x, y)
    time.sleep(0.04)
    user32.mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
    time.sleep(0.05)
    user32.mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)


def pet_center_phys(g, s=None):
    s = s or last_state()
    if not s:
        raise SystemExit("日志里没有 aware 状态 —— 虫子可能还没跑起来")
    return g.to_phys(s["x"] + g.box_w / 2, s["y"] + g.box_h / 2)


def shot(name):
    os.makedirs(OUT_DIR, exist_ok=True)
    img = np.asarray(ImageGrab.grab(all_screens=False))[:, :, ::-1].copy()   # RGB -> BGR
    p = os.path.join(OUT_DIR, name)
    cv2.imwrite(p, img)
    return p


# ------------------------------------------------------------------ 子命令

def cmd_geom(g, args):
    """把光标精确放到虫子中心, 日志里的 dist 应该接近 0。"""
    cx, cy = pet_center_phys(g)
    print(f"虫子中心 (CSS) -> 物理 ({cx:.0f},{cy:.0f})")
    wake(cx, cy)
    s = wait_state()
    print(f"日志: dist={s['dist']} mode={s['mode']}")
    ok = s["dist"] < 25
    print("结论:", "坐标换算正确" if ok else "换算有偏差, 后面的测试都不可信")
    return 0 if ok else 1


def cmd_gaze(g, args):
    """光标慢慢靠到 ~100px 外: 应该停住漫步并转向光标。"""
    sw, sh = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)
    s = last_state()
    cx, cy = pet_center_phys(g, s)

    # 光标扔到离它最远的角, 让它自由漫步
    wake(20 if cx > sw / 2 else sw - 20, 20 if cy > sh / 2 else sh - 140)
    time.sleep(2.0)
    free = []
    for _ in range(7):
        st = wait_state()
        if st:
            free.append((st["x"], st["y"]))
        time.sleep(0.45)
    free_span = max(abs(a[0] - b[0]) + abs(a[1] - b[1]) for a in free for b in free)
    print(f"光标在角落时: {free}  位移范围 {free_span} px")

    # 慢慢凑到它左边 100px (CSS)
    cx, cy = pet_center_phys(g)
    move_slow(cx - 380, cy, cx - 100 * g.dpr, cy)
    time.sleep(1.4)

    near, flags = [], []
    for _ in range(7):
        st = wait_state()
        if st:
            near.append((st["x"], st["y"]))
            flags.append(st["near"])
        time.sleep(0.45)
    near_span = max(abs(a[0] - b[0]) + abs(a[1] - b[1]) for a in near for b in near)
    print(f"光标在旁边时: {near}  位移范围 {near_span} px  near={flags}")
    st = last_state()
    print(f"最终状态: mode={st['mode']} near={st['near']} dist={st['dist']} flip={st['flip']}")
    print("(光标在它左侧 -> flip 应为 0, 即保持原始朝向)")

    ok = near_span <= 8 and all(flags) and st["mode"] == "idle"
    print("\n结论:", "注视生效 —— 靠近后停下并待着" if ok else "不合格")
    return 0 if ok else 1


def cmd_flinch(g, args):
    """快速逼近: 单帧位移要够大 -> 应该窜开。"""
    s = last_state()
    if s and s.get("near") == 0:
        cx, cy = pet_center_phys(g, s)
        move_slow(cx - 380, cy, cx - 100 * g.dpr, cy)
        time.sleep(1.2)
    s0 = wait_state()
    x0, y0 = s0["x"], s0["y"]
    mark = now_ms()
    print(f"逼近前 x={x0} y={y0} near={s0['near']}")

    cx, cy = pet_center_phys(g)
    wake(cx - 30 * g.dpr, cy)          # 先贴到左侧
    time.sleep(0.12)
    user32.mouse_event(MOUSEEVENTF_MOVE, 40, 0, 0, 0)   # 再注入一次大位移, 制造高速
    time.sleep(1.2)

    flinched = events_since(mark, "FLINCH")
    s1 = wait_state()
    d = ((s1["x"] - x0) ** 2 + (s1["y"] - y0) ** 2) ** 0.5
    print(f"逼近后 x={s1['x']} y={s1['y']}  位移 {d:.0f} px")
    print("FLINCH 事件:", flinched or "无")
    ok = bool(flinched) and s1["x"] > x0 + 25
    print("\n结论:", "怕痒生效 —— 被快速逼近时往右窜开了" if ok else "不合格")
    return 0 if ok else 1


def cmd_annoy(g, args):
    """慢速凑近连点 3 下: 翻脸, 跑到最近的竖边。"""
    s = wait_state()
    cx, cy = pet_center_phys(g, s)
    move_slow(cx - 300, cy, cx - 95 * g.dpr, cy)
    time.sleep(1.2)

    mark = now_ms()
    for i in range(3):
        s = wait_state()
        cx, cy = pet_center_phys(g, s)
        click(cx, cy)
        print(f"  戳第 {i + 1} 下 @ 物理({cx:.0f},{cy:.0f})  虫子 x={s['x']}")
        time.sleep(0.14)

    p = shot("annoy_bubble.png")
    # 它要跑到边上才停, 等它落位 (最多 10 秒)
    for _ in range(40):
        s2 = wait_state()
        if s2["mode"] == "idle":
            break
        time.sleep(0.25)
    s2 = wait_state()
    events = events_since(mark, "ANNOYED")
    print(f"翻脸后 x={s2['x']} y={s2['y']} mode={s2['mode']}")
    print("ANNOYED 事件:", (events[0] if events else "无"))
    left_gap = s2["x"]
    right_gap = g.inner_w - (s2["x"] + g.box_w)
    print(f"离左右边 {left_gap} / {right_gap} px  (窗口宽 {g.inner_w})")
    print("截图:", p)
    ok = bool(events) and min(left_gap, right_gap) < 120
    print("\n结论:", "翻脸生效 —— 跑到竖边并保持生气" if ok else "不合格")
    return 0 if ok else 1


def cmd_sit(g, args):
    """久坐提醒: 全程不碰鼠标, 等它自己冒气泡。"""
    # 先注入一次移动把系统空闲计时清零, 否则机器本来就闲着的话它一启动就提醒,
    # 分不清是"真触发了"还是"开机就撞上了"
    user32.mouse_event(MOUSEEVENTF_MOVE, 3, 0, 0, 0)
    time.sleep(0.2)
    mark = now_ms()
    print(f"已重置空闲计时, 接下来 {args.wait} 秒不碰鼠标…")

    t0 = time.time()
    fired = None
    p = None
    while time.time() - t0 < args.wait:
        time.sleep(0.5)
        hits = [ln for ln in log_text().splitlines()
                if "sit fire" in ln and int(re.search(r"t=(\d+)", ln).group(1)) >= mark]
        if hits:
            fired = hits[0]
            p = shot("sit_bubble.png")     # 气泡停 9 秒, 这时候拍正好
            break
    if p is None:
        p = shot("sit_bubble.png")
    print("sit fire 事件:", fired or "无")
    print("截图:", p)
    if fired:
        print("\n结论: 久坐提醒生效")
        return 0
    print("\n结论: 没触发 (检查 sitWarn 开关和 sitWarnMin 阈值)")
    return 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["geom", "gaze", "flinch", "annoy", "sit"])
    ap.add_argument("--wait", type=int, default=20, help="sit: 等待秒数")
    args = ap.parse_args()

    keep_awake()
    g = Geom()
    print("几何:", g)
    return {"geom": cmd_geom, "gaze": cmd_gaze, "flinch": cmd_flinch,
            "annoy": cmd_annoy, "sit": cmd_sit}[args.cmd](g, args)


if __name__ == "__main__":
    sys.exit(main())
