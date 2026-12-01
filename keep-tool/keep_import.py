# -*- coding: utf-8 -*-
"""手机端「运动数据文件导入」自动化：用 adb 驱动 Keep App 走官方导入通道。

为什么不在 PC 直接调接口：`/personal-data-live-webapp/upload/v1/traininglog` 需要 App 侧
签名（裸 POST 一律 100059 非法的请求），只有 App 自己的 WebView 能过。所以这里改成
「把文件推进模拟器 → 用 adb 点 UI → 让 App 自己上传」，Keep 服务端就会算出轨迹（有地图）。
"""
import os
import re
import json
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.request
import xml.etree.ElementTree as ET

KEEP_API = "https://api.gotokeep.com"

def _adb_candidates():
    """自动找 adb：环境变量 > 常见模拟器安装位置 > PATH。"""
    cands = []
    envp = (os.environ.get("KEEP_ADB") or "").strip()
    if envp:
        cands.append(envp)
    bases = [
        os.environ.get("ProgramFiles") or r"C:\Program Files",
        os.environ.get("ProgramFiles(x86)") or r"C:\Program Files (x86)",
        os.environ.get("LOCALAPPDATA") or "",
        r"D:\Program Files",
        r"D:\模拟器",
        r"C:\模拟器",
    ]
    rels = [
        r"Netease\MuMuPlayer-12.0\shell\adb.exe",
        r"Netease\MuMuPlayer-12.0\emulator\shell\adb.exe",
        r"MuMuPlayer-12.0\shell\adb.exe",
        r"MuMu12\shell\adb.exe",
        r"LDPlayer\LDPlayer9\adb.exe",
        r"leidian\LDPlayer9\adb.exe",
        r"Nox\bin\adb.exe",
    ]
    for base in bases:
        if not base:
            continue
        for rel in rels:
            cands.append(os.path.join(base, rel))
    found = shutil.which("adb")
    if found:
        cands.append(found)
    cands.append("adb")
    return cands


ADB_EXE_CANDIDATES = _adb_candidates()
ADB_DEVICE_CANDIDATES = ["127.0.0.1:7555", "127.0.0.1:16384", "emulator-5554", "emulator-5556"]
PKG_ACT = "com.gotokeep.keep/.splash.SplashActivity"
SYNC_ACT = "com.gotokeep.keep/.dc.business.logsync.activity.LogSyncActivity"


class ImportError_(Exception):
    pass


def _adb_exe():
    for p in ADB_EXE_CANDIDATES:
        if os.path.exists(p):
            return p
    for name in ("adb", "adb.exe"):
        hit = shutil.which(name)
        if hit:
            return hit
    return "adb"


# Windows 下 adb.exe 是控制台程序：不指定这两个标志时，每调一次就闪一个黑框。
_NO_WINDOW = 0x08000000 if os.name == "nt" else 0
_STARTUPINFO = None
if os.name == "nt":
    _STARTUPINFO = subprocess.STARTUPINFO()
    _STARTUPINFO.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    _STARTUPINFO.wShowWindow = 0  # SW_HIDE


def _port_open(host, port, timeout=0.4):
    try:
        s = socket.create_connection((host, port), timeout)
        s.close()
        return True
    except Exception:
        return False


def _run(args, timeout=40):
    try:
        p = subprocess.run([_adb_exe()] + args,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           stdin=subprocess.DEVNULL,
                           creationflags=_NO_WINDOW,
                           startupinfo=_STARTUPINFO,
                           timeout=timeout)
        return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")
    except Exception as e:
        return -1, "", str(e)


_dev_cache = {"dev": None, "okAt": 0.0, "failAt": 0.0, "failMsg": ""}
_DEV_TTL = 30.0      # 命中后 30s 内不再验证
_FAIL_COOLDOWN = 10.0  # 失败后 10s 内不再重试，避免刷一堆 adb 子进程


def device():
    """返回一个可用的 adb 设备号（会自动 connect，带缓存与失败冷却）。"""
    now = time.time()
    d = _dev_cache.get("dev")
    if d and now - _dev_cache.get("okAt", 0) < _DEV_TTL:
        return d
    if _dev_cache.get("failAt") and now - _dev_cache["failAt"] < _FAIL_COOLDOWN:
        raise ImportError_(_dev_cache.get("failMsg") or "没连上模拟器")

    def _probe():
        rc, out, _ = _run(["devices"], timeout=10)
        for line in (out or "").splitlines():
            if "\tdevice" in line:
                return line.split("\t")[0].strip()
        return None

    dev = _probe()
    if not dev:
        for cand in ADB_DEVICE_CANDIDATES:
            if ":" not in cand:
                continue  # 形如 emulator-5554 的串如果没在 devices 里，connect 会卡在 DNS，跳过
            host, _, port = cand.partition(":")
            if not _port_open(host, int(port)):
                continue  # 端口没开就别浪费 2 秒等 adb connect 超时
            rc, out, _ = _run(["connect", cand], timeout=6)
            if "connected to" in (out or "") or "already connected" in (out or ""):
                dev = cand
                break
    if dev:
        _dev_cache.update({"dev": dev, "okAt": time.time(), "failAt": 0.0})
        return dev
    _dev_cache.update({"dev": None, "failAt": time.time(),
                       "failMsg": "没连上模拟器：先把 MuMu 开起来（等它进桌面），并在 Keep 里登录"})
    raise ImportError_(_dev_cache["failMsg"])


def sh(*args, timeout=40):
    dev = device()
    return _run(["-s", dev] + list(args), timeout=timeout)


def size():
    rc, out, _ = sh("shell", "wm", "size")
    m = re.search(r"(\d+)x(\d+)", out)
    if not m:
        return 1080, 1920
    return int(m.group(1)), int(m.group(2))


def tap(x, y):
    sh("shell", "input", "tap", str(int(x)), str(int(y)))


def tap_rel(rx, ry):
    w, h = size()
    tap(w * rx, h * ry)


def ui_xml(retries=3):
    """dump 当前界面并解析。dump 偶尔报 could not get idle state，会重试；
    每次都先删远端文件，避免拿到上一次的旧内容。"""
    dev = device()
    local = os.path.join(tempfile.gettempdir(), "_keep_ui_%d.xml" % os.getpid())
    for i in range(retries):
        sh("shell", "rm", "-f", "/sdcard/_keep_ui.xml")
        rc, out, err = sh("shell", "uiautomator", "dump", "/sdcard/_keep_ui.xml", timeout=60)
        txt = (out or "") + (err or "")
        if "dumped to" not in txt and "UI hierchary" not in txt:
            time.sleep(1.2)
            continue
        rc2, o2, e2 = _run(["-s", dev, "pull", "/sdcard/_keep_ui.xml", local], timeout=60)
        if rc2 != 0 or not os.path.exists(local):
            time.sleep(1.0)
            continue
        try:
            root = ET.parse(local).getroot()
        except Exception:
            time.sleep(1.0)
            continue
        nodes = []
        for n in root.iter("node"):
            b = n.get("bounds") or ""
            m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", b)
            if not m:
                continue
            x1, y1, x2, y2 = map(int, m.groups())
            nodes.append({
                "text": (n.get("text") or "").strip(),
                "desc": (n.get("content-desc") or "").strip(),
                "cls": n.get("class") or "",
                "clickable": n.get("clickable") == "true",
                "cx": (x1 + x2) // 2, "cy": (y1 + y2) // 2,
                "box": (x1, y1, x2, y2),
            })
        if nodes:
            return nodes
        time.sleep(1.0)
    return []


def find(nodes, *needles, exact=False, near=None):
    """按 text/content-desc 找节点；near='top'|'bottom' 可限定上下半屏。"""
    for needle in needles:
        for n in nodes:
            hay = n["text"] or n["desc"]
            if not hay:
                continue
            ok = (hay == needle) if exact else (needle in hay)
            if not ok:
                continue
            if near == "top" and n["cy"] > size()[1] * 0.5:
                continue
            if near == "bottom" and n["cy"] < size()[1] * 0.5:
                continue
            return n
    return None


def tap_text(*needles, near=None, timeout=8.0, why=""):
    end = time.time() + timeout
    while time.time() < end:
        nodes = ui_xml()
        hit = find(nodes, *needles, near=near)
        if hit:
            tap(hit["cx"], hit["cy"])
            return hit
        time.sleep(0.8)
    raise ImportError_("界面上找不到「%s」%s" % (needles[0], ("（" + why + "）") if why else ""))


def wait_text(*needles, timeout=30, near=None):
    end = time.time() + timeout
    while time.time() < end:
        nodes = ui_xml()
        hit = find(nodes, *needles, near=near)
        if hit:
            return hit
        time.sleep(1.0)
    return None


def foreground():
    rc, out, _ = sh("shell", "dumpsys", "window")
    cur = ""
    for line in out.splitlines():
        s = line.strip()
        if s.startswith("mCurrentFocus="):
            cur = s
    if not cur:
        for line in out.splitlines():
            s = line.strip()
            if s.startswith("mFocusedApp="):
                cur = s
    return cur


def push_file(local_path, remote_name):
    dev = device()
    remote = "/sdcard/Download/" + remote_name
    rc, out, err = _run(["-s", dev, "push", local_path, remote], timeout=120)
    if rc != 0:
        raise ImportError_("推进模拟器失败：" + (err or out)[:120])
    # 让媒体库/文档列表刷新
    sh("shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
       "-d", "file://" + remote)
    return remote


def _tap_soft(texts, rel, timeout=8):
    """优先按文字点；dump 拿不到（Keep 首页常报 could not get idle state）就按屏幕比例点。"""
    n = wait_text(*texts, timeout=timeout)
    if n:
        tap(n["cx"], n["cy"])
        return "text"
    tap_rel(rel[0], rel[1])
    return "rel"


def _open_sync_via_root():
    """adb root 后直接拉起「运动数据同步」页，跳过「我的→全部数据→运动数据同步」三步点按。

    Keep 的「我的」页动画多，uiautomator 经常 `could not get idle state` 抓不到节点，
    只靠比例坐标很容易点飞；root 后 `am start` 能直接到未导出的 LogSyncActivity，稳得多。"""
    try:
        sh("root")
        time.sleep(1.2)
        sh("wait-for-device")
        if "uid=0" not in (sh("shell", "id")[1] or ""):
            return False
        rc, out, err = sh("shell", "am", "start", "-n", SYNC_ACT)
        if rc != 0 or re.search(r"Error|Exception|Permission Denial", (out or "") + (err or "")):
            return False
        for _ in range(20):
            time.sleep(0.8)
            if "logsync" in foreground():
                return True
        return False
    except Exception:
        return False


def open_import_page(stop_at="import"):
    """进 Keep →（我的）→（全部数据）→（运动数据同步）[→（去上传）]。
    stop_at="sync" 时停在「运动数据同步」页，不点「去上传」。
    优先用 adb root 直接拉起 LogSyncActivity；不行再退回「文字优先 + 比例坐标兜底」的点击流。"""
    if _in_picker():                      # 上次留下的系统选择器可能压在最上面
        sh("shell", "am", "force-stop", "com.android.documentsui")
        time.sleep(1.5)
    if not _open_sync_via_root():
        sh("shell", "am", "force-stop", "com.gotokeep.keep")
        time.sleep(1)
        sh("shell", "am", "start", "-n", PKG_ACT)
        time.sleep(9)
        _tap_soft(["跳过", "跳过广告"], (0.90, 0.075), timeout=7)   # 开屏广告
        time.sleep(2.5)
        _tap_soft(["我的"], (0.90, 0.94), timeout=6)               # 底部导航
        time.sleep(2.5)
        _tap_soft(["全部数据"], (0.825, 0.125), timeout=6)         # 顶部三页签
        time.sleep(2.0)
        _tap_soft(["运动数据同步"], (0.50, 0.484), timeout=6)
        time.sleep(2.0)
    if stop_at == "sync":
        return
    _tap_soft(["去上传"], (0.875, 0.209), timeout=6)
    time.sleep(2.5)


def _in_picker():
    return "documentsui" in foreground()


def _ensure_picker():
    """点「选择文件」直到系统文件选择器真的在前台（首次会弹存储权限）。"""
    for _ in range(3):
        if _in_picker():
            return True
        n = wait_text("选择文件", timeout=4)
        if n:
            tap(n["cx"], n["cy"])
        else:
            tap_rel(0.50, 0.943)  # WebView 按钮不在无障碍树里，按比例点
        end = time.time() + 9
        while time.time() < end:
            time.sleep(1.5)
            if _in_picker():
                return True
            n = wait_text("同意", "允许", "始终允许", timeout=2)
            if n:
                tap(n["cx"], n["cy"])
                time.sleep(2)
    return _in_picker()


def _pick_target(nodes, remote_name, stem):
    """在文件选择器里挑「文件块」节点。

    DocumentsUI 底部有个「预览“xxx.fit”文件」的小胶囊，它同样带文件名，
    而且常常排在 dump 的最前面——按名字直接找会点到它上面，表现就是点了没反应/无法打开文件。
    所以：跳过「预览…」，只要够大的节点，取面积最小的那个（最贴近 tile 的层级）。"""
    best = None
    for n in nodes:
        text = n["text"] or ""
        desc = n["desc"] or ""
        if desc.startswith("预览"):
            continue
        if not (remote_name in text or remote_name in desc
                or (stem and (stem in text or stem in desc))):
            continue
        x1, y1, x2, y2 = n["box"]
        w, h = x2 - x1, y2 - y1
        if w < 80 or h < 20:
            continue
        area = w * h
        if best is None or area < best[0]:
            best = (area, n)
    return best[1] if best else None


def pick_file(remote_name, settle=1.2):
    """选择文件 → 系统选择器 →（最近 or 下载）→ 点该文件。

    DocumentsUI 点中后要 1–3 秒才把结果交回 Keep，所以每次只点一下、等它真的退场；
    刚推完的文件偶尔还没入库，会弹「无法打开文件」，停一下再点是能过的。"""
    if not _ensure_picker():
        raise ImportError_("点了「选择文件」但没打开系统文件选择器")
    time.sleep(settle)
    stem = remote_name.rsplit(".", 1)[0]

    def _locate():
        return _pick_target(ui_xml(), remote_name, stem)

    n = _locate()                      # 「最近」里可能直接就有
    if not n:
        _goto_downloads(remote_name)
        n = _locate()
    if not n:
        raise ImportError_("文件选择器里没找到 %s（确认已推到 /sdcard/Download）" % remote_name)

    last = ""
    for wait_s in (6, 8, 10, 12, 15):   # 刚推完的文件要等文档服务索引，前几次点会「无法打开文件」
        nodes = ui_xml()               # 每轮重取：列表会重排，旧坐标可能点到别的 tile
        node = _pick_target(nodes, remote_name, stem) or n
        pt = _tile_point(nodes, node)  # 整块 tile 的中心（比文字更稳）
        tap(pt[0], pt[1])
        end = time.time() + wait_s
        while time.time() < end:
            time.sleep(0.6)
            if not _in_picker():
                time.sleep(0.8)
                if "gotokeep" in foreground():
                    return
                break
        if _in_picker() and find(ui_xml(), "无法打开文件", exact=True):
            last = "；选择器提示「无法打开文件」（刚推的文件还没索引完）"
        time.sleep(2.0)
    raise ImportError_("点了 %s 但没退出文件选择器%s（试试手动点一次）" % (remote_name, last))


def _screen_md5():
    sh("shell", "screencap", "-p", "/sdcard/_s.png")
    rc, out, _ = sh("shell", "md5sum", "/sdcard/_s.png")
    return (out or "").split(" ")[0].strip()


def _tile_point(nodes, label):
    """找到包含文件名标签的可点击祖先，用它的中心；找不到就退回标签中心。"""
    if not nodes or not label:
        return (label or {}).get("cx", 0), (label or {}).get("cy", 0)
    cx, cy = label["cx"], label["cy"]
    best = None
    for n in nodes:
        x1, y1, x2, y2 = n["box"]
        if x1 <= cx <= x2 and y1 <= cy <= y2 and n.get("clickable"):
            area = (x2 - x1) * (y2 - y1)
            if best is None or area < best[0]:
                best = (area, n)
    if best:
        n = best[1]
        return n["cx"], n["cy"]
    return cx, cy


def _tap_verified(*cands, wait=1.3):
    """依次试候选坐标，点完屏幕变了就算生效。"""
    before = _screen_md5()
    for (x, y) in cands:
        tap(x, y)
        time.sleep(wait)
        if _screen_md5() != before:
            return True
    return False


def _goto_downloads(remote_name, tries=4):
    """在系统选择器里切到「下载」，并确认能看到目标文件。"""
    w, h = size()
    stem = remote_name.rsplit(".", 1)[0]
    for _ in range(tries):
        nodes = ui_xml()
        if find(nodes, remote_name) or find(nodes, stem):
            return True
        tap(int(w * 0.055), int(h * 0.056))      # 汉堡，打开侧栏
        time.sleep(1.3)
        nodes = ui_xml()
        item = None
        for n in nodes:                          # 只认侧栏里那一行（靠下的“下载”）
            t = (n["text"] or n["desc"] or "").strip()
            if t == "下载" and n["cy"] > h * 0.22:
                item = n
                break
        if item:
            tap(item["cx"], item["cy"])
            time.sleep(2.2)
            continue
        # 抽屉没出现（可能卡在子目录），退回上一级再试
        sh("shell", "input", "keyevent", "4")
        time.sleep(1.5)
    nodes = ui_xml()
    return bool(find(nodes, remote_name) or find(nodes, stem))


def prepare(local_path, remote_name=None, open_picker=True):
    """把文件推到手机，并（默认）一路点到 Keep 真正开始导入。
    open_picker=True：推文件 → 打开「数据文件导入」→「选择文件」→ 系统选择器里点中该文件 → Keep 自己上传/解析。
    open_picker=False：只推文件，Keep 停在「运动数据同步」页，剩下的用户自己点（自动化失败时的退路）。
    返回 (ok, 说明)。"""
    remote_name = remote_name or os.path.basename(local_path)
    if not re.search(r"\.(fit|tcx|zip)$", remote_name, re.I):
        remote_name += ".fit"
    steps = []
    remote = push_file(local_path, remote_name)
    steps.append("文件已推到手机 %s" % remote)
    if not open_picker:
        open_import_page(stop_at="sync")
        steps.append("Keep 已停在「运动数据同步」页")
        return True, "；".join(steps) + (
            "。接下来你自己在模拟器里点「运动数据文件导入 → 去上传 → 选择文件 → 侧栏「下载」→ 点 %s」，"
            "然后回浏览器点「② 我已点好文件，去确认」。" % remote_name)
    open_import_page()
    steps.append("已打开 Keep 的「数据文件导入」页")
    try:
        pick_file(remote_name)
    except Exception as e:  # 选择器抢焦点、dump 抽风都可能失败
        return False, "；".join(steps) + (
            "。但没能自动点中文件（%s）。请在模拟器里手动点「选择文件 → 侧栏「下载」→ %s」，"
            "再回浏览器点「②」。" % (e, remote_name))
    steps.append("已在系统选择器里点中 %s，Keep 开始上传" % remote_name)
    return True, "；".join(steps) + (
        "。Keep 正在上传/解析，通常 1–2 分钟后出现在「运动记录」，来源显示「运动数据文件导入」，带轨迹地图；"
        "想确认可以点「② 我已点好文件，去确认」。")


def finish(token, expect_start_ms=None, timeout=300):
    """半自动第二步：等那条记录真的出现在账号里。"""
    rec = wait_record(token, expect_start_ms, timeout=timeout)
    if rec:
        return True, "导入成功：%s 公里，开始时间 %s，来源 %s/%s。现在可以切到「克隆成 Keep App（带地图）」把它搬成 Keep App 记录。" % (
            round((rec.get("distance") or 0) / 1000.0, 2), rec.get("startTime"),
            (rec.get("vendor") or {}).get("source"), (rec.get("vendor") or {}).get("genre")), rec
    return False, "还没看到新记录。可能是 Keep 拒了（被删过的开始时间不允许再导入，看 App 内「站内信 → 系统通知」），或者文件还没点。", None


def _stats_logs(token):
    req = urllib.request.Request(
        KEEP_API + "/pd/v3/stats/detail?dateUnit=all&type=running&lastDate=0",
        headers={"Authorization": "Bearer " + token, "User-Agent": "Keep/9.1.140 (Android 12)"})
    with urllib.request.urlopen(req, timeout=20) as r:
        j = json.loads(r.read().decode("utf-8", "replace"))
    out = []
    for rec in j.get("data", {}).get("records", []) or []:
        for lg in rec.get("logs", []) or []:
            s = lg.get("stats") or {}
            if s.get("id"):
                out.append(s)
    return out


def wait_record(token, start_ms, timeout=240, interval=6):
    """等导入出来的记录出现（H5 页面文本取不到，只能用接口确认）。"""
    if not token or not start_ms:
        return None
    end = time.time() + timeout
    while time.time() < end:
        try:
            for s in _stats_logs(token):
                if abs(int(s.get("startTime") or 0) - int(start_ms)) <= 2000:
                    return s
        except Exception:
            pass
        time.sleep(interval)
    return None


def import_fit(local_path, remote_name=None, token=None, expect_start_ms=None, wait_upload=60):
    """完整流程，返回 (ok, 说明, 记录)。"""
    remote_name = remote_name or os.path.basename(local_path)
    if not re.search(r"\.(fit|tcx|zip)$", remote_name, re.I):
        remote_name += ".fit"
    steps = []
    remote = push_file(local_path, remote_name)
    steps.append("已推送 %s" % remote)
    open_import_page()
    steps.append("已进入「数据文件导入」")
    pick_file(remote_name)
    steps.append("已选中文件，App 正在上传/解析")
    rec = wait_record(token, expect_start_ms, timeout=wait_upload + 240)
    if rec:
        steps.append("导入成功，记录 id=%s（%s 公里，来源=%s/%s）" % (
            rec.get("id"), round((rec.get("distance") or 0) / 1000.0, 2),
            (rec.get("vendor") or {}).get("source"), (rec.get("vendor") or {}).get("genre")))
        return True, "；".join(steps) + "。接着点「拉取我的记录」选这条，再用「克隆成 Keep App」搬成带地图的 Keep 记录。", rec
    steps.append("没等到新记录（可能被 Keep 拒了：被删过的开始时间不允许再导入，站内信「系统通知」里有原因）")
    return False, "；".join(steps), None
