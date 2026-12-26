#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Keep 工具箱（本地网页界面）

- 读取 .fit 文件并解析成 Keep 字段
- 用你自己的 Keep token 把记录写进 Keep，来源显示为 Keep App
- 仅在回环地址监听。账号保存在用户选择的本地数据目录。
"""

import base64
import glob
import html
import io
import json
import math
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
import urllib.request
from datetime import timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import workout
from workout import profile_preview
from records import call_keep, normalize_token, read_record, read_records

APP_NAME = "Keep 工具箱"
APP_VERSION = "1.4.0"
HOST = "127.0.0.1"
PORT = int(os.environ.get("KEEP_TOOL_PORT", "8791"))


def _app_dir():
    """代码/静态资源所在目录（PyInstaller 打包后指向 exe 所在目录）。"""
    if getattr(sys, "frozen", False):
        return os.path.dirname(os.path.abspath(sys.executable))
    return os.path.dirname(os.path.abspath(__file__))


SCRIPT_DIR = _app_dir()
# 可写数据（账号、预设、token、日志）默认与程序同目录，可用 KEEP_TOOL_DATA 指到别处。
DATA_DIR = os.path.abspath(os.environ.get("KEEP_TOOL_DATA") or SCRIPT_DIR)
try:
    os.makedirs(DATA_DIR, exist_ok=True)
except OSError:
    DATA_DIR = SCRIPT_DIR
SRV = None
LOG_PATH = os.path.join(DATA_DIR, "requests.log")

# ---------------------------------------------------------------- 开机自启
# 只维护当前安装目录的启动项，源码版不会改动已安装版本的设置。
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_NAME = "KeepToolbox"
RUN_ALIASES = ("KeepToolbox", "Keep 工具箱", "Keep工具箱", "KeepToolboxStudio")

try:
    import winreg
except ImportError:   # 非 Windows（Linux / macOS 上跑源码时）
    winreg = None


def install_dir():
    """安装目录（启动.vbs 所在那层）；直接跑源码时没有，返回 None。"""
    root = os.path.dirname(SCRIPT_DIR)
    return root if os.path.isfile(os.path.join(root, "启动.vbs")) else None


def autostart_command(root=None):
    """写进 Run 的命令：wscript //B + 当前安装目录的 启动.vbs。"""
    root = root or install_dir()
    if not root:
        return None
    wscript = os.path.join(os.environ.get("SystemRoot") or r"C:\Windows",
                           "System32", "wscript.exe")
    return '"%s" //B //Nologo "%s"' % (wscript, os.path.join(root, "启动.vbs"))


def _run_script(value):
    """从 Run 值里抠出 .vbs 路径：先找引号里的，再退回第一个 .vbs 结尾的词。"""
    if not isinstance(value, str):
        return ""
    m = re.search(r'"([^"]+\.vbs)"', value, re.I) or re.search(r"(\S+\.vbs)", value, re.I)
    return m.group(1) if m else ""


def _same_path(a, b):
    if not a or not b:
        return False
    try:
        return os.path.normcase(os.path.abspath(a)) == os.path.normcase(os.path.abspath(b))
    except (OSError, ValueError):
        return False


def _is_our_run_value(name, value):
    """仅管理工具箱自己的命名项，不按路径里的通用关键字清理。"""
    root = install_dir()
    return bool(root and name in RUN_ALIASES and _same_path(_run_script(value), os.path.join(root, "启动.vbs")))


def _run_values(key):
    out = []
    i = 0
    while True:
        try:
            name, value, kind = winreg.EnumValue(key, i)
        except OSError:
            return out
        out.append((name, value, kind))
        i += 1


def _clear_ours(key, keep=None):
    """删掉我们留下的自启项（keep=要保留的值名）；返回删了几条。"""
    removed = 0
    for name, value, _kind in _run_values(key):
        if not _is_our_run_value(name, value):
            continue
        if keep and name == keep:
            continue
        try:
            winreg.DeleteValue(key, name)
            removed += 1
        except OSError:
            pass
    return removed


def autostart_state():
    """给页面用的状态：支不支持、有没有装、现在开没开、指向哪。"""
    root = install_dir()
    state = {"supported": winreg is not None, "installed": bool(root),
             "enabled": False, "command": "", "target": "", "managed": False}
    if winreg is None:
        return state
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_QUERY_VALUE) as key:
            try:
                value, _kind = winreg.QueryValueEx(key, RUN_NAME)
            except OSError:
                return state
    except OSError:
        return state
    if not isinstance(value, str) or not value.strip():
        return state
    target = _run_script(value)
    managed = bool(root) and _same_path(target, os.path.join(root, "启动.vbs"))
    state.update(enabled=managed, command=value, target=target, managed=managed)
    return state


def set_autostart(enabled):
    """开/关开机自启；返回 (ok, 给用户看的一句话)。"""
    root = install_dir()
    if winreg is None:
        return False, "只有 Windows 才有开机自启"
    if not root:
        return False, "当前是源码目录（没有 启动.vbs），请用安装包装的版本再开"
    try:
        with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, RUN_KEY, 0,
                                winreg.KEY_QUERY_VALUE | winreg.KEY_SET_VALUE) as key:
            _clear_ours(key)
            if enabled:
                winreg.SetValueEx(key, RUN_NAME, 0, winreg.REG_SZ, autostart_command(root))
    except OSError as e:
        return False, "写注册表失败：%s" % e
    return True, ("已开启：下次登录自动在后台启动" if enabled else "已关闭：登录后不会自己启动")


def maintain_autostart():
    """只更新当前安装目录已启用的旧式启动命令。"""
    state = autostart_state()
    if state["managed"] and state["command"] != autostart_command():
        set_autostart(True)


def log_request(method, path, status, body):
    """记录写入和导入结果，不记录账号和运动内容。"""
    try:
        try:
            if os.path.getsize(LOG_PATH) > 2 * 1024 * 1024:
                os.replace(LOG_PATH, LOG_PATH + ".1")
        except OSError:
            pass
        ts = time.strftime("%Y-%m-%d %H:%M:%S")
        snippet = (body or "").replace("\r", " ").replace("\n", " ")[:700]
        with open(LOG_PATH, "a", encoding="utf-8") as f:
            f.write(f"[{ts}] {method} {path} -> {status} | {snippet}\n")
    except Exception:
        pass


def explain_text(status, body):
    """简化写入反馈，不在页面或日志里输出整份 Keep 响应。"""
    t = body or ""
    if "EXISTED" in t:
        return "相同开始时间的记录已经存在，本次未新增。"
    if status == 401 or "100010" in t:
        return "账号登录已失效，请重新登录并更新 Token。"
    if "404409" in t:
        return "草稿缺少有效的来源字段 vendor。"
    if status == 429:
        return "请求频率过高，请稍后查询记录。"
    if status == -1:
        return "未收到 Keep 回复，请先查询记录再决定是否重新提交。"
    return f"Keep 未确认新增记录（HTTP {status}），请先查询记录。"


def read_saved_token():
    """按优先级找一个本机保存的 token，供页面自动填好。"""
    cands = [
        os.path.join(DATA_DIR, "keep_token_local.txt"),
        os.path.join(DATA_DIR, "token.txt"),
    ]
    for path in cands:
        try:
            with open(path, "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    t = line.strip()
                    if t.startswith("eyJ") and len(t) > 300:
                        return t
        except OSError:
            continue
    return ""

try:
    import fitdecode
except Exception:  # pragma: no cover
    fitdecode = None


# ---------------------------------------------------------------- FIT 解析

def _semicircles(v):
    if v is None:
        return None
    return round(v * 180.0 / 2147483648.0, 7)


def _iso(dt):
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat()


def parse_fit(raw: bytes):
    if fitdecode is None:
        raise RuntimeError("缺少 fitdecode（FIT 解析用）：pip install fitdecode。安装包里已内置，正常不会出现。")

    session = {}
    records = []
    file_id = {}
    device = {}

    with fitdecode.FitReader(io.BytesIO(raw)) as fit:
        for frame in fit:
            if not isinstance(frame, fitdecode.FitDataMessage):
                continue
            name = frame.name
            vals = {}
            for f in frame.fields:
                vals[f.name] = f.value
            if name == "session":
                session = vals
            elif name == "record":
                if len(records) >= workout.MAX_SAMPLES:
                    raise ValueError("FIT 采样超过 10 万个点，请先按运动拆分文件")
                records.append(vals)
            elif name == "file_id":
                file_id = vals
            elif name == "device_info" and not device:
                device = vals

    times = [r["timestamp"] for r in records if r.get("timestamp") is not None]
    start = session.get("start_time") or (min(times) if times else None)
    elapsed = session.get("total_elapsed_time") or session.get("total_timer_time")
    if not elapsed and start and times:
        elapsed = (max(times) - start).total_seconds()
    dist = session.get("total_distance")
    if dist is None:
        dist = max((r["distance"] for r in records if r.get("distance") is not None), default=None)
    points = []
    for r in records:
        lat = _semicircles(r.get("position_lat"))
        lon = _semicircles(r.get("position_long"))
        pts = {
            "t": _iso(r.get("timestamp")),
            "timeAxis": (r["timestamp"] - start).total_seconds() if r.get("timestamp") and start else None,
            "lat": lat,
            "lon": lon,
            "hr": r.get("heart_rate"),
            "speed": r["enhanced_speed"] if r.get("enhanced_speed") is not None else r.get("speed"),
            "cad": r.get("cadence"),
            "dist": r.get("distance"),
            "alt": r["enhanced_altitude"] if r.get("enhanced_altitude") is not None else r.get("altitude"),
        }
        if any(pts[key] is not None for key in ("lat", "lon", "hr", "dist", "alt", "cad")):
            points.append(pts)

    if start and start.tzinfo is None:
        start = start.replace(tzinfo=timezone.utc)
    heart = [p["hr"] for p in points if p["hr"] and 0 < p["hr"] < 255]
    summary = {
        "sport": session.get("sport"),
        "subSport": session.get("sub_sport"),
        "startTimeUtc": _iso(start),
        "startEpochMs": int(start.timestamp() * 1000) if start else None,
        "elapsedSec": round(elapsed, 3) if elapsed else None,
        "distanceM": round(dist, 2) if dist else None,
        "calories": session.get("total_calories"),
        "avgHr": session.get("avg_heart_rate") or (round(sum(heart) / len(heart)) if heart else None),
        "maxHr": session.get("max_heart_rate") or (max(heart) if heart else None),
        **workout.fit_session_metrics(session),
        "avgSpeed": session.get("enhanced_avg_speed") or session.get("avg_speed"),
        "avgCadence": session.get("avg_running_cadence") or session.get("avg_cadence"),
        "maxCadence": session.get("max_running_cadence") or session.get("max_cadence"),
        "steps": session.get("total_strides"),
        "avgStepLength": session.get("avg_step_length"),
        "fileManufacturer": file_id.get("manufacturer"),
        "fileProduct": file_id.get("product"),
        "deviceSerial": device.get("serial_number"),
        "points": points,
        "pointCount": len(points),
    }
    return summary


def pace_sec_per_km(dist_m, sec):
    if not dist_m or not sec:
        return None
    return round(sec / (dist_m / 1000.0), 1)


def build_payload_guess(p):
    """按已跑通的 /pd/v5/sportlog 契约拼写入草稿。

    实测要点：
      · trainingType 必须是 "running"（写 outdoorRunning 会报 404405）
      · duration 单位是秒，endTime/startTime 是毫秒
      · vendor 决定"来源"，这里填 Keep App
      · geoPoints 是 Keep 自己的二进制编码，FIT 里推不出来；留空则记录没有地图轨迹
    """
    start = p.get("startEpochMs")
    dur_s = int(round(p.get("elapsedSec") or 0))
    dist = p.get("distanceM") or 0
    cadence = p.get("avgCadence")
    steps = p.get("steps")
    if steps is None and cadence:
        steps = round(cadence * dur_s / 60)
    payload = {
        "trainingType": "running",
        "dataType": "outdoorRunning",
        "startTime": start,
        "endTime": int(start + dur_s * 1000) if start else None,
        "duration": dur_s,
        "distance": round(dist, 2) if dist else None,
        "calorie": p.get("calories"),
        "averagePace": pace_sec_per_km(dist, dur_s),
        "averageSpeed": round(dist * 3.6 / dur_s, 2) if (dist and dur_s) else None,
        "averageStepFrequency": cadence,
        "totalSteps": steps,
        "timezone": "Asia/Shanghai",
        "status": 20,
        "feel": p.get("feel") or -1,
        "trainingLoad": p.get("trainingLoad"),
        "skinId": "",
        "specialDistancePoints": [],
        "hasSurpriseEvent": True,
        "constantVersion": "130.41",
        "vendor": {"source": "keep", "genre": "App", "deviceModel": "Keep"},
    }
    samples = workout.fit_samples(p.get("points") or [], dur_s)
    if samples["hr"]:
        payload["heartRate"] = workout.heart_payload(samples["hr"], dur_s)
    elif p.get("avgHr") or p.get("maxHr"):
        payload["heartRate"] = {}
    if "heartRate" in payload:
        # 某些设备的汇总排除了暂停，与按流逝时间计算的均值不同。
        for source, target in (("avgHr", "averageHeartRate"), ("maxHr", "maxHeartRate")):
            if p.get(source):
                payload["heartRate"][target] = p[source]
    if samples["alt"]:
        workout.set_altitude(payload, samples["alt"])
    splits = synth_cross_km(dist, dur_s, cadence, None, calorie=p.get("calories"),
                            fit_points=p.get("points") or [])
    if splits:
        payload["crossKmPoints"] = workout.update_splits(splits, dur_s, **samples)
    return {k: v for k, v in payload.items() if v is not None}


def build_clone_payload(model, shift_sec=0):
    """把一条已有记录（/pd/v3/runninglog/{id} 的返回）克隆成新的 Keep App 记录。

    关键点：geoPoints 是 Keep 自己的不透明二进制（加密/压缩过），FIT 里推不出来，
    但直接从已有记录原样搬过来，服务端就能画出地图 —— 这是目前唯一能带地图的路子。
    """
    if not isinstance(model, dict) or not model:
        raise ValueError("源记录为空或读取失败（检查 logId 和 token）")
    # Keep 有时用字符串返回数值。上传前统一单位和类型，避免可读取但不能提交。
    st = workout.checked(model.get("startTime"), "源记录开始时间", 1, 253402300799999, integer=True)
    dur = round(workout.checked(model.get("duration"), "源记录时长（秒）", 1, 604800))
    end = int(float(model.get("endTime") or (st + dur * 1000)))
    dist = model.get("distance")
    if dist not in (None, ""):
        dist = workout.checked(dist, "源记录距离（米）", 0, 10_000_000)
    else:
        dist = None
    if shift_sec:
        st += int(shift_sec) * 1000
        end += int(shift_sec) * 1000
    p = {
        "trainingType": "running",
        "dataType": model.get("dataType") or "outdoorRunning",
        "startTime": st,
        "endTime": end,
        "duration": dur,
        "distance": dist,
        "calorie": model.get("calorie"),
        "averagePace": model.get("averagePace"),
        "averageSpeed": model.get("averageSpeed"),
        "totalSteps": model.get("totalSteps"),
        "averageStepFrequency": model.get("averageStepFrequency"),
        "timezone": model.get("timezone") or "Asia/Shanghai",
        "region": model.get("region"),
        "geoPoints": model.get("geoPoints"),
        "crossKmPoints": model.get("crossKmPoints"),
        "heartRate": model.get("heartRate"),
        **{key: model.get(key) for key in workout.EXTRA_FIELDS},
        "flags": model.get("flags") or [],
        "status": 20,
        "feel": model.get("feel", -1),
        "skinId": model.get("skinId") or "",
        "specialDistancePoints": model.get("specialDistancePoints") or [],
        "hasSurpriseEvent": True,
        "constantVersion": model.get("constantVersion") or "130.41",
        "vendor": {"source": "keep", "genre": "App", "deviceModel": "Keep"},
    }
    return {k: v for k, v in p.items() if v is not None}


# ---------------------------------------------------------------- 页面

UI_DIR = os.path.join(SCRIPT_DIR, "ui")
UI_FILES = {"app.css", "app.js", "tools.js",
            "profile-editor.js", "profile-editor.css", "records.js"}


def render_page():
    with open(os.path.join(UI_DIR, "index.html"), encoding="utf-8") as page:
        return (page.read()
                .replace("__SAVED_TOKEN__", html.escape(read_saved_token(), quote=True))
                .replace("__APP_VERSION__", APP_VERSION))


# ---------------------------------------------------------------- 多账号 token

ACCOUNTS_PATH = os.path.join(DATA_DIR, "accounts.json")
PRESETS_PATH = os.path.join(DATA_DIR, "presets.json")


def _clean_exe_path(value):
    """把注册表里的 InstallLocation / DisplayIcon / UninstallString 变成目录。"""
    v = (value or "").strip()
    if not v:
        return ""
    if v.startswith('"'):
        v = v[1:].split('"', 1)[0]
    else:
        v = re.split(r",\s*\d+\s*$", v)[0]          # "xxx.exe",0
        v = re.split(r"\s+/[A-Za-z]", v, 1)[0]      # "uninst.exe" /S
    v = os.path.expandvars(v.strip().strip('"')).strip()
    if not v:
        return ""
    if v.lower().endswith((".exe", ".ico", ".dll", ".bat", ".cmd")) or os.path.isfile(v):
        v = os.path.dirname(v)
    return v


def _registry_emulator_dirs():
    """从卸载注册表里找 MuMu / 雷电 / 夜神 / BlueStacks 等模拟器的安装目录。"""
    dirs = []
    if os.name != "nt":
        return dirs
    try:
        import winreg
    except Exception:
        return dirs
    try:
        views = [winreg.KEY_READ | winreg.KEY_WOW64_64KEY,
                 winreg.KEY_READ | winreg.KEY_WOW64_32KEY]
    except Exception:
        views = [winreg.KEY_READ]
    subs = [r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"]
    pat = re.compile(r"MuMu|LDPlayer|leidian|雷电|Nox|夜神|BlueStacks|逍遥|MEmu", re.I)
    seen = set()
    for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
        for sub in subs:
            for view in views:
                try:
                    root = winreg.OpenKey(hive, sub, 0, view)
                except OSError:
                    continue
                try:
                    try:
                        count = winreg.QueryInfoKey(root)[0]
                    except OSError:
                        count = 0
                    for i in range(count):
                        try:
                            name = winreg.EnumKey(root, i)
                            key = winreg.OpenKey(root, name)
                        except OSError:
                            continue
                        vals = {}
                        try:
                            for vn in ("DisplayName", "InstallLocation",
                                       "DisplayIcon", "UninstallString"):
                                try:
                                    v = winreg.QueryValueEx(key, vn)[0]
                                except OSError:
                                    continue
                                if isinstance(v, str) and v.strip():
                                    vals[vn] = v.strip()
                        finally:
                            key.Close()
                        disp = vals.get("DisplayName", "")
                        if not disp or not pat.search(disp):
                            continue
                        for vn in ("InstallLocation", "DisplayIcon", "UninstallString"):
                            path = _clean_exe_path(vals.get(vn, ""))
                            if path and path.lower() not in seen:
                                seen.add(path.lower())
                                dirs.append(path)
                finally:
                    root.Close()
    return dirs


def _mumu_install_dirs():
    """MuMu 自己的 install_config.json 里也有安装目录（注册表有时没有）。"""
    dirs = []
    appdata = os.environ.get("APPDATA") or ""
    cfg = os.path.join(appdata, "Netease", "MuMuPlayer", "install_config.json")
    try:
        raw = open(cfg, encoding="utf-8", errors="ignore").read()
    except OSError:
        return dirs
    # 只取顶层 install_dir；同一文件里还有组件级的 install_dir，不是模拟器根目录
    m = re.search(r'"install_dir"\s*:\s*"((?:[^"\\]|\\.)*)"', raw)
    if m:
        v = m.group(1).replace("\\\\", "\\").strip()
        if v:
            dirs.append(v)
    return dirs


def _adb_paths_for_dir(d):
    """一个安装目录下所有可能放 adb.exe 的位置。"""
    out = []
    for rel in (r"shell\adb.exe",
                r"emulator\shell\adb.exe",
                r"emulator\adb.exe",
                r"nx_main\adb.exe",
                r"nx_device\12.0\shell\adb.exe",
                r"adb.exe",
                r"bin\adb.exe",
                r"LDPlayer9\adb.exe",
                r"LDPlayer\LDPlayer9\adb.exe"):
        p = os.path.join(d, rel)
        if os.path.isfile(p):
            out.append(p)
    return out


def _adb_candidates():
    """自动找 adb：KEEP_ADB > 注册表/配置文件里的模拟器目录 > 常见位置 > PATH。"""
    cands = []
    envp = (os.environ.get("KEEP_ADB") or "").strip()
    if envp:
        cands.append(envp)
    dirs = _registry_emulator_dirs() + _mumu_install_dirs()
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
    # 模拟器装到别的盘、别的目录时，注册表/配置文件兜底
    for d in dirs:
        cands.extend(_adb_paths_for_dir(d))
    # 各盘根目录下的常见布局（不遍历所有盘符，避免碰到断开的网络盘卡住）
    drives = ["C:\\", "D:\\", "E:\\"]
    sysdrive = (os.environ.get("SystemDrive") or "C:").rstrip("\\") + "\\"
    if sysdrive not in drives:
        drives.insert(0, sysdrive)
    for drive in drives:
        for rel in (r"Netease\MuMuPlayer-12.0\shell\adb.exe",
                    r"Program Files\Netease\MuMuPlayer-12.0\shell\adb.exe",
                    r"MuMuPlayer-12.0\shell\adb.exe",
                    r"MuMu12\shell\adb.exe",
                    r"LDPlayer\LDPlayer9\adb.exe",
                    r"LDPlayer9\adb.exe",
                    r"Nox\bin\adb.exe",
                    r"模拟器\MuMu12\shell\adb.exe",
                    r"模拟器\LDPlayer9\adb.exe"):
            cands.append(os.path.join(drive, rel))
    found = shutil.which("adb")
    if found:
        cands.append(found)
    cands.append("adb")
    out, seen = [], set()
    for p in cands:
        if not p:
            continue
        key = os.path.normcase(os.path.abspath(p)) if os.path.isabs(p) else p.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(p)
    return out


def _mumu_adb_ports():
    """MuMu 多开时 adb 端口是 16384、16416、16448…，从 vm_config.json 里读。"""
    ports = []
    dirs = _mumu_install_dirs()
    dirs += [d for d in _registry_emulator_dirs() if "mumu" in d.lower()]
    seen = set()
    for d in dirs:
        if d.lower() in seen:
            continue
        seen.add(d.lower())
        for f in glob.glob(os.path.join(d, "vms", "*", "configs", "vm_config.json")):
            try:
                raw = open(f, encoding="utf-8", errors="ignore").read()
            except OSError:
                continue
            for m in re.finditer(r'"adb"\s*:\s*\{[^}]*?"host_port"\s*:\s*"?(\d+)"?', raw):
                try:
                    ports.append(int(m.group(1)))
                except ValueError:
                    pass
    return ports


def _adb_ports():
    ports = _mumu_adb_ports() + [16384 + 32 * i for i in range(4)]
    ports += [7555, 5555, 62001, 62025, 21503]
    out = []
    for p in ports:
        if p not in out:
            out.append(p)
    return out


def _port_open(port):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(0.12)
    try:
        return s.connect_ex(("127.0.0.1", int(port))) == 0
    except OSError:
        return False
    finally:
        s.close()


_ADB_CACHE = []


def _adb_exe():
    global _ADB_CACHE
    if not _ADB_CACHE:
        _ADB_CACHE = _adb_candidates()
    for p in _ADB_CACHE:
        if os.path.isfile(p):
            return p
    for name in ("adb", "adb.exe"):
        hit = shutil.which(name)
        if hit:
            return hit
    return "adb"


DATA_LOCK = threading.RLock()


def load_accounts():
    try:
        with open(ACCOUNTS_PATH, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, list) else []
    except Exception:
        return []


def save_accounts(items):
    tmp = ACCOUNTS_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(items, f, ensure_ascii=False, indent=2)
    os.replace(tmp, ACCOUNTS_PATH)


def load_presets():
    try:
        path = PRESETS_PATH if os.path.isfile(PRESETS_PATH) else os.path.join(SCRIPT_DIR, "default-presets.json")
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, list) else []
    except Exception:
        return []


def save_presets(items):
    tmp = PRESETS_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(items, f, ensure_ascii=False, indent=2)
    os.replace(tmp, PRESETS_PATH)


_NO_WINDOW = 0x08000000 if os.name == "nt" else 0
_STARTUPINFO = None
if os.name == "nt":
    _STARTUPINFO = subprocess.STARTUPINFO()
    _STARTUPINFO.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    _STARTUPINFO.wShowWindow = 0  # SW_HIDE


def _run(cmd, timeout=25):
    try:
        p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           stdin=subprocess.DEVNULL,
                           creationflags=_NO_WINDOW, startupinfo=_STARTUPINFO,
                           timeout=timeout)
        return p.returncode, p.stdout, p.stderr
    except Exception as e:
        return -1, b"", str(e).encode("utf-8", "ignore")


# --------------------------------------------------------------------------
# 路线工坊（fit-route-studio）：同目录下的兄弟项目，用 Node 跑，用来画路线并导出 FIT
# --------------------------------------------------------------------------

def _find_studio_dir():
    """路线工坊可以在「程序同目录」下（安装包布局）或「上一层」（源码仓库布局）。"""
    env = os.environ.get("KEEP_STUDIO_DIR")
    cands = [env] if env else []
    cands += [
        os.path.join(SCRIPT_DIR, "fit-route-studio"),
        os.path.join(SCRIPT_DIR, "..", "fit-route-studio"),
    ]
    for cand in cands:
        if cand and os.path.isfile(os.path.join(cand, "src", "server.js")):
            return os.path.abspath(cand)
    return os.path.abspath(cands[-1] if cands else os.path.join(SCRIPT_DIR, "fit-route-studio"))


STUDIO_DIR = _find_studio_dir()
STUDIO_PORTS = tuple(range(3000, 3011))
_STUDIO_PROC = None
_STUDIO_LOCK = threading.Lock()


def _node_exe():
    # 安装包里自带 node/node.exe，优先用它，这样用户机器不需要装 Node
    for cand in (
        os.path.join(SCRIPT_DIR, "node", "node.exe"),
        os.path.join(SCRIPT_DIR, "..", "node", "node.exe"),
    ):
        if os.path.isfile(cand):
            return cand
    found = shutil.which("node")
    if found:
        return found
    for cand in (
        r"C:\Program Files\nodejs\node.exe",
        r"C:\Program Files (x86)\nodejs\node.exe",
        os.path.expandvars(r"%LOCALAPPDATA%\Programs\nodejs\node.exe"),
    ):
        if cand and os.path.isfile(cand):
            return cand
    return None


def _studio_health(port, timeout=0.6):
    try:
        with urllib.request.urlopen("http://127.0.0.1:%d/api/health" % port, timeout=timeout) as f:
            data = json.loads(f.read(4096).decode("utf-8", "replace"))
            return (data.get("ok") is True and data.get("app") == "fit-route-studio"
                    and data.get("profileVersion") == 1)
    except Exception:
        return False


def studio_status():
    for port in STUDIO_PORTS:
        if _port_open(port) and _studio_health(port):
            return {"ok": True, "url": "http://127.0.0.1:%d/" % port, "port": port,
                    "dir": STUDIO_DIR, "exists": os.path.isdir(STUDIO_DIR),
                    "node": _node_exe()}
    return {"ok": False, "url": None, "port": None, "dir": STUDIO_DIR,
            "exists": os.path.isdir(STUDIO_DIR), "node": _node_exe()}


def start_studio():
    """没在跑就静默拉起 node src/server.js，最多等 12 秒。"""
    global _STUDIO_PROC
    st = studio_status()
    if st["ok"]:
        return st
    if not _STUDIO_LOCK.acquire(blocking=False):
        # 另一个请求（比如启动预热）正在拉，等它起来就行，别再开第二个 node
        for _ in range(60):
            time.sleep(0.25)
            st = studio_status()
            if st["ok"]:
                return st
        return {"ok": False, "error": "路线工坊正在启动，稍等一下再点一次"}
    try:
        st = studio_status()
        if st["ok"]:
            return st
        if not os.path.isdir(STUDIO_DIR):
            return {"ok": False, "error": "没找到路线工坊目录：%s（把 fit-route-studio 放在工具箱同一层，或设置 KEEP_STUDIO_DIR）" % STUDIO_DIR}
        node = _node_exe()
        if not node:
            return {"ok": False, "error": "找不到 node.exe，先装 Node.js 20 以上版本"}
        if not os.path.isfile(os.path.join(STUDIO_DIR, "src", "server.js")):
            return {"ok": False, "error": "路线工坊不完整：缺 src/server.js"}
        try:
            env = dict(os.environ)
            env["FIT_NO_BROWSER"] = "1"  # 页面由工具箱自己开
            _STUDIO_PROC = subprocess.Popen(
                [node, os.path.join(STUDIO_DIR, "src", "server.js")],
                cwd=STUDIO_DIR, env=env,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
                creationflags=_NO_WINDOW, startupinfo=_STARTUPINFO,
            )
        except Exception as e:
            return {"ok": False, "error": "启动失败：%s" % e}
        for _ in range(48):
            time.sleep(0.25)
            st = studio_status()
            if st["ok"]:
                return st
        return {"ok": False, "error": "启动超时：%s 下用 node src/server.js 手动跑一下看报错" % STUDIO_DIR}
    finally:
        _STUDIO_LOCK.release()



def token_info(tok):
    try:
        part = (tok or "").split(".")[1]
        part += "=" * (-len(part) % 4)
        fields = json.loads(base64.urlsafe_b64decode(part))
        return fields if isinstance(fields, dict) else {}
    except Exception:
        return {}


KEEP_MMKV = "/data/data/com.gotokeep.keep/files/mmkv"
KEEP_USER_INFO = KEEP_MMKV + "/user_info"
_TOKEN_RE = re.compile(r"eyJ[A-Za-z0-9_\-\.]{40,}")


def _brief(data, limit=140):
    try:
        s = data.decode("utf-8", "ignore") if isinstance(data, bytes) else str(data)
    except Exception:
        s = str(data)
    s = " ".join(s.split())
    return s[-limit:]


def _adb_on(adb, dev, args, timeout=25):
    return _run([adb, "-s", dev] + list(args), timeout=timeout)


def _adb_devices(adb):
    """先连本机能连上的模拟器 adb 端口，再列 devices。"""
    for port in _adb_ports():
        if not _port_open(port):
            continue
        _run([adb, "connect", "127.0.0.1:%d" % port], timeout=6)
    rc, out, err = _run([adb, "devices"], timeout=12)
    devs = []
    for line in out.decode("utf-8", "ignore").splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[1] == "device":
            devs.append(parts[0])
    return devs, err


def _ensure_root(adb, dev):
    """返回 (是否 root, 说明, 原本是否已 root)。

    MuMu 12 关掉「ROOT 权限」开关时 `adb root` 仍然可用；有些模拟器只带 su。
    """
    rc, out, _ = _adb_on(adb, dev, ["shell", "id"], timeout=8)
    if b"uid=0" in out:
        return True, "已是 root", True
    _adb_on(adb, dev, ["root"], timeout=20)
    deadline = time.time() + 8
    while time.time() < deadline:
        time.sleep(0.35)
        rc, out, _ = _adb_on(adb, dev, ["shell", "id"], timeout=6)
        if b"uid=0" in out:
            return True, "adb root 成功", False
    rc, out, _ = _adb_on(adb, dev, ["exec-out", "su", "-c", "id"], timeout=8)
    if b"uid=0" in out:
        return True, "su 可用", False
    return False, "adb root 失败", False


def _adb_read(adb, dev, path):
    """读模拟器里的一个文件，返回 (bytes, 失败原因)。

    依次尝试 exec-out cat、su -c cat、拷到 /sdcard/Download 再 pull。
    exec-out 不经过 pty，不会混进 CRLF；pull 前先删旧文件，避免把 0 字节当成功。
    """
    why = []
    rc, out, err = _adb_on(adb, dev, ["exec-out", "cat", path], timeout=25)
    if rc == 0 and out:
        return out, ""
    why.append("cat " + (_brief(err or out) or "空文件"))

    rc, out, err = _adb_on(adb, dev, ["exec-out", "su", "-c", "cat " + path], timeout=25)
    if rc == 0 and out:
        return out, ""
    why.append("su " + (_brief(err or out) or "失败"))

    remote = "/sdcard/Download/_keep_ui_%d.bin" % os.getpid()
    tmp = os.path.join(tempfile.gettempdir(), "_keep_ui_%d.bin" % os.getpid())
    _adb_on(adb, dev, ["shell", "rm", "-f", remote], timeout=8)
    rc, out, err = _adb_on(adb, dev, ["shell", "cp", path, remote], timeout=20)
    if rc != 0:
        _adb_on(adb, dev, ["shell", "cat %s > %s" % (path, remote)], timeout=20)
    try:
        if os.path.exists(tmp):
            os.remove(tmp)
    except OSError:
        pass
    rc, out, err = _adb_on(adb, dev, ["pull", remote, tmp], timeout=30)
    data = b""
    if os.path.exists(tmp):
        try:
            with open(tmp, "rb") as f:
                data = f.read()
        except OSError:
            data = b""
        try:
            os.remove(tmp)
        except OSError:
            pass
    _adb_on(adb, dev, ["shell", "rm", "-f", remote], timeout=8)
    if data:
        return data, ""
    why.append("pull " + (_brief(err or out) or "空文件"))
    return b"", "；".join([w for w in why if w])


def _adb_list(adb, dev, path, limit=60):
    rc, out, err = _adb_on(adb, dev, ["shell", "ls", "-1", path], timeout=10)
    if rc != 0:
        return []
    names = []
    for line in out.decode("utf-8", "ignore").splitlines():
        n = line.strip()
        if not n or n.startswith("ls:") or len(n) > 120:
            continue
        names.append(n)
        if len(names) >= limit:
            break
    return names


def _token_candidates(raw):
    """从文件内容里挑 JWT，按过期时间从新到旧排。"""
    now = time.time()
    out = []
    for tok in _TOKEN_RE.findall(raw.decode("utf-8", "ignore")):
        info = token_info(tok)
        if not (info.get("username") or info.get("_id")):
            continue
        try:
            exp = int(info.get("exp") or 0)
        except (TypeError, ValueError):
            exp = 0
        score = exp if exp > now else exp // 2
        out.append((score, tok, info))
    out.sort(key=lambda x: x[0], reverse=True)
    return out


def fetch_token_from_adb():
    """从模拟器里读出 Keep 已登录的 token（需要 adb root 或 su）。"""
    adb = _adb_exe()
    if not os.path.isfile(adb) and not shutil.which(adb):
        return {"ok": False, "error": (
            "没找到 adb.exe。请先安装 MuMu / 雷电 / 夜神模拟器；"
            "如果模拟器装在自定义目录，设置环境变量 KEEP_ADB 指向它的 adb.exe，"
            "再重开工具箱。")}
    devs, derr = _adb_devices(adb)
    if not devs:
        msg = "没连上模拟器（adb：%s）" % adb
        if derr:
            msg += "。%s" % _brief(derr, 100)
        msg += "。请先打开 MuMu / 雷电，等它进到桌面，并在 Keep 里登录后重试。"
        return {"ok": False, "error": msg}

    last = ""
    for dev in devs:
        root_ok, root_note, was_root = _ensure_root(adb, dev)
        raw, why = _adb_read(adb, dev, KEEP_USER_INFO)
        found = _token_candidates(raw) if raw else []
        source = KEEP_USER_INFO
        if not found:
            # Keep 换过存储位置/文件名时，扫一遍 mmkv 目录（跳过 .crc）
            for n in _adb_list(adb, dev, KEEP_MMKV):
                if n.endswith(".crc") or n.startswith("."):
                    continue
                data, _ = _adb_read(adb, dev, KEEP_MMKV + "/" + n)
                toks = _token_candidates(data) if data else []
                if toks:
                    found = toks
                    source = KEEP_MMKV + "/" + n
                    break
        if found:
            _, tok, info = found[0]
            if root_ok and not was_root:
                _run([adb, "-s", dev, "unroot"], timeout=10)
            return {"ok": True, "token": tok,
                    "name": info.get("username") or info.get("nickname") or "Keep 账号",
                    "device": dev, "exp": info.get("exp"), "uid": info.get("_id"),
                    "adb": adb, "root": root_note, "source": source}

        if root_ok and not was_root:
            _run([adb, "-s", dev, "unroot"], timeout=10)
        if not root_ok:
            last = ("连上了 %s，但读不到 Keep 数据（%s）。"
                    "MuMu：设置中心 → 其他 → 开启 ROOT 权限；"
                    "雷电：设置 → 其他设置 → 开启 root 权限。"
                    "改完重启模拟器再试。" % (dev, root_note))
        elif raw:
            last = ("已连上 %s，也读到了 Keep 数据，但里面没有已登录的 token。"
                    "请先在模拟器里打开 Keep 完成登录，再点一次。" % dev)
        else:
            last = ("连上了 %s，但读不到 %s（%s）。"
                    "请确认模拟器已 root、Keep 已登录后重试。"
                    % (dev, KEEP_USER_INFO, why))
    return {"ok": False, "error": last or "没拿到 token"}


# ---------------------------------------------------------------- 心率/分段合成

def synth_heart_rate(avg, maxhr, duration):
    avg = workout.checked(avg, "平均心率", 1, 254)
    maxhr = workout.checked(maxhr if maxhr is not None else avg, "最大心率", avg, 254)
    duration = workout.checked(duration, "时长（秒）", 1, 604800, integer=True)
    n = min(duration + 1, max(8, min(400, int(duration / 6.0))))
    step = duration / float(n - 1)
    pts = []
    for i in range(n):
        frac = i / float(n - 1) if n > 1 else 0.0
        if frac < 0.10:
            v = avg * (0.60 + 0.40 * frac / 0.10)
        elif frac > 0.90:
            v = avg + (maxhr - avg) * (frac - 0.90) / 0.10
        else:
            v = avg + (maxhr - avg) * 0.18 * math.sin((frac - 0.10) / 0.80 * math.pi * 2)
        t = int(round(i * step))
        pts.append([t, max(1, round(v))])
    # 只调中段，首尾坡道保留 → 最大值正好等于 maxhr，平均值贴近目标
    pts[-1][1] = int(round(maxhr))
    mid = pts[1:-1]
    for _ in range(6):
        if not mid:
            break
        total = workout.Curve(pts).area(duration) / duration
        delta = int(round(avg - total))
        if delta == 0:
            break
        for p in mid:
            p[1] = max(1, min(round(maxhr), p[1] + delta))
    return workout.heart_payload(pts, duration)


def synth_cross_km(distance_m, duration_s, cadence, region, laps=None, calorie=None, *, fit_points=None):
    """生成跨公里分段（Keep 的 crossKmPoints）。

    laps 留空 → 按每整公里切分，最后一段是剩下的一小截（和 Keep 原生记录一样）；
    laps 填数字 → 均分成这么多段。FIT 按实际过线时间切分；
    克隆时重设距离，仍使用旧版按距离加权的分配方式。
    """
    dist = float(distance_m or 0)
    dur = float(duration_s or 0)
    if dist <= 0 or dur <= 0:
        return None
    workout.checked(dist, "距离（米）", 0, 10_000_000)
    km = dist / 1000.0
    region = region if isinstance(region, dict) else {}
    lat = region.get("startLatitude", region.get("latitude"))
    lon = region.get("startLongitude", region.get("longitude"))
    if laps not in (None, ""):
        n = workout.checked(laps, "分段数量", 1, 10_000, integer=True)
        bounds = [km * (i + 1) / float(n) for i in range(n)]
    else:
        full = int(math.floor(km + 1e-9))
        bounds = [float(i + 1) for i in range(full)]
        tail = km - full
        if not bounds:
            bounds = [km]
        elif tail > 0.005:
            bounds.append(km)
        else:
            bounds[-1] = km
        bounds = [min(b, km) for b in bounds]
    seg_km_list = []
    prev = 0.0
    for b in bounds:
        seg_km_list.append(max(b - prev, 0.0))
        prev = b
    if fit_points is not None:
        times = workout.fit_split_times(fit_points, dist, dur, bounds)
    else:
        weights = [sk * (1 + 0.012 * math.sin((i + 1) * 1.7))
                   for i, sk in enumerate(seg_km_list)]
        if len(weights) > 2 and seg_km_list[-1] < 0.5:
            weights[-1] *= 0.96
        total = sum(weights)
        times = []
        cumulative = 0
        for weight in weights:
            cumulative += weight
            times.append(dur * cumulative / total)
    times[-1] = dur
    cal_total = 0.0
    if calorie not in (None, ""):
        try:
            cal_total = float(calorie)
        except (TypeError, ValueError):
            cal_total = 0.0
    out = []
    d_acc = 0.0
    t_acc = 0.0
    steps_acc = 0.0
    cal_acc = 0
    for i, sk in enumerate(seg_km_list):
        if sk <= 0:
            continue
        d_acc += sk
        seg_dur = times[i] - t_acc
        t_acc = times[i]
        # 卡路里按累计时间取整，保证各段加起来正好等于总数
        cal_now = int(round(cal_total * min(t_acc / dur, 1.0))) if cal_total else 0
        seg_cal = max(0, cal_now - cal_acc)
        cal_acc = cal_now
        steps = (float(cadence) * seg_dur / 60.0) if cadence else None
        if steps:
            steps_acc += steps
        out.append({
            "id": None,
            "kmPace": int(round(seg_dur / sk)) if sk else 0,
            "kmNO": i + 1,
            "latitude": lat, "longitude": lon,
            "timestamp": int(round(t_acc * 1000)),
            "totalDistance": round(min(d_acc, km) * 1000, 1),
            "totalDuration": round(t_acc, 1),
            "totalSteps": round(steps_acc, 1) if cadence else None,
            "averagePointsNum": 0.0, "averageAccuracyRadius": 0.0,
            "totalCalories": seg_cal,
            "averageHeartRate": 0,
        })
    if not out:
        return None
    out[-1]["totalDistance"] = round(km * 1000, 1)
    out[-1]["totalDuration"] = round(dur, 1)
    if cadence:
        out[-1]["totalSteps"] = round(float(cadence) * dur / 60.0, 1)
    return out


def apply_clone_fields(draft, model, fields):
    """只动确实改过的字段。回填的均值不应让原始传感器曲线被重新合成。"""
    f = {} if fields is None else fields
    if not isinstance(f, dict):
        raise ValueError("运动参数格式错误")
    profile = f.get("profile", {})
    if not isinstance(profile, dict) or set(profile) - {"hr", "alt"}:
        raise ValueError("曲线参数格式错误")

    def has(key):
        return f.get(key) not in ("", None)

    def changed(key, source):
        return has(key) and (source is None or float(f[key]) != float(source))

    out = dict(draft)
    old_dur = int(draft.get("duration") or 0)
    dur = workout.checked(f["duration"] if has("duration") else old_dur,
                          "时长（秒）", 1, 604800, integer=True)
    duration_changed = dur != old_dur
    old_distance = float(draft.get("distance") or 0)
    dist = (workout.checked(f["distance"], "距离（米）", 0.01, 10_000_000)
            if has("distance") else old_distance)
    distance_changed = not math.isclose(dist, old_distance, abs_tol=1e-6)
    if changed("startTime", draft.get("startTime")) or duration_changed:
        start = workout.checked(f["startTime"] if has("startTime") else draft.get("startTime"),
                                "开始时间", 1, 253402300799999, integer=True)
        out.update(startTime=start, endTime=start + dur * 1000, duration=dur)
    if distance_changed or duration_changed:
        out.update(distance=round(dist, 2), averagePace=round(dur * 1000 / dist) if dist else 0,
                   averageSpeed=round(dist * 3.6 / dur, 2))

    if changed("feel", out.get("feel")):
        feel = workout.checked(f["feel"], "感受", -1, 30, integer=True)
        if feel == 0:
            raise ValueError("感受请填 1 到 30，或用 -1 表示未填写")
        out["feel"] = feel
    if changed("trainingLoad", workout.load_value(draft)):
        load = workout.checked(f["trainingLoad"], "运动负载", 0, 32767)
        for key in workout.LOAD_KEYS:
            if key == "trainingLoad" or key in out:
                out[key] = load
    calorie_changed = changed("calorie", out.get("calorie"))
    if calorie_changed:
        out["calorie"] = round(workout.checked(f["calorie"], "卡路里", 0, 1_000_000))
    cadence_changed = changed("cadence", out.get("averageStepFrequency"))
    if cadence_changed:
        out["averageStepFrequency"] = workout.checked(f["cadence"], "步频", 0, 1000)
    cadence = out.get("averageStepFrequency")
    if cadence is not None and (cadence_changed or duration_changed):
        out["totalSteps"] = round(float(cadence) * dur / 60)

    rebuild = has("laps") or duration_changed or distance_changed
    hr = alt = new_heart = None
    source_hr = draft.get("heartRate")
    source_hr = source_hr if isinstance(source_hr, dict) else {}
    if "hr" in profile:
        hr = workout.custom_samples(profile["hr"], "hr", dur)
    elif (changed("hrAvg", source_hr.get("averageHeartRate")) or
          changed("hrMax", source_hr.get("maxHeartRate"))):
        avg = f["hrAvg"] if has("hrAvg") else source_hr.get("averageHeartRate")
        peak = f["hrMax"] if has("hrMax") else source_hr.get("maxHeartRate")
        if avg is None and peak is not None:
            avg = max(1, round(float(peak) * 0.85))
        new_heart = synth_heart_rate(avg, peak, dur)
        hr = workout.source_samples({"heartRate": new_heart, "duration": dur}, "hr")
    elif rebuild:
        hr = workout.source_samples(draft, "hr")
        if duration_changed:
            hr = workout.rescale(hr, old_dur, dur, "hr")
    if hr and (new_heart or "hr" in profile or duration_changed):
        out["heartRate"] = {**source_hr, **(new_heart or workout.heart_payload(hr, dur))}
        if "wearableDevices" in source_hr:
            out["heartRate"]["wearableDevices"] = source_hr["wearableDevices"]

    if "alt" in profile:
        alt = workout.custom_samples(profile["alt"], "alt", dur)
    elif rebuild:
        alt = workout.source_samples(draft, "alt")
        if duration_changed:
            alt = workout.rescale(alt, old_dur, dur, "alt")
    if alt and ("alt" in profile or duration_changed):
        workout.set_altitude(out, alt)

    splits = draft.get("crossKmPoints")
    if rebuild or ((hr or alt) and not splits):
        splits = synth_cross_km(dist, dur, cadence, out.get("region"), f.get("laps"), out.get("calorie"))
    if splits and (rebuild or hr or alt or cadence_changed or calorie_changed):
        out["crossKmPoints"] = workout.update_splits(
            splits, dur, hr, alt, cadence=float(cadence) if cadence_changed else None,
            calorie=out.get("calorie") if calorie_changed else None)
    return out


def upload_record(token, draft):
    """只提交明确的跑步草稿。写入不自动重试，避免网络中断造成重复提交。"""
    token = normalize_token(token)
    if not isinstance(draft, dict) or draft.get("trainingType") != "running":
        raise ValueError("请先导入 FIT 或读取跑步记录")
    if not all(type(draft.get(k)) in (int, float) and math.isfinite(draft[k]) and draft[k] > 0
               for k in ("startTime", "duration", "distance")):
        raise ValueError("请检查开始时间、时长和距离")
    status, body = call_keep(token, "POST", "/pd/v5/sportlog", draft)
    try:
        result = json.loads(body)
    except (TypeError, ValueError):
        result = None
    result = result if isinstance(result, dict) else {}
    data = result.get("data") if isinstance(result.get("data"), dict) else {}
    log_id = str(data.get("logId") or result.get("logId") or "")
    confirmed = result.get("ok") is True or result.get("success") is True or bool(log_id)
    ok = (status == 200 and confirmed
          and result.get("ok") is not False and result.get("success") is not False
          and str(result.get("errorCode") or 0) == "0" and not result.get("error")
          and str(result.get("code") or 0) in ("0", "200") and "EXISTED" not in body
          and (data.get("uploadStatus") or result.get("uploadStatus")) not in ("FAIL", "FAILED", "ERROR"))
    log_request("POST", "/pd/v5/sportlog", status, "ok" if ok else "unconfirmed")
    return dict(ok=ok, status=status, logId=log_id if ok else "",
                explain=("记录 ID " + log_id if log_id else "请在 Keep 中刷新记录。")
                if ok else explain_text(status, body))


def record_summary(model):
    """按用户要求复查 Keep 实际返回的指标。分段海拔与完整时间序列分开标注。"""
    points = workout.source_samples(model, "alt")
    has_series = any(model.get(k) for k in workout.ALT_KEYS)
    hr = workout.source_samples(model, "hr")
    heart_rate = model.get("heartRate")
    return {
        "heartPoints": len(hr),
        "heartAverage": heart_rate.get("averageHeartRate") if isinstance(heart_rate, dict) else None,
        "altitudePoints": len(points),
        "splitOnly": bool(points) and not has_series,
        "feel": model.get("feel"),
        "trainingLoad": workout.load_value(model),
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # 安静一点
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        data = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _is_local(self):
        host = self.headers.get("Host", "").lower()
        port = self.server.server_port
        origin = self.headers.get("Origin")
        return (host in (f"127.0.0.1:{port}", f"localhost:{port}")
                and (origin is None or origin == "http://" + host))

    def do_GET(self):
        if not self._is_local():
            self._send(403, '{"error":"local only"}')
            return
        route = self.path.split("?")[0]
        if route in ("/", "/index.html"):
            self._send(200, render_page(), "text/html; charset=utf-8")
        elif route.startswith("/") and route[1:] in UI_FILES:
            name = route[1:]
            folder = UI_DIR
            if name == "records.js":
                folder = SCRIPT_DIR
            if name.startswith("profile-editor.") and not os.path.isfile(os.path.join(UI_DIR, name)):
                folder = os.path.join(STUDIO_DIR, "public")
            try:
                with open(os.path.join(folder, name), "rb") as f:
                    kind = "text/css" if name.endswith(".css") else "text/javascript"
                    self._send(200, f.read(), kind + "; charset=utf-8")
            except FileNotFoundError:
                self._send(404, "not found", "text/plain")
        elif route == "/shutdown":
            self._send(200, json.dumps({"ok": True, "bye": True}))
            threading.Timer(0.25, lambda: SRV and SRV.shutdown()).start()
        elif self.path == "/api/tokens":
            items = []
            for a in load_accounts():
                info = token_info(a.get("token") or "")
                items.append({"name": a.get("name"), "token": a.get("token"),
                              "uid": a.get("uid") or info.get("_id"),
                              "exp": a.get("exp") or info.get("exp")})
            self._send(200, json.dumps({"ok": True, "accounts": items}, ensure_ascii=False))
        elif self.path == "/api/presets":
            self._send(200, json.dumps({"ok": True, "presets": load_presets()}, ensure_ascii=False))
        elif route == "/api/autostart":
            self._send(200, json.dumps(dict(autostart_state(), ok=True), ensure_ascii=False))
        elif self.path.split("?")[0] == "/api/studio/status":
            self._send(200, json.dumps(studio_status(), ensure_ascii=False))
        elif self.path == "/health":
            self._send(200, json.dumps({"ok": True, "fitdecode": fitdecode is not None,
                                        "version": APP_VERSION, "dataDir": DATA_DIR,
                                        "port": PORT, "autostart": autostart_state()},
                                       ensure_ascii=False))
        elif self.path.split("?")[0] in ("/keep.ico", "/favicon.ico"):
            for d in (SCRIPT_DIR, DATA_DIR):
                try:
                    with open(os.path.join(d, "keep.ico"), "rb") as f:
                        self._send(200, f.read(), "image/x-icon")
                    return
                except OSError:
                    continue
            self._send(404, b"", "text/plain; charset=utf-8")
        else:
            self._send(404, json.dumps({"error": "not found"}))

    def _reply(self, **result):
        self._send(200, json.dumps(result, ensure_ascii=False, allow_nan=False))

    def _do_clone(self, payload):
        token = normalize_token(payload.get("token"))
        model = read_record(token, payload.get("logId"), call_keep)
        draft = build_clone_payload(model, int(payload.get("shiftSec") or 0))
        draft = apply_clone_fields(draft, model, payload.get("fields"))
        geo = draft.get("geoPoints") or ""
        out = dict(draft=draft, profile=profile_preview(draft), hasMap=bool(geo), geoLen=len(geo))
        if payload.get("write") is True:
            out.update(upload_record(token, draft))
        self._reply(**out)

    def _do_import(self, payload):
        """半自动导入：mode=prepare 推到手机并打开选择器；mode=finish 等记录出现。"""
        try:
            import keep_import
        except Exception as e:
            self._send(200, json.dumps({"error": "keep_import.py 加载失败: %s" % e}, ensure_ascii=False))
            return
        mode = (payload.get("mode") or "prepare").strip()
        token = normalize_token(payload.get("token"))
        start_ms = payload.get("startTime") or None
        if mode == "finish":
            try:
                ok, msg, rec = keep_import.finish(token, start_ms,
                                                  timeout=int(payload.get("timeout") or 300))
            except Exception as e:
                ok, msg, rec = False, "%s: %s" % (type(e).__name__, e), None
            log_request("POST", "/api/import/finish", 200 if ok else 500, "ok" if ok else "failed")
            self._send(200, json.dumps({"ok": ok, "msg": msg, "record": rec}, ensure_ascii=False))
            return

        name = (payload.get("name") or "keep.fit").strip()
        b64 = payload.get("b64") or ""
        if not b64:
            self._send(200, json.dumps({"error": "没收到文件内容"}, ensure_ascii=False))
            return
        try:
            raw = base64.b64decode(b64)
        except Exception as e:
            self._send(200, json.dumps({"error": "文件解码失败: %s" % e}, ensure_ascii=False))
            return
        safe = re.sub(r"[^\w.\-]", "_", name) or "keep.fit"
        if not safe.lower().endswith((".fit", ".tcx", ".zip")):
            safe += ".fit"
        try:
            with tempfile.NamedTemporaryFile(prefix="keep_", suffix=".fit", delete=False) as f:
                tmp = f.name
                f.write(raw)
        except Exception as e:
            self._send(200, json.dumps({"error": "写临时文件失败: %s" % e}, ensure_ascii=False))
            return
        try:
            ok, msg = keep_import.prepare(tmp, safe, open_picker=not payload.get("manual"))
        except Exception as e:
            ok, msg = False, "%s: %s" % (type(e).__name__, e)
        finally:
            try:
                os.remove(tmp)
            except Exception:
                pass
        log_request("POST", "/api/import/prepare", 200 if ok else 500, "ok" if ok else "failed")
        self._send(200, json.dumps({"ok": ok, "msg": msg, "fileName": safe}, ensure_ascii=False))

    def do_POST(self):
        if not self._is_local():
            self._send(403, '{"error":"local only"}')
            return
        try:
            if self.headers.get_content_type() != "application/json":
                self._send(415, json.dumps({"error": "请使用 JSON"}))
                return
            n = int(self.headers.get("Content-Length") or 0)
            if n < 0 or n > 64 * 1024 * 1024:
                self._send(413, json.dumps({"error": "请求过大，请拆分运动文件"}))
                return
            payload = json.loads(self.rfile.read(n) or b"{}")
            if not isinstance(payload, dict):
                raise ValueError("需要 JSON 对象")
        except Exception as e:
            self._send(400, json.dumps({"error": f"bad request: {e}"}))
            return

        try:
            if self.path == "/api/parse":
                raw = base64.b64decode(payload.get("b64") or "")
                parsed = parse_fit(raw)
                draft = build_payload_guess(parsed)
                self._reply(parsed={k: v for k, v in parsed.items() if k != "points"},
                            draft=draft, profile=profile_preview(draft))
            elif self.path == "/api/records":
                self._reply(ok=True, records=read_records(payload.get("token"), call_keep))
            elif self.path == "/api/record":
                record = read_record(payload.get("token"), payload.get("logId"), call_keep)
                self._reply(ok=True, hasMap=bool(record.get("geoPoints")))
            elif self.path == "/api/record/summary":
                record = read_record(payload.get("token"), payload.get("logId"), call_keep)
                self._reply(ok=True, summary=record_summary(record))
            elif self.path == "/api/write":
                self._reply(**upload_record(payload.get("token"), payload.get("draft")))
            elif self.path == "/api/clone":
                self._do_clone(payload)
            elif self.path == "/api/import":
                self._do_import(payload)
            elif self.path == "/api/tokens/save":
                name = (payload.get("name") or "").strip() or "未命名账号"
                tok = normalize_token(payload.get("token"))
                if not tok.startswith("eyJ"):
                    self._send(200, json.dumps({"error": "token 看着不对（应以 eyJ 开头）"}, ensure_ascii=False))
                    return
                with DATA_LOCK:
                    items = [a for a in load_accounts() if a.get("name") != name]
                    info = token_info(tok)
                    items.append({"name": name, "token": tok, "uid": info.get("_id"),
                                  "exp": info.get("exp"), "savedAt": int(time.time())})
                    save_accounts(items)
                self._send(200, json.dumps({"ok": True, "name": name}, ensure_ascii=False))
            elif self.path == "/api/tokens/delete":
                name = (payload.get("name") or "").strip()
                with DATA_LOCK:
                    save_accounts([a for a in load_accounts() if a.get("name") != name])
                self._send(200, json.dumps({"ok": True}, ensure_ascii=False))
            elif self.path == "/api/token/fetch":
                r = fetch_token_from_adb()
                if r.get("ok"):
                    try:
                        open(os.path.join(DATA_DIR, "token.txt"), "w", encoding="utf-8").write(r["token"] + "\n")
                    except Exception:
                        pass
                self._send(200, json.dumps(r, ensure_ascii=False))
            elif self.path == "/api/studio/start":
                self._send(200, json.dumps(start_studio(), ensure_ascii=False))
            elif self.path == "/api/presets/save":
                name = (payload.get("name") or "").strip() or "未命名预设"
                data = payload.get("data") or {}
                with DATA_LOCK:
                    items = [p for p in load_presets() if p.get("name") != name]
                    items.append({"name": name, "data": data, "savedAt": int(time.time())})
                    save_presets(items)
                self._send(200, json.dumps({"ok": True, "name": name}, ensure_ascii=False))
            elif self.path == "/api/presets/delete":
                name = (payload.get("name") or "").strip()
                with DATA_LOCK:
                    save_presets([p for p in load_presets() if p.get("name") != name])
                self._send(200, json.dumps({"ok": True}, ensure_ascii=False))
            elif self.path == "/api/autostart":
                ok, msg = set_autostart(bool(payload.get("enabled")))
                self._send(200, json.dumps({"ok": ok, "message": msg,
                                            "state": autostart_state()}, ensure_ascii=False))
            elif self.path == "/api/payload/apply":
                draft = payload.get("draft") or {}
                if not isinstance(draft, dict) or not draft:
                    self._send(200, json.dumps({"error": "草稿是空的，先解析文件或读入草稿"}, ensure_ascii=False))
                    return
                out = apply_clone_fields(draft, {}, payload.get("fields") or {})
                self._reply(ok=True, draft=out, profile=profile_preview(out))
            else:
                self._send(404, json.dumps({"error": "not found"}))
        except ValueError as e:
            self._reply(error=str(e))
        except Exception as e:
            self._reply(error=f"{type(e).__name__}: {e}")


def _say(msg):
    """pythonw 下没有 stdout，打印不能炸。"""
    try:
        if sys.stdout:
            sys.stdout.write(str(msg) + "\n")
            sys.stdout.flush()
    except Exception:
        pass


def _port_in_use():
    import socket
    s = socket.socket()
    s.settimeout(0.4)
    try:
        return s.connect_ex((HOST, PORT)) == 0
    finally:
        s.close()


def _studio_prewarm():
    """后台预热：开机/启动时就把路线工坊拉起来，点按钮时是秒开。"""
    try:
        st = studio_status()
        if st.get("ok"):
            return
        if not os.path.isdir(STUDIO_DIR) or not _node_exe():
            return
        start_studio()
    except Exception:
        pass


def _browser_exe():
    """找一个 Chromium 内核浏览器（Edge 是 Win10/11 自带的），用 --app 打开。"""
    cand = os.environ.get("KEEP_TOOLBOX_BROWSER_EXE")
    if cand and os.path.isfile(cand):
        return cand
    pf = os.environ.get("ProgramFiles", r"C:\Program Files")
    pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
    lad = os.environ.get("LOCALAPPDATA", "")
    cands = []
    for base in (pf86, pf, lad):
        cands.append(os.path.join(base, r"Microsoft\Edge\Application\msedge.exe"))
        cands.append(os.path.join(base, r"Google\Chrome\Application\chrome.exe"))
    for c in cands:
        if os.path.isfile(c):
            return c
    return None



def _ui_window_count():
    """数一下桌面上标题正好是「Keep 工具箱」的窗口（浏览器标签页标题更长，不算）。"""
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        hits = [0]
        proto = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        wanted = set([APP_NAME, "Keep 工具箱"])

        def _cb(hwnd, _lparam):
            if not user32.IsWindowVisible(hwnd):
                return True
            n = user32.GetWindowTextLengthW(hwnd)
            if n <= 0:
                return True
            buf = ctypes.create_unicode_buffer(n + 1)
            user32.GetWindowTextW(hwnd, buf, n + 1)
            if (buf.value or "").strip() in wanted:
                hits[0] += 1
            return True

        user32.EnumWindows(proto(_cb), 0)
        return hits[0]
    except Exception:
        return 0


def _spawn_app_window(exe, url):
    """用 Chromium 的 --app 模式开一个无地址栏的独立窗口。"""
    # 不要传 _STARTUPINFO：里面的 SW_HIDE 会把浏览器窗口藏起来
    subprocess.Popen(
        [exe, "--app=" + url, "--window-size=1180,900",
         "--user-data-dir=" + os.path.join(DATA_DIR, "ui-profile"),
         "--no-first-run", "--no-default-browser-check"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
    )
    return True


def _open_app_window(url):
    """开独立窗口；成功返回 True（调用方就不要再开标签页了）。"""
    exe = _browser_exe()
    if not exe:
        return False
    try:
        import ctypes  # noqa: F401  （数窗口要用它）
        can_count = True
    except Exception:
        can_count = False
    if not can_count:
        # 判断不了窗口是否出现时，宁可只开一次窗口，也不要再补一个标签页
        try:
            return _spawn_app_window(exe, url)
        except Exception:
            return False
    for _attempt in range(2):
        before = _ui_window_count()
        try:
            _spawn_app_window(exe, url)
        except Exception:
            return False
        for _ in range(24):          # 每次最多等 6 秒
            time.sleep(0.25)
            if _ui_window_count() > before:
                return True
    return False


def open_ui(url):
    """默认用 --app 模式打开：没有地址栏和标签页，看起来就是一个独立软件窗口。
    只有独立窗口确实起不来时，才退回普通浏览器标签页——避免一次弹两个。"""
    if os.environ.get("KEEP_TOOLBOX_UI", "app").lower() != "tab":
        try:
            if _open_app_window(url):
                return
        except Exception:
            pass
    try:
        webbrowser.open(url)
    except Exception:
        pass


def main():
    global SRV
    url = f"http://{HOST}:{PORT}/"
    if _port_in_use():
        # 已经有一个在跑了，直接把界面打开即可，不再起第二个
        open_ui(url)
        return
    # 开机自启项对账：原来登记过就修成「当前安装目录 + //B」，没登记过不会自作主张加。
    maintain_autostart()
    if fitdecode is None:
        _say("[!] 未找到 fitdecode：pip install fitdecode（安装包版自带，正常不会出现）")
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    SRV = srv
    _say(f"Keep 工具箱已启动：{url}")
    _say("关闭这个窗口即可停止。")
    if os.environ.get("KEEP_TOOL_NO_BROWSER") != "1":
        threading.Timer(0.8, lambda: open_ui(url)).start()
    # 一启动就把路线工坊预热起来，用户点「打开路线工坊」时不用再等 Node 起来。
    if os.environ.get("KEEP_STUDIO_PREWARM") != "0":
        threading.Thread(target=_studio_prewarm, name="studio-prewarm", daemon=True).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
