#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Keep 工具箱（本地网页界面）

- 读取 .fit 文件并解析成 Keep 字段
- 用你自己的 Keep token 把记录写进 Keep，来源显示为 Keep App
- 所有请求只走 127.0.0.1，token 不落盘
"""

import base64
import gzip
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
import urllib.error
import urllib.request
from datetime import timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APP_NAME = "Keep 工具箱"
APP_VERSION = "1.3.0"
HOST = "127.0.0.1"
PORT = int(os.environ.get("KEEP_TOOL_PORT", "8791"))
KEEP_BASE = "https://api.gotokeep.com"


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


def log_request(method, path, status, body):
    """把每次真正发往 Keep 的请求记一行，方便事后对账。"""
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
    """把 Keep 的返回翻成一句人话（与页面里的 explain() 一致）。"""
    t = body or ""
    if "EXISTED" in t:
        return ("⚠️ 这条记录已经存在了（Keep 按「开始时间」去重，同一开始时间不会重复创建、也不会覆盖）。\n\n" + t)
    if status == 401 or "100010" in t:
        return "✗ token 失效了（账号已退出），重新抓一个 token。\n\n" + t
    if "404409" in t:
        return "✗ 缺少 vendor（来源字段）。\n\n" + t
    return t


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
                records.append(vals)
            elif name == "file_id":
                file_id = vals
            elif name == "device_info" and not device:
                device = vals

    points = []
    for r in records:
        lat = _semicircles(r.get("position_lat"))
        lon = _semicircles(r.get("position_long"))
        pts = {
            "t": _iso(r.get("timestamp")),
            "lat": lat,
            "lon": lon,
            "hr": r.get("heart_rate"),
            "speed": r.get("enhanced_speed") or r.get("speed"),
            "cad": r.get("cadence") or r.get("enhanced_speed") and None,
            "dist": r.get("distance"),
            "alt": r.get("enhanced_altitude") or r.get("altitude"),
        }
        # 有坐标或有心率的点才有意义
        if lat is not None or pts["hr"] is not None or pts["dist"] is not None:
            points.append(pts)

    start = session.get("start_time")
    elapsed = session.get("total_elapsed_time") or session.get("total_timer_time")
    dist = session.get("total_distance")

    summary = {
        "sport": session.get("sport"),
        "subSport": session.get("sub_sport"),
        "startTimeUtc": _iso(start),
        "startEpochMs": int(start.replace(tzinfo=timezone.utc).timestamp() * 1000) if start else None,
        "elapsedSec": round(elapsed, 3) if elapsed else None,
        "distanceM": round(dist, 2) if dist else None,
        "calories": session.get("total_calories"),
        "avgHr": session.get("avg_heart_rate"),
        "maxHr": session.get("max_heart_rate"),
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
    payload = {
        "trainingType": "running",
        "dataType": "outdoorRunning",
        "startTime": start,
        "endTime": int(start + dur_s * 1000) if start else None,
        "duration": dur_s,
        "distance": round(dist) if dist else None,
        "calorie": p.get("calories"),
        "averagePace": pace_sec_per_km(dist, dur_s),
        "averageSpeed": round(dist / dur_s, 2) if (dist and dur_s) else None,
        "totalSteps": p.get("steps"),
        "timezone": "Asia/Shanghai",
        "status": 20,
        "feel": -1,
        "skinId": "",
        "specialDistancePoints": [],
        "hasSurpriseEvent": True,
        "constantVersion": "130.41",
        "vendor": {"source": "keep", "genre": "App", "deviceModel": "Keep"},
    }
    return {k: v for k, v in payload.items() if v is not None}


def build_clone_payload(model, shift_sec=0):
    """把一条已有记录（/pd/v3/runninglog/{id} 的返回）克隆成新的 Keep App 记录。

    关键点：geoPoints 是 Keep 自己的不透明二进制（加密/压缩过），FIT 里推不出来，
    但直接从已有记录原样搬过来，服务端就能画出地图 —— 这是目前唯一能带地图的路子。
    """
    if not isinstance(model, dict) or not model:
        raise ValueError("源记录为空或读取失败（检查 logId 和 token）")
    st = int(model.get("startTime") or 0)
    dur = int(round(model.get("duration") or 0))
    end = int(model.get("endTime") or (st + dur * 1000))
    if shift_sec:
        st += int(shift_sec) * 1000
        end += int(shift_sec) * 1000
    p = {
        "trainingType": "running",
        "dataType": model.get("dataType") or "outdoorRunning",
        "startTime": st,
        "endTime": end,
        "duration": dur,
        "distance": model.get("distance"),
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


# ---------------------------------------------------------------- HTTP 代理

ALLOWED_PREFIX = ("/pd/", "/account/", "/v1.1/")


def _decode(raw: bytes) -> str:
    """Keep 有些响应是 GBK，先按 UTF-8 严格解，失败再回退 GBK。"""
    for enc in ("utf-8", "gbk", "gb18030"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "replace")


def call_keep(token, method, path, body_obj):
    if not path.startswith(ALLOWED_PREFIX):
        raise ValueError("只允许 /pd/ /account/ /v1.1/ 开头的路径")
    url = KEEP_BASE + path
    data = None
    if body_obj is not None:
        data = json.dumps(body_obj, ensure_ascii=False).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "okhttp/4.9.0",
    }
    tok = (token or "").strip()
    if tok:
        headers["Authorization"] = tok if tok.lower().startswith("bearer ") else "Bearer " + tok
    req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
    try:
        with urllib.request.urlopen(req, timeout=40) as r:
            return r.status, _decode(r.read())
    except urllib.error.HTTPError as e:
        return e.code, _decode(e.read())
    except Exception as e:
        return -1, json.dumps({"localError": f"{type(e).__name__}: {e}"}, ensure_ascii=False)


# ---------------------------------------------------------------- 页面

INDEX_HTML = r"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<link rel="icon" href="/keep.ico">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Keep 工具箱</title>
<style>
  :root{--bg:#0f1115;--card:#171a21;--line:#262b35;--txt:#e6e9ef;--dim:#8b93a3;--acc:#2ee59d;--warn:#ffb020}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--txt);font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
  .wrap{max-width:900px;margin:0 auto;padding:28px 20px 80px}
  h1{font-size:20px;margin:0 0 4px}
  .sub{color:var(--dim);font-size:13px;margin-bottom:22px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin-bottom:16px}
  .lbl{font-size:12px;color:var(--dim);margin-bottom:6px;letter-spacing:.3px}
  input,textarea,button{font-family:inherit}
  input[type=text],input[type=password],input[type=datetime-local],input[type=date],input[type=time],textarea,select{
    width:100%;background:#0c0e12;border:1px solid var(--line);color:var(--txt);
    border-radius:8px;padding:9px 11px;font-size:13px;outline:none}
  input:focus,textarea:focus{border-color:var(--acc)}
  textarea{resize:vertical;font-family:ui-monospace,Consolas,monospace;font-size:12px;line-height:1.55}
  .row{display:flex;gap:10px;flex-wrap:wrap;margin-top:12px}
  button{background:#1e2430;color:var(--txt);border:1px solid var(--line);border-radius:8px;
    padding:9px 16px;font-size:13px;cursor:pointer}
  button:hover{border-color:#3a4354}
  button.primary{background:var(--acc);color:#06231a;border-color:var(--acc);font-weight:600}
  button.ghost{background:transparent}
  button:disabled{opacity:.45;cursor:not-allowed}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;margin-top:4px}
  .kv{background:#0c0e12;border:1px solid var(--line);border-radius:8px;padding:8px 10px}
  .kv b{display:block;font-size:16px;font-weight:600}
  .kv span{font-size:11px;color:var(--dim)}
  pre{background:#0c0e12;border:1px solid var(--line);border-radius:8px;padding:12px;
    font:12px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-all;
    max-height:320px;overflow:auto;margin:0}
  .hint{font-size:12px;color:var(--dim);margin-top:8px}
  .ok{color:var(--acc)} .bad{color:#ff6b6b} .warn{color:var(--warn)}
  .tabs{display:flex;gap:6px;margin-bottom:14px}
  .tab{padding:7px 14px;border-radius:8px;border:1px solid var(--line);cursor:pointer;font-size:13px;color:var(--dim)}
  .tab.on{background:#1e2430;color:var(--txt);border-color:#3a4354}
  .hidden{display:none}
  .switch{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dim);margin-top:10px}
  /* 右上角：加群 + 教学视频 */
  .topright{position:fixed;top:14px;right:18px;z-index:40;display:flex;gap:8px;align-items:center;
    font-size:12px;line-height:1;color:var(--dim);background:rgba(23,26,33,.86);border:1px solid var(--line);
    border-radius:999px;padding:7px 12px;backdrop-filter:blur(6px)}
  .topright .sep{color:#39404f}
  .topright a{color:var(--dim);text-decoration:none;cursor:pointer;white-space:nowrap}
  .topright a:hover{color:var(--acc)}
  .topright .qq{color:#9ad7ff}
  .topright .qq:hover{color:#c9ebff}
  .topright .dy{color:#ffb3c7}
  .topright .dy:hover{color:#ffd6e2}
  @media (max-width:820px){.topright{position:static;width:max-content;margin:0 0 14px auto;flex-wrap:wrap}}
  .toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%) translateY(10px);z-index:90;
    background:#1e2430;border:1px solid #3a4354;color:var(--txt);font-size:13px;padding:9px 16px;border-radius:999px;
    opacity:0;pointer-events:none;transition:opacity .2s,transform .2s;max-width:90vw}
  .toast.on{opacity:1;transform:translateX(-50%) translateY(0)}
  /* 教学视频条（顶部提示 + 底部重复一次） */
  .video{display:flex;align-items:center;gap:10px;flex-wrap:wrap;background:linear-gradient(180deg,rgba(255,107,153,.10),rgba(255,107,153,.02));
    border:1px solid rgba(255,107,153,.35);border-radius:12px;padding:10px 14px;margin:0 0 14px;font-size:13px}
  .video .tag{font-size:11px;font-weight:700;color:#2a0a13;background:#ff8fb1;border-radius:999px;padding:2px 8px}
  .video a{color:#ffc7d8;font-weight:600;text-decoration:none;border-bottom:1px dashed rgba(255,199,216,.5)}
  .video a:hover{color:#fff}
  .video .dim{color:var(--dim);font-size:12px}
  /* 免责声明：底部整段 + 两侧竖排 */
  .notice{margin:18px 0 30px;padding:14px 16px;border:1px solid #3a4354;border-radius:12px;
    background:rgba(255,255,255,.02);font-size:12.5px;line-height:1.85;color:#c3c9d6}
  .notice b{color:#ffd27a;font-weight:600}
  .rail{position:fixed;top:50%;transform:translateY(-50%);z-index:30;writing-mode:vertical-rl;
    font-size:11px;line-height:1.4;letter-spacing:.4px;color:#4d5666;user-select:none;pointer-events:none;
    white-space:nowrap;padding:0 2px}
  .rail:hover{color:#6b7688}
  .rail.l{left:10px}
  .rail.l2{left:28px}
  .rail.r{right:10px;transform:translateY(-50%) rotate(180deg)}
  .rail.r2{right:28px;transform:translateY(-50%) rotate(180deg)}
  @media (max-width:1180px){.rail{display:none}}
  @media (max-height:880px){.rail{display:none}}
  .studio{border-color:rgba(52,211,153,.45);background:linear-gradient(180deg,rgba(52,211,153,.10),rgba(52,211,153,.02))}
  .studio .studio-title{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:700;color:#e7f7ef;letter-spacing:.3px}
  .studio .studio-title span.badge{font-size:11px;font-weight:600;color:#06231a;background:#34d399;border-radius:999px;padding:2px 8px}
  .studio .studio-wrap{margin-top:12px;border:1px solid var(--line);border-radius:10px;overflow:hidden;background:#0b0f14}
  .studio iframe{display:block;width:100%;height:min(72vh,760px);border:0;background:#0b0f14}

</style>
</head>
<body>
<div class="rail l" aria-hidden="true">仅用于把自己真实产生的运动文件迁移到本人账号</div>
<div class="rail l2" aria-hidden="true">不得用于刷量、代跑、排名或任何形式的商业变现；使用者自负账号风险</div>
<div class="rail r" aria-hidden="true">仅用于把自己真实产生的运动文件迁移到本人账号</div>
<div class="rail r2" aria-hidden="true">不得用于刷量、代跑、排名或任何形式的商业变现；使用者自负账号风险</div>
<div class="wrap">
  <div class="topright">
    <a class="qq" onclick="copyGroup()" title="点击复制群号，打开 QQ 搜索加入">💬 加入聊天群 1109199361</a>
    <span class="sep">·</span>
    <a class="dy" onclick="openVideo()" title="抖音教学视频，点击复制抖音号">🎬 教学视频 抖音号 93391271128</a>
  </div>
  <h1>Keep 工具箱</h1>
  <div class="sub">本地运行 · token 只在你自己的电脑上使用 · 不经过任何服务器 · v__APP_VERSION__</div>

  <div class="video">
    <span class="tag">教学视频</span>
    <span>不会用？看这里：抖音搜 <a onclick="openVideo()">93391271128</a></span>
    <span class="dim">或直接点右边按钮复制抖音号 → 打开抖音搜索关注，里面有「做 FIT → 导入 Keep → 变 Keep App 记录」的完整演示。</span>
    <button class="ghost" style="margin-left:auto;padding:6px 12px" onclick="openVideo()">复制抖音号</button>
  </div>

  <div class="card studio">
    <div class="studio-title">🎯 制作 FIT 数据<span class="badge">路线工坊</span></div>
    <div class="hint" style="margin-top:6px">
      在地图上点出路线 → 调时间 / 心率 / 步频 / 距离 / 圈数 → 导出 .fit。导出的文件下载到「下载」目录，回到下面「从 FIT 导入」里选它就能写进 Keep。
    </div>
    <div class="row" style="margin-top:10px">
      <button class="primary" onclick="openStudio()">打开路线工坊（制作 FIT）</button>
      <button onclick="inlineStudio()">就在这个页面里做</button>
      <button class="ghost" onclick="studioStart()">启动 / 重试</button>
    </div>
    <div id="studioState" class="hint"></div>
    <div id="studioWrap" class="studio-wrap hidden">
      <iframe id="studioFrame" title="路线工坊" src="about:blank" allow="geolocation"></iframe>
      <div style="padding:8px 10px;border-top:1px solid var(--line)">
        <button class="ghost" style="padding:4px 10px;font-size:12px" onclick="closeStudio()">收起</button>
      </div>
    </div>
  </div>

  <div class="card">
    <div class="lbl">Keep Token（Authorization）</div>
    <input id="token" type="password" value="__SAVED_TOKEN__" placeholder="粘贴你的 token，可以不带 Bearer 前缀">
    <div class="row" style="margin-top:10px">
      <select id="accSel" style="max-width:240px" onchange="pickAccount(this.value)">
        <option value="">— 已存账号 —</option>
      </select>
      <button onclick="fetchToken()">一键获取（从模拟器）</button>
      <button onclick="saveAccount()">保存为账号</button>
      <button class="ghost" onclick="deleteAccount()">删除选中</button>
    </div>
    <div class="switch">
      <input id="remember" type="checkbox" checked>
      <label for="remember">记住 token（只存在本机浏览器）</label>
      <button class="ghost" style="margin-left:auto;padding:4px 10px;font-size:12px" onclick="verify()">验证 token</button>
    </div>
    <div id="tokenState" class="hint"></div>
  </div>

  <div class="tabs">
    <div class="tab on" data-tab="fit" onclick="tab('fit')">从 FIT 导入</div>
    <div class="tab" data-tab="clone" onclick="tab('clone')">克隆成 Keep App（带地图）</div>
    <div class="tab" data-tab="manual" onclick="tab('manual')">手填数据</div>
    <div class="tab" data-tab="raw" onclick="tab('raw')">直接请求</div>
  </div>

  <div id="pane-fit" class="pane">
    <div class="card">
      <div class="lbl">① 用手机端「运动数据文件导入」把 FIT 导进 Keep（这一步 Keep 自己算轨迹，才有地图）</div>
      <div class="hint">点「① 准备导入」会自动走完：把文件推进模拟器「下载」→ 打开 Keep「我的 → 全部数据 → 运动数据同步 → 去上传」→ 点「选择文件」→ 在系统选择器里点中这个文件。之后 Keep 自己上传解析，1–2 分钟后出现在「运动记录」，来源显示「运动数据文件导入」并带轨迹地图。全程约 60–120 秒，别动模拟器。自动化万一失手，勾选下面的选项改成只推文件、你自己点。</div>
      <div class="row">
        <button onclick="importViaPhone()">① 准备导入（全自动 → Keep 开始导入）</button>
        <button class="ghost" onclick="importFinish()">② 我已点好文件，去确认</button>
      </div>
      <div class="switch" style="margin-top:8px">
        <input id="impManual" type="checkbox">
        <label for="impManual">只把文件推到手机，剩下我自己点（自动化失败时用）</label>
      </div>
      <div id="importOut" class="out">等待操作…</div>
      <div class="hint warn" style="margin-top:10px">注意：Keep 不允许把「被删除过的开始时间」再导进来（会回站内信「因用户主动删除数据不再同步 导入失败」），遇到就换个时间点。</div>
    </div>
    <div class="card">
      <div class="lbl">选择 .fit 文件</div>
      <input id="file" type="file" accept=".fit,.FIT">
      <div class="hint">解析后会显示数据预览，并生成一份可编辑的写入草稿。</div>
      <div id="summary" class="grid"></div>

      <div class="lbl" style="margin-top:16px">这些数据都能自己改（改完点「套用到草稿」，草稿才会变）</div>
      <div class="grid" style="margin-top:8px">
        <div><div class="lbl">距离（公里）</div><input type="text" id="e_km" placeholder="2.50"></div>
        <div><div class="lbl">时长（秒）</div><input type="text" id="e_dur" placeholder="901"></div>
        <div><div class="lbl">卡路里</div><input type="text" id="e_kcal" placeholder="220"></div>
        <div><div class="lbl">平均步频（步/分）</div><input type="text" id="e_cad" placeholder="172"></div>
        <div><div class="lbl">平均心率</div><input type="text" id="e_hravg" placeholder="165"></div>
        <div><div class="lbl">最大心率</div><input type="text" id="e_hrmax" placeholder="184"></div>
        <div><div class="lbl">分段 / 圈数</div><input type="text" id="e_laps" placeholder="自动"></div>
        <div><div class="lbl">感受（1-10）</div><input type="text" id="e_feel" placeholder="-1"></div>
      </div>
      <div class="row">
        <button onclick="applyToDraft()">套用到草稿</button>
        <button class="ghost" onclick="resetEditFromParsed()">还原成 FIT 原值</button>
      </div>

      <div class="lbl" style="margin-top:16px">预设：常用的几套数值，一点就套上</div>
      <div class="row" style="margin-top:8px">
        <select id="presetSel" style="max-width:280px;flex:1"></select>
        <button onclick="applyPreset()">套用预设</button>
        <button onclick="savePreset()">当前值存为预设</button>
        <button class="ghost" onclick="deletePreset()">删除预设</button>
      </div>

      <div class="hint warn" style="margin-top:14px">
        ⚠️ FIT 这条路过不了地图：Keep 记录里的轨迹字段 <code>geoPoints</code> 是它自己的加密二进制，
        从 FIT 的经纬度推不出来，所以用 FIT 草稿写出来的记录**没有地图**（心率/步频也会缺）。
        要带地图，请用右边那个「克隆成 Keep App」标签页。
      </div>
    </div>
  </div>

  <div id="pane-clone" class="pane hidden">
    <div class="card">
      <div class="lbl">克隆：把一条已有记录的轨迹原样搬成新的 Keep App 记录（地图会保留）</div>
      <div class="hint" style="margin-top:0">
        先「拉取我的记录」→ 点一条有地图的记录 → 在下面把要改的数据填上 →「读入草稿」核对 →「克隆写入」。
      </div>
      <div class="row" style="margin-top:10px">
        <input type="text" id="c_logId" placeholder="源记录 logId" style="flex:1">
        <div style="width:150px">
          <div class="lbl">开始时间平移（秒）</div>
          <input type="text" id="c_shift" value="0">
        </div>
      </div>
      <div class="row" style="margin-top:8px">
        <button onclick="loadRecordsList()">拉取我的记录（点一条即填入）</button>
      </div>
      <div class="hint" style="margin-top:6px">平移 0 秒 = 和源记录同一个开始时间。源记录是本工具写的 → Keep 会回 EXISTED（不新建）；源记录是 Keep 原生跑的或「文件导入」进来的 → 会建出一条同时间的副本，两条并存，记得删掉不要的那条。想覆盖某一天，就用下面的日历把开始时间改成那天。</div>
      <div id="c_list" class="hint" style="margin-top:8px"></div>
    </div>

    <div class="card">
      <div class="lbl">可以自己改的数据（留空 = 沿用源记录）</div>
      <div class="grid" style="margin-top:8px">
        <div style="grid-column:span 2">
          <div class="lbl">开始时间（点日历选日期，时间可手改）</div>
          <div class="row" style="margin-top:6px;gap:8px">
            <input type="date" id="f_date" style="flex:1;min-width:150px">
            <input type="time" id="f_time" step="1" style="width:120px">
          </div>
          <div class="row" style="margin-top:6px;gap:6px">
            <button class="ghost" style="padding:4px 9px;font-size:12px" onclick="shiftForm(-86400)">-1 天</button>
            <button class="ghost" style="padding:4px 9px;font-size:12px" onclick="shiftForm(-3600)">-1 时</button>
            <button class="ghost" style="padding:4px 9px;font-size:12px" onclick="shiftForm(-60)">-1 分</button>
            <button class="ghost" style="padding:4px 9px;font-size:12px" onclick="shiftForm(60)">+1 分</button>
            <button class="ghost" style="padding:4px 9px;font-size:12px" onclick="shiftForm(3600)">+1 时</button>
            <button class="ghost" style="padding:4px 9px;font-size:12px" onclick="shiftForm(86400)">+1 天</button>
            <button class="ghost" style="padding:4px 9px;font-size:12px" onclick="setFormNow()">现在</button>
            <button class="ghost" style="padding:4px 9px;font-size:12px" onclick="setFormFromSource()">用源记录时间</button>
          </div>
        </div>
        <div><div class="lbl">时长（秒）</div><input type="text" id="f_dur" placeholder="749"></div>
        <div><div class="lbl">距离（公里）</div><input type="text" id="f_km" placeholder="2.08"></div>
        <div><div class="lbl">卡路里</div><input type="text" id="f_kcal" placeholder="162"></div>
        <div><div class="lbl">平均步频（步/分）</div><input type="text" id="f_cad" placeholder="172"></div>
        <div><div class="lbl">平均心率</div><input type="text" id="f_hravg" placeholder="160"></div>
        <div><div class="lbl">最大心率</div><input type="text" id="f_hrmax" placeholder="175"></div>
        <div><div class="lbl">分段 / 圈数</div><input type="text" id="f_laps" placeholder="自动"></div>
        <div><div class="lbl">感受（1-10）</div><input type="text" id="f_feel" placeholder="-1"></div>
      </div>
      <div class="hint">
        配速、平均速度按「时长 ÷ 距离」自动算；总步数 = 步频 × 时长；心率曲线与分公里配速会按你填的值重新生成；
        轨迹（geoPoints）保持源记录不变，所以地图还是那条路线——这一项改不了，Keep 的轨迹是它自己的二进制编码。
      </div>
      <div class="row">
        <button onclick="cloneRead()">读入草稿（按上面参数）</button>
        <button class="primary" onclick="cloneWrite()">克隆写入</button>
      </div>
    </div>
  </div>

  <div id="pane-manual" class="pane hidden">
    <div class="card">
      <div class="lbl">手填（时间用毫秒时间戳）</div>
      <div class="grid">
        <div><div class="lbl">开始时间 ms</div><input type="text" id="m_start" placeholder="1795650000000"></div>
        <div><div class="lbl">时长 ms</div><input type="text" id="m_dur" placeholder="749355"></div>
        <div><div class="lbl">距离 m</div><input type="text" id="m_dist" placeholder="2081.54"></div>
        <div><div class="lbl">卡路里</div><input type="text" id="m_kcal" placeholder="162"></div>
      </div>
      <button style="margin-top:12px" onclick="manualFill()">生成草稿</button>
    </div>
  </div>

  <div id="pane-raw" class="pane hidden">
    <div class="card">
      <div class="lbl">直接发请求（调试用）</div>
      <div class="row" style="margin-top:0">
        <select id="raw_method" style="width:110px;background:#0c0e12;border:1px solid var(--line);color:var(--txt);border-radius:8px;padding:9px">
          <option>GET</option><option>POST</option><option>PUT</option>
        </select>
        <input type="text" id="raw_path" value="/pd/v3/stats/detail?dateUnit=all&type=running&lastDate=0" style="flex:1">
      </div>
      <div class="lbl" style="margin-top:10px">请求体 JSON（GET 留空）</div>
      <textarea id="raw_body" rows="6">{}</textarea>
      <div class="row"><button class="primary" onclick="rawSend()">发送</button></div>
    </div>
  </div>

  <div class="card">
    <div class="lbl">写入草稿（可编辑，字段单位按 Keep 返回的错误再校准）</div>
    <textarea id="payload" rows="16" placeholder="先解析文件或手填数据"></textarea>
    <div class="row">
      <button class="primary" id="btnWrite" onclick="writeRecord()">写入 Keep</button>
      <button onclick="queryRecords()">拉取我的记录</button>
      <button class="ghost" onclick="copyPayload()">复制 JSON</button>
    </div>
    <div class="hint">写入接口：<code>POST /pd/v5/sportlog</code> —— 这是 Keep App 保存记录时用的接口，来源会显示为 Keep App。</div>
  </div>

  <div class="card">
    <div class="lbl">返回结果</div>
    <pre id="log">等待操作…</pre>
  </div>

  <div class="video">
    <span class="tag">教学视频</span>
    <span>看完还是不会？抖音搜 <a onclick="openVideo()">93391271128</a> 看完整演示（做 FIT → 手机端导入 → 克隆成 Keep App）。</span>
    <button class="ghost" style="margin-left:auto;padding:6px 12px" onclick="openVideo()">复制抖音号</button>
  </div>

  <div class="notice">
    <b>使用范围与免责声明</b><br>
    本工具<b>仅用于把自己真实产生的运动文件迁移到本人账号</b>（例如把跑表/手机导出的 FIT 记录同步到自己的 Keep 里）；
    <b>不得用于刷量、代跑、排名或任何形式的商业变现</b>；<br>
    工具不是 Keep 官方产品，调用的是 Keep App 自身接口，接口随时可能变化；
    使用过程中的账号风险（限流、风控、封禁等）由<b>使用者自负</b>。请遵守 Keep 用户协议与当地法律法规。
  </div>
</div>
<div id="toast" class="toast"></div>

<script>
const $ = id => document.getElementById(id);
let parsed = null;

// ------------------------------------------------ 右上角：加群 / 教学视频
function toast(msg){
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('on'), 2800);
}
function fallbackCopy(text, done){
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed'; ta.style.top = '-999px'; ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); done && done(); }
  catch(e){ toast('群号：' + text); }
  document.body.removeChild(ta);
}
function copyGroup(){
  const n = '1109199361';
  const done = () => toast('群号已复制：' + n + '，打开 QQ 搜索群号加入');
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(n).then(done).catch(() => fallbackCopy(n, done));
  } else {
    fallbackCopy(n, done);
  }
}
// 教学视频：抖音号 93391271128，点一下复制（抖音没有稳定的「按抖音号直达」网页链接，
// 复制号再在 App 里搜索最可靠，避免放一个会失效的深链）。
const DY_ID = '93391271128';
function openVideo(){
  const done = () => toast('抖音号已复制：' + DY_ID + '，打开抖音搜索即可看到教学视频');
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(DY_ID).then(done).catch(() => fallbackCopy(DY_ID, done));
  } else {
    fallbackCopy(DY_ID, done);
  }
}

function tab(name){
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('on', t.dataset.tab === name));
  document.querySelectorAll('.pane').forEach(p => p.classList.add('hidden'));
  $('pane-' + name).classList.remove('hidden');
}

// token 记忆
const savedToken = localStorage.getItem('keep_token');
if (savedToken && !$('token').value) { $('token').value = savedToken; }
if ($('token').value) {
  $('tokenState').textContent = '✓ 已从本机文件载入 token，可直接使用';
  $('tokenState').className = 'hint ok';
}
$('remember').onchange = () => {
  if (!$('remember').checked) localStorage.removeItem('keep_token');
};
$('token').oninput = () => {
  if ($('remember').checked) localStorage.setItem('keep_token', $('token').value.trim());
  $('tokenState').textContent = '';
};

function log(msg, cls){
  $('log').className = cls || '';
  $('log').textContent = typeof msg === 'string' ? msg : JSON.stringify(msg, null, 2);
}

async function api(path, body){
  const r = await fetch(path, {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body)});
  return await r.json();
}

function fmt(n, unit){
  if (n === null || n === undefined) return '—';
  return n + (unit || '');
}

function showSummary(p){
  const pace = (p.distanceM && p.elapsedSec) ? (p.elapsedSec / (p.distanceM/1000)) : null;
  const mm = pace ? Math.floor(pace/60) : null;
  const ss = pace ? Math.round(pace%60) : null;
  $('summary').innerHTML = [
    ['距离', fmt(p.distanceM ? (p.distanceM/1000).toFixed(2) : null, ' km')],
    ['时长', fmt(p.elapsedSec, ' s')],
    ['配速', pace ? `${mm}'${String(ss).padStart(2,'0')}''` : '—'],
    ['卡路里', fmt(p.calories)],
    ['平均心率', fmt(p.avgHr)],
    ['最大心率', fmt(p.maxHr)],
    ['轨迹点', fmt(p.pointCount)],
    ['开始(UTC)', p.startTimeUtc || '—'],
  ].map(([k,v]) => `<div class="kv"><span>${k}</span><b>${v}</b></div>`).join('');
}

function fmtPace(sec){
  if (!sec) return '—';
  const m = Math.floor(sec / 60), s = Math.round(sec % 60);
  return m + "'" + String(s).padStart(2, '0') + '"';
}

function editFields(){
  const num = (id) => {
    const v = ($(id).value || '').trim();
    if (v === '') return null;
    const n = parseFloat(v);
    return isNaN(n) ? null : n;
  };
  const f = {};
  const km = num('e_km'); if (km !== null) f.distance = km * 1000;
  const dur = num('e_dur'); if (dur !== null) f.duration = dur;
  const kcal = num('e_kcal'); if (kcal !== null) f.calorie = kcal;
  const cad = num('e_cad'); if (cad !== null) f.cadence = cad;
  const ha = num('e_hravg'); if (ha !== null) f.hrAvg = ha;
  const hm = num('e_hrmax'); if (hm !== null) f.hrMax = hm;
  const laps = num('e_laps'); if (laps !== null && laps > 0) f.laps = Math.round(laps);
  const feel = num('e_feel'); if (feel !== null) f.feel = feel;
  return f;
}

function fillEditFromParsed(p){
  if (!p) return;
  $('e_km').value = p.distanceM ? (p.distanceM / 1000).toFixed(2) : '';
  $('e_dur').value = p.elapsedSec ? Math.round(p.elapsedSec) : '';
  $('e_kcal').value = p.calories || '';
  $('e_hravg').value = p.avgHr || '';
  $('e_hrmax').value = p.maxHr || '';
  $('e_cad').value = '';
  $('e_laps').value = '';
  $('e_feel').value = '';
}

function resetEditFromParsed(){
  fillEditFromParsed(parsed);
  log('已还原成 FIT 原值（还没套用到草稿）。', 'ok');
}

async function applyToDraft(){
  let draft;
  try { draft = JSON.parse($('payload').value || '{}'); } catch (e) { log('草稿不是合法 JSON，先修一下。', 'bad'); return; }
  if (!draft || !Object.keys(draft).length) {
    log('草稿是空的：先选一个 .fit 文件，或者到克隆面板「读入草稿」。', 'warn');
    return;
  }
  const res = await api('/api/payload/apply', {draft: draft, fields: editFields()});
  if (res.error) { log('套用失败：' + res.error, 'bad'); return; }
  $('payload').value = JSON.stringify(res.draft, null, 2);
  const d = res.draft;
  const hr = d.heartRate || {};
  log('已套用到草稿：\n距离 ' + ((d.distance || 0) / 1000).toFixed(2) + ' km ｜ 时长 ' + d.duration
      + ' s ｜ 配速 ' + fmtPace(d.averagePace) + ' ｜ 步频 ' + (d.averageStepFrequency || '—')
      + ' ｜ 步数 ' + (d.totalSteps || '—')
      + '\n心率 ' + (hr.averageHeartRate || '—') + ' / 最大 ' + (hr.maxHeartRate || '—')
      + ' ｜ 分段 ' + ((d.crossKmPoints || []).length) + ' 段', 'ok');
}

let PRESETS = [];

async function loadPresets(){
  let r = {presets: []};
  try { r = await fetch('/api/presets').then(x => x.json()); } catch (e) {}
  PRESETS = r.presets || [];
  const sel = $('presetSel');
  if (!sel) return PRESETS;
  sel.innerHTML = '<option value="">— 预设（' + PRESETS.length + '）—</option>';
  PRESETS.forEach((p, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = p.name;
    sel.appendChild(o);
  });
  return PRESETS;
}

async function applyPreset(){
  const i = $('presetSel').value;
  if (i === '') { log('先在下拉里选一个预设。', 'warn'); return; }
  const p = PRESETS[Number(i)];
  if (!p) return;
  const d = p.data || {};
  const setv = (id, v) => { $(id).value = (v === undefined || v === null) ? '' : String(v); };
  setv('e_km', d.km); setv('e_dur', d.duration); setv('e_kcal', d.calorie);
  setv('e_cad', d.cadence); setv('e_hravg', d.hrAvg); setv('e_hrmax', d.hrMax);
  setv('e_laps', d.laps); setv('e_feel', d.feel);
  if (($('payload').value || '').trim()) {
    log('已套用预设「' + p.name + '」，正在写进草稿…');
    await applyToDraft();
  } else {
    log('已套用预设「' + p.name + '」到输入框。先选一个 .fit 文件解析出草稿，再套用。', 'ok');
  }
}

async function savePreset(){
  const name = prompt('给这套数值起个名字（例如 5公里轻松跑）', '预设' + (PRESETS.length + 1));
  if (!name) return;
  const num = (id) => {
    const v = ($(id).value || '').trim();
    if (v === '') return null;
    const n = parseFloat(v);
    return isNaN(n) ? null : n;
  };
  const data = {km: num('e_km'), duration: num('e_dur'), calorie: num('e_kcal'), cadence: num('e_cad'),
                hrAvg: num('e_hravg'), hrMax: num('e_hrmax'), laps: num('e_laps'), feel: num('e_feel')};
  const r = await api('/api/presets/save', {name: name, data: data});
  if (r && r.error) { log('保存失败：' + r.error, 'bad'); return; }
  await loadPresets();
  log('已保存预设「' + name + '」。', 'ok');
}

async function deletePreset(){
  const i = $('presetSel').value;
  if (i === '') { log('先选一个预设再删。', 'warn'); return; }
  const p = PRESETS[Number(i)];
  if (!p || !confirm('删除预设 ' + p.name + '？')) return;
  await api('/api/presets/delete', {name: p.name});
  await loadPresets();
  log('已删除预设「' + p.name + '」。', 'ok');
}

function toB64(buf){
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function importViaPhone(){
  const f = $('file').files[0];
  if (!f) { log('先在「选择 .fit 文件」里选一个文件。', 'bad'); return; }
  const t = getToken();
  if (!t) { log('先填 token。', 'bad'); return; }
  const manual = !!($('impManual') && $('impManual').checked);
  $('importOut').textContent = '进行中…（推文件' + (manual ? ' + 打开 Keep 页' : ' + 自动点选择器') + '，约 60–120 秒，别动模拟器）';
  log('① 准备导入：把 ' + f.name + ' 推到模拟器' + (manual ? '，再把 Keep 停在「我的 → 全部数据 → 运动数据同步」……' : '，并点到「我的 → 全部数据 → 运动数据同步 → 去上传 → 选择文件 → 下载 → 点中它」……'));
  try {
    const buf = await f.arrayBuffer();
    const res = await api('/api/import', {mode: 'prepare', name: f.name, b64: toB64(buf), token: t, manual: manual});
    if (res.error) { $('importOut').textContent = '✗ ' + res.error; log('准备失败：' + res.error, 'bad'); return; }
    $('importOut').textContent = (res.ok ? '✓ ' : '⚠️ ') + res.msg;
    log((res.ok ? '已就位。\n' : '没准备好。\n') + res.msg, res.ok ? 'ok' : 'bad');
  } catch (e) {
    $('importOut').textContent = '✗ ' + e;
    log('准备异常：' + e, 'bad');
  }
}

function importStartMs(){
  try { const d = JSON.parse($('payload').value); if (d && Number(d.startTime)) return Number(d.startTime); } catch (e) {}
  return parsed ? (parsed.startEpochMs || null) : null;
}

async function importFinish(){
  const t = getToken();
  if (!t) { log('先填 token。', 'bad'); return; }
  const startMs = importStartMs();
  if (!startMs) { log('先在「从 FIT 导入」里选一次文件（要知道开始时间才能核对）。', 'bad'); return; }
  $('importOut').textContent = '等待记录出现…最多 5 分钟';
  log('② 正在轮询账号，等这条记录出现（开始时间 ' + new Date(startMs).toLocaleString('zh-CN') + '）……');
  try {
    const res = await api('/api/import', {mode: 'finish', token: t, startTime: startMs, timeout: 300});
    if (res.error) { $('importOut').textContent = '✗ ' + res.error; log('确认失败：' + res.error, 'bad'); return; }
    $('importOut').textContent = (res.ok ? '✓ ' : '⚠️ ') + res.msg;
    log((res.ok ? '导入成功。\n' : '还没成功。\n') + res.msg, res.ok ? 'ok' : 'bad');
    if (res.ok) log('下一步：切到「克隆成 Keep App（带地图）」→「拉取我的记录」选刚导入那条 → 改开始时间（±1 分钟避免 EXISTED）→ 克隆写入 → 回 App 删掉导入的那条。', 'ok');
  } catch (e) {
    $('importOut').textContent = '✗ ' + e;
    log('确认异常：' + e, 'bad');
  }
}

$('file').onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    log('解析中… ' + f.name + '（' + (f.size / 1024).toFixed(1) + ' KB）');
    const buf = await f.arrayBuffer();
    const b64 = toB64(buf);
    const res = await api('/api/parse', {name: f.name, b64});
    if (res.error) { log('解析失败：' + res.error, 'bad'); return; }
    parsed = res.parsed;
    showSummary(parsed);
    fillEditFromParsed(parsed);
    $('payload').value = JSON.stringify(res.draft, null, 2);
    log('解析完成，已生成写入草稿。开始时间是 ' + new Date(parsed.startEpochMs).toLocaleString('zh-CN')
        + '，确认无误后点下面的「写入 Keep」。', 'ok');
  } catch (err) {
    log('解析出错：' + (err && err.message ? err.message : err), 'bad');
  }
};

function manualFill(){
  const start = parseInt($('m_start').value || '0', 10);
  const dur = parseFloat($('m_dur').value || '0');
  const dist = parseFloat($('m_dist').value || '0');
  const kcal = parseInt($('m_kcal').value || '0', 10);
  const draft = {
    sportType: 'running',
    startTime: start,
    endTime: start + Math.round(dur),
    duration: Math.round(dur),
    totalTime: Math.round(dur),
    totalDistance: Math.round(dist),
    calories: kcal,
    avgPace: dist ? Math.round(dur / (dist/1000)) : null,
  };
  $('payload').value = JSON.stringify(draft, null, 2);
  log('已生成草稿。', 'ok');
}

function getToken(){
  const t = $('token').value.trim();
  if (!t) { log('先填 token。', 'bad'); return null; }
  return t;
}

async function verify(){
  const t = getToken(); if (!t) return;
  log('验证中…');
  const res = await api('/api/proxy', {token:t, method:'GET', path:'/pd/v3/stats/detail?dateUnit=all&type=running&lastDate=0', body:null});
  log(`HTTP ${res.status}\n${res.body}`, res.status === 200 ? 'ok' : 'bad');
  $('tokenState').textContent = res.status === 200 ? '✓ token 可用' : '✗ token 似乎无效';
  $('tokenState').className = 'hint ' + (res.status === 200 ? 'ok' : 'bad');
}

// 把 Keep 的返回翻成一句人话
function explain(res){
  const t = res.body || '';
  let j = null;
  try { j = JSON.parse(t); } catch(e){}
  if (j && j.uploadStatus === 'EXISTED') {
    return '⚠️ 这条记录已经存在了（Keep 按"开始时间"去重，同一开始时间不会重复创建）。\n'
         + '已有记录 ID：' + (j.logId || (j.data && j.data.logId) || '—') + '\n\n' + t;
  }
  if (/EXISTED/.test(t)) {
    return '⚠️ 这条记录已经存在了（Keep 按"开始时间"去重）。\n\n' + t;
  }
  if (res.status === 401 || /100010/.test(t)) {
    return '✗ token 失效了（账号已退出）。重新抓一个 token 粘到上面。\n\n' + t;
  }
  if (/404409/.test(t)) {
    return '✗ 缺少 vendor（来源字段）。草稿里要有：\n"vendor": {"source":"keep","genre":"App","deviceModel":"Keep"}\n\n' + t;
  }
  return t;
}

async function writeRecord(){
  const t = getToken(); if (!t) return;
  if (!$('payload').value.trim()) {
    log('写入草稿是空的：先在「从 FIT 导入」里选文件，或到「手填数据」点「生成草稿」。', 'bad');
    return;
  }
  let body;
  try { body = JSON.parse($('payload').value); }
  catch(e){ log('草稿 JSON 语法错误：' + e.message, 'bad'); return; }
  log('写入中…');
  const res = await api('/api/proxy', {token:t, method:'POST', path:'/pd/v5/sportlog', body});
  const shown = explain(res);
  const ok = res.status === 200 && !/EXISTED/.test(res.body || '');
  log(`HTTP ${res.status}\n${shown}`, ok ? 'ok' : 'warn');
}

async function loadRecordsList(){
  const t = getToken(); if (!t) return;
  const box = $('c_list');
  box.textContent = '拉取中…';
  const res = await api('/api/proxy', {token:t, method:'GET', path:'/pd/v3/stats/detail?dateUnit=all&type=running&lastDate=0', body:null});
  if (res.status !== 200) { box.textContent = 'HTTP ' + res.status + ' — ' + (res.body || ''); return; }
  let j;
  try { j = JSON.parse(res.body); } catch(e){ box.textContent = res.body; return; }
  const recs = (j.data && j.data.records) || [];
  const rows = [];
  recs.forEach(r => (r.logs || []).forEach(lg => {
    const s = lg.stats || {};
    if (!s.id) return;
    const st = s.startTime ? new Date(s.startTime).toLocaleString('zh-CN') : '—';
    const km = s.distance ? (s.distance / 1000).toFixed(2) + ' km' : '—';
    const v = s.vendor ? [s.vendor.source, s.vendor.genre, s.vendor.deviceModel].filter(Boolean).join(' / ') : '—';
    rows.push({id: s.id, startTime: s.startTime, text: st + ' · ' + km + ' · ' + v});
  }));
  window.LAST_RECORDS = rows;
  if (!rows.length) { box.textContent = '这个账号上没有跑步记录。'; return; }
  const draw = () => {
    box.innerHTML = rows.map((r, i) =>
      '<div onclick="pickRecord(&quot;' + r.id + '&quot;)" style="cursor:pointer;padding:6px 0;border-bottom:1px solid #1a1d24">'
      + '<span id="mi' + i + '" style="color:#6b7280">…</span> ' + r.text
      + '<br><span style="color:#6b7280;font-size:12px">' + r.id + '</span></div>').join('');
  };
  draw();
  rows.forEach((r, i) => {
    api('/api/proxy', {token:t, method:'GET', path:'/pd/v3/runninglog/' + r.id, body:null}).then(res => {
      let mark = '· 读不到', color = '#6b7280';
      try {
        const m = (JSON.parse(res.body).data) || {};
        const n = (m.geoPoints || '').length;
        r.hasMap = n > 1000;
        if (r.hasMap) { mark = '🗺 有轨迹'; color = '#34d399'; }
        else { mark = '⚠️ 无轨迹'; color = '#f59e0b'; }
      } catch(e) {}
      const el = $('mi' + i);
      if (el) { el.textContent = mark; el.style.color = color; }
    }).catch(() => {});
  });
}

function pickRecord(id){
  $('c_logId').value = id;
  const hit = (window.LAST_RECORDS || []).find(r => r.id === id);
  if (hit && hit.startTime) setFormDate(new Date(Number(hit.startTime)));
  $('c_list').innerHTML = '<span style="color:#34d399">已选中源记录：' + id + '</span>';
  if (hit && hit.hasMap === false) {
    log('⚠️ 这条源记录本身没有轨迹（geoPoints 为空），克隆出来也不会有地图。\n'
      + '要带地图，请选一条显示「🗺 有轨迹」的记录（Keep 原生跑出来的、或用「运动数据文件导入」导进去的）。', 'warn');
  }
}


// ---------------------------------------------------------------- 多账号

let ACCOUNTS = [];

async function loadAccounts(){
  let r = {accounts: []};
  try { r = await fetch('/api/tokens').then(x => x.json()); } catch(e){}
  ACCOUNTS = r.accounts || [];
  const sel = $('accSel');
  sel.innerHTML = '<option value="">— 已存账号（' + ACCOUNTS.length + '）—</option>';
  ACCOUNTS.forEach((a, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = a.name;
    sel.appendChild(o);
  });
  return ACCOUNTS;
}

function pickAccount(idx){
  if (idx === '') return;
  const a = ACCOUNTS[Number(idx)];
  if (!a) return;
  $('token').value = a.token;
  if ($('remember').checked) localStorage.setItem('keep_token', a.token);
  $('tokenState').innerHTML = '<span class="ok">已切到 ' + a.name + '</span>';
}

async function fetchToken(){
  $('tokenState').textContent = '正在从模拟器取 token…（5-10 秒，模拟器要开着且 Keep 已登录）';
  const r = await api('/api/token/fetch', {});
  if (!r || !r.ok) {
    $('tokenState').innerHTML = '<span class="bad">' + ((r && r.error) || '取失败') + '</span>';
    return;
  }
  $('token').value = r.token;
  if ($('remember').checked) localStorage.setItem('keep_token', r.token);
  $('tokenState').innerHTML = '<span class="ok">已获取：' + r.name + '（' + (r.device || '') + '）</span>';
  await loadAccounts();
}

async function saveAccount(){
  const tok = $('token').value.trim();
  if (!tok) { $('tokenState').textContent = '先有 token 再存'; return; }
  const name = prompt('给这个账号起个名字（例如 主号 / 小号）', '账号' + (ACCOUNTS.length + 1));
  if (!name) return;
  const r = await api('/api/tokens/save', {name: name, token: tok});
  if (r && r.error) { $('tokenState').innerHTML = '<span class="bad">' + r.error + '</span>'; return; }
  await loadAccounts();
  $('tokenState').innerHTML = '<span class="ok">已保存账号：' + name + '</span>';
}

async function deleteAccount(){
  const idx = $('accSel').value;
  if (idx === '') { $('tokenState').textContent = '先在下拉里选中一个账号'; return; }
  const a = ACCOUNTS[Number(idx)];
  if (!a || !confirm('删除账号 ' + a.name + '？')) return;
  await api('/api/tokens/delete', {name: a.name});
  await loadAccounts();
  $('tokenState').textContent = '已删除 ' + a.name;
}

async function queryRecords(){
  const t = getToken(); if (!t) return;
  log('拉取中…');
  const res = await api('/api/proxy', {token:t, method:'GET', path:'/pd/v3/stats/detail?dateUnit=all&type=running&lastDate=0', body:null});
  if (res.status !== 200) { log(`HTTP ${res.status}\n${res.body}`, 'bad'); return; }
  let j;
  try { j = JSON.parse(res.body); } catch(e){ log(res.body, 'bad'); return; }
  const recs = (j.data && j.data.records) || [];
  if (!recs.length) { log('这个账号上目前没有任何跑步记录。', 'warn'); return; }
  const lines = [];
  recs.forEach(r => (r.logs || []).forEach(lg => {
    const s = lg.stats || {};
    if (!s.id) return;
    const st = s.startTime ? new Date(s.startTime).toLocaleString('zh-CN') : '—';
    const km = s.distance ? (s.distance / 1000).toFixed(2) + ' km' : '—';
    const v = s.vendor ? [s.vendor.source, s.vendor.genre, s.vendor.deviceModel].filter(Boolean).join(' / ') : '—';
    lines.push(`${lines.length + 1}. ${st} · ${km} · 来源 ${v}\n   ${s.id}`);
  }));
  log('这个 token 对应账号目前有 ' + lines.length + ' 条跑步记录：\n\n' + lines.join('\n'), 'ok');
}

async function rawSend(){
  const t = getToken(); if (!t) return;
  const method = $('raw_method').value;
  const path = $('raw_path').value.trim();
  let body = null;
  const raw = $('raw_body').value.trim();
  if (raw && method !== 'GET') {
    try { body = JSON.parse(raw); } catch(e){ log('JSON 语法错误：' + e.message, 'bad'); return; }
  }
  log('发送中…');
  const res = await api('/api/proxy', {token:t, method, path, body});
  log(`HTTP ${res.status}\n${res.body}`, res.status === 200 ? 'ok' : 'bad');
}

function pad2(n){ return String(n).padStart(2, '0'); }

function formDate(){
  // 把 #f_date + #f_time 拼成本地时间的 Date，失败返回 null
  const dv = ($('f_date').value || '').trim();
  if (!dv) return null;
  const tv = ($('f_time').value || '00:00').trim() || '00:00';
  const dp = dv.split('-').map(Number);
  const tp = tv.split(':').map(Number);
  if (dp.length !== 3) return null;
  const d = new Date(dp[0], dp[1] - 1, dp[2], tp[0] || 0, tp[1] || 0, tp[2] || 0);
  return isNaN(d.getTime()) ? null : d;
}

function setFormDate(d){
  if (!d) return;
  $('f_date').value = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  $('f_time').value = pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

function shiftForm(sec){
  const d = formDate() || new Date();
  setFormDate(new Date(d.getTime() + sec * 1000));
}

function setFormNow(){ setFormDate(new Date()); }

function setFormFromSource(){
  const m = ($('c_logId').value || '').trim();
  const hit = (window.LAST_RECORDS || []).find(r => r.id === m);
  if (hit && hit.startTime) { setFormDate(new Date(Number(hit.startTime))); }
  else if (window.LAST_DRAFT && window.LAST_DRAFT.startTime) { setFormDate(new Date(Number(window.LAST_DRAFT.startTime))); }
  else { log('先「拉取我的记录」并点一条，或者先「读入草稿」。', 'warn'); }
}

function cloneFields(){
  const f = {};
  const d = formDate();
  if (d) f.startTime = d.getTime();
  const num = (id) => {
    const v = ($(id).value || '').trim();
    if (v === '') return null;
    const n = parseFloat(v);
    return isNaN(n) ? null : n;
  };
  const km = num('f_km');
  if (km !== null) f.distance = km * 1000;
  const dur = num('f_dur'); if (dur !== null) f.duration = dur;
  const kcal = num('f_kcal'); if (kcal !== null) f.calorie = kcal;
  const cad = num('f_cad'); if (cad !== null) f.cadence = cad;
  const ha = num('f_hravg'); if (ha !== null) f.hrAvg = ha;
  const hm = num('f_hrmax'); if (hm !== null) f.hrMax = hm;
  const laps = num('f_laps'); if (laps !== null && laps > 0) f.laps = Math.round(laps);
  const feel = num('f_feel'); if (feel !== null) f.feel = feel;
  return f;
}

function fillCloneForm(d){
  if (!d) return;
  window.LAST_DRAFT = d;
  const t = Number(d.startTime || 0);
  if (t) setFormDate(new Date(t));
  $('f_dur').value = d.duration || '';
  $('f_km').value = d.distance ? (d.distance / 1000).toFixed(2) : '';
  $('f_kcal').value = d.calorie || '';
  $('f_cad').value = d.averageStepFrequency || '';
  const hr = d.heartRate || {};
  $('f_hravg').value = hr.averageHeartRate || '';
  $('f_hrmax').value = hr.maxHeartRate || '';
  $('f_laps').value = '';
  $('f_feel').value = (d.feel === undefined || d.feel === null) ? '' : d.feel;
}

async function cloneRun(write){
  const t = getToken(); if (!t) return;
  const logId = ($('c_logId').value || '').trim();
  if (!logId) { log('先填源记录的 logId（点「拉取我的记录」拿）。', 'bad'); return; }
  const shift = parseInt(($('c_shift').value || '0'), 10) || 0;
  log(write ? '克隆写入中…' : '读取源记录…');
  const res = await api('/api/clone', {token: t, logId, shiftSec: shift, write: !!write, fields: cloneFields()});
  if (res.error) { log('出错：' + res.error, 'bad'); return; }
  if (res.draft) {
    $('payload').value = JSON.stringify(res.draft, null, 2);
    fillCloneForm(res.draft);
  }
  if (!write) {
    const fps = (res.draft && res.draft.crossKmPoints) ? res.draft.crossKmPoints.length : 0;
    log((res.hasMap ? '✓ 源记录带轨迹，克隆后会有地图。' : '⚠️ 源记录本身没有轨迹，克隆出来也不会有地图。')
        + '\n轨迹字节：' + (res.geoLen || 0)
        + '\n分段数：' + fps
        + '\n\n草稿已填到下面（也可直接改 JSON）。确认数据没问题就点「克隆写入」。', 'ok');
    return;
  }
  const shown = res.explain || res.body;
  const ok = res.status === 200 && !/EXISTED/.test(res.body || '');
  log('HTTP ' + res.status + '\n' + shown, ok ? 'ok' : 'warn');
}

async function cloneRead(){ return cloneRun(false); }
async function cloneWrite(){ return cloneRun(true); }

function copyPayload(){
  navigator.clipboard.writeText($('payload').value).then(() => log('已复制。', 'ok'));
}
loadAccounts();
loadPresets();

/* ---------------- 路线工坊（做 FIT）：探测 / 拉起 / 内嵌 ---------------- */
async function studioCall(start){
  try {
    const res = await fetch(start ? '/api/studio/start' : '/api/studio/status',
      start ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' } : undefined);
    return await res.json();
  } catch (e) {
    return { ok: false, error: '连不上工具箱自己的接口：' + e };
  }
}

async function ensureStudio(){
  const s = await studioCall(false);
  if (s.ok) return s;
  $('studioState').textContent = '正在启动路线工坊…（第一次约 2–3 秒）';
  return studioCall(true);
}

function studioProblem(s){
  if (s.error) return '✗ ' + s.error;
  if (s.exists === false) return '✗ 没找到路线工坊目录：' + (s.dir || '');
  if (!s.node) return '✗ 没找到 Node.js（路线工坊需要 Node 20+）';
  return '✗ 路线工坊没启动起来';
}

async function openStudio(){
  // 新标签先占位，避免「await 完再 window.open」被浏览器当成弹窗拦掉；
  // 服务已经预热时这里几乎是瞬开。
  const tab = window.open('about:blank', '_blank');
  let s = await studioCall(false);
  if (!s.ok) {
    $('studioState').textContent = '正在启动路线工坊…';
    s = await studioCall(true);
  }
  if (s.ok) {
    if (tab) {
      try { tab.location.replace(s.url); } catch (e) { window.open(s.url, '_blank', 'noopener'); }
    } else {
      window.open(s.url, '_blank', 'noopener');
    }
    $('studioState').innerHTML = '<span class="ok">✓ 已在新标签打开：' + s.url + '</span>';
  } else {
    if (tab) { try { tab.close(); } catch (e) {} }
    $('studioState').innerHTML = '<span class="bad">' + studioProblem(s) + '</span>';
  }
}

async function inlineStudio(){
  const s = await ensureStudio();
  if (!s.ok) {
    $('studioState').innerHTML = '<span class="bad">' + studioProblem(s) + '</span>';
    return;
  }
  $('studioFrame').src = s.url;
  $('studioWrap').classList.remove('hidden');
  $('studioWrap').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  $('studioState').innerHTML = '<span class="ok">✓ 已嵌在下面：在这里画路线、导出 .fit，再回「从 FIT 导入」选文件</span>';
}

function closeStudio(){
  $('studioWrap').classList.add('hidden');
  $('studioFrame').src = 'about:blank';
}

async function studioStart(){
  $('studioState').textContent = '启动中…';
  const s = await studioCall(true);
  $('studioState').innerHTML = s.ok
    ? '<span class="ok">✓ 已就绪：' + s.url + '</span>'
    : '<span class="bad">' + studioProblem(s) + '</span>';
}

(async () => {
  const s = await studioCall(false);
  if (s.ok) {
    $('studioState').innerHTML = '<span class="ok">✓ 路线工坊已在运行：' + s.url + '</span>';
  } else if (!s.node) {
    $('studioState').innerHTML = '<span class="bad">✗ 没找到 Node.js，路线工坊需要 Node 20+（装完重开工具箱）</span>';
  } else if (s.exists === false) {
    $('studioState').innerHTML = '<span class="bad">✗ 没找到路线工坊目录：' + (s.dir || '') + '</span>';
  } else {
    // 没人点也先把它拉起来：等用户真要打开时就是秒开。
    $('studioState').textContent = '正在后台预热路线工坊…';
    const r = await studioCall(true);
    $('studioState').innerHTML = r.ok
      ? '<span class="ok">✓ 路线工坊已就绪，点「打开路线工坊」秒开：' + r.url + '</span>'
      : '<span class="bad">' + studioProblem(r) + '</span>';
  }
  if (new URLSearchParams(location.search).get('studio') === 'inline') inlineStudio();
})();

</script>

</body>
</html>
"""


def render_page():
    """把本机找到的 token 直接填进输入框，打开就能用。"""
    return (INDEX_HTML.replace("__SAVED_TOKEN__", read_saved_token())
                      .replace("__APP_VERSION__", APP_VERSION))



# ---------------------------------------------------------------- 多账号 token

ACCOUNTS_PATH = os.path.join(DATA_DIR, "accounts.json")
PRESETS_PATH = os.path.join(DATA_DIR, "presets.json")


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
ADB_DEVICE_CANDIDATES = ["127.0.0.1:16384", "127.0.0.1:7555", "emulator-5554"]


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
        with open(PRESETS_PATH, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, list) else []
    except Exception:
        return []


def save_presets(items):
    tmp = PRESETS_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(items, f, ensure_ascii=False, indent=2)
    os.replace(tmp, PRESETS_PATH)


def _adb_exe():
    for p in ADB_EXE_CANDIDATES:
        if os.path.exists(p):
            return p
    for name in ("adb", "adb.exe"):
        hit = shutil.which(name)
        if hit:
            return hit
    return "adb"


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
            return json.loads(f.read(4096).decode("utf-8", "replace")).get("ok") is True
    except Exception:
        return False


def studio_status():
    for port in STUDIO_PORTS:
        if _studio_health(port):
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
                [node, os.path.join("src", "server.js")],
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
        return json.loads(base64.urlsafe_b64decode(part))
    except Exception:
        return {}


def fetch_token_from_adb():
    # 从模拟器里把 Keep 已登录的 token 抠出来（需要 root）
    adb = _adb_exe()
    for dev in ADB_DEVICE_CANDIDATES:
        _run([adb, "connect", dev], timeout=8)
    rc, out, _ = _run([adb, "devices"])
    devs = []
    for line in out.decode("utf-8", "ignore").splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[1] == "device":
            devs.append(parts[0])
    if not devs:
        return {"ok": False, "error": "没连上模拟器：先把 MuMu 开起来，并在 Keep 里登录"}
    last = ""
    for dev in devs:
        base = [adb, "-s", dev]
        _run(base + ["root"], timeout=15)
        time.sleep(1.2)
        _run(base + ["shell", "rm -f /sdcard/_keep_ui.bin"], timeout=10)
        _run(base + ["shell",
                     "su -c 'cat /data/data/com.gotokeep.keep/files/mmkv/user_info' > /sdcard/_keep_ui.bin"],
             timeout=20)
        _run(base + ["shell",
                     "cp /data/data/com.gotokeep.keep/files/mmkv/user_info /sdcard/_keep_ui.bin"],
             timeout=20)
        tmp = os.path.join(tempfile.gettempdir(), "_keep_ui_%d.bin" % os.getpid())
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except Exception:
                pass
        _run(base + ["pull", "/sdcard/_keep_ui.bin", tmp], timeout=25)
        if not os.path.exists(tmp):
            last = "读不到 user_info（模拟器要先 root）"
            continue
        raw = open(tmp, "rb").read().decode("utf-8", "ignore")
        try:
            os.remove(tmp)
        except Exception:
            pass
        for tok in re.findall(r"eyJ[A-Za-z0-9_\-\.]{40,}", raw):
            info = token_info(tok)
            if "username" in info:
                _run(base + ["unroot"], timeout=10)
                return {"ok": True, "token": tok,
                        "name": info.get("username") or "Keep 账号",
                        "device": dev, "exp": info.get("exp"), "uid": info.get("_id")}
        last = "模拟器里没有已登录的 token（Keep 没登录？）"
    return {"ok": False, "error": last or "没拿到 token"}


# ---------------------------------------------------------------- 心率/分段合成

def synth_heart_rate(avg, maxhr, duration):
    try:
        avg = float(avg or 0)
    except Exception:
        avg = 0.0
    if avg <= 0:
        return None
    try:
        maxhr = float(maxhr or avg)
    except Exception:
        maxhr = avg
    maxhr = max(maxhr, avg)
    duration = max(int(duration or 0), 60)
    n = max(8, min(400, int(duration / 6.0)))
    step = duration / float(n)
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
        pts.append({"timestamp": t, "timeAxis": t, "beatsPerMinute": int(round(v))})
    # 只调中段，首尾坡道保留 → 最大值正好等于 maxhr，平均值贴近目标
    pts[-1]["beatsPerMinute"] = int(round(maxhr))
    mid = [p for p in pts[1:-1]]
    for _ in range(6):
        if not mid:
            break
        total = sum(p["beatsPerMinute"] for p in pts) / float(len(pts))
        delta = int(round(avg - total))
        if delta == 0:
            break
        for p in mid:
            p["beatsPerMinute"] = int(max(40, min(int(round(maxhr)), p["beatsPerMinute"] + delta)))
    vals = [p["beatsPerMinute"] for p in pts]
    raw = json.dumps(pts, separators=(",", ":")).encode("utf-8")
    return {"heartRates": base64.b64encode(gzip.compress(raw)).decode("ascii"),
            "averageHeartRate": round(sum(vals) / float(len(vals)), 1),
            "maxHeartRate": max(vals),
            "wearableDevices": []}


def synth_cross_km(distance_m, duration_s, cadence, region, laps=None):
    dist = float(distance_m or 0)
    dur = float(duration_s or 0)
    if dist <= 0 or dur <= 0:
        return None
    km = dist / 1000.0
    n = int(laps) if laps else int(math.ceil(km - 1e-9))
    n = max(1, n)
    seg_km = km / float(n)
    lat = (region or {}).get("startLatitude") or (region or {}).get("latitude")
    lon = (region or {}).get("startLongitude") or (region or {}).get("longitude")
    out = []
    d_acc = 0.0
    t_acc = 0.0
    steps_acc = 0.0
    for i in range(n):
        d_acc += seg_km
        seg_t = dur * (d_acc / km)
        seg_dur = max(seg_t - t_acc, 0.0)
        steps = (float(cadence) * seg_dur / 60.0) if cadence else None
        if steps:
            steps_acc += steps
        out.append({
            "id": None,
            "kmPace": int(round(seg_dur / seg_km)) if seg_km else 0,
            "kmNO": i + 1,
            "latitude": lat, "longitude": lon, "altitude": 0.0,
            "timestamp": int(round(seg_t * 1000)),
            "totalDistance": round(d_acc * 1000, 1),
            "totalDuration": round(seg_t, 1),
            "totalSteps": round(steps_acc, 1) if cadence else None,
            "averagePointsNum": 0.0, "averageAccuracyRadius": 0.0,
            "totalCalories": 0, "averageHeartRate": 0,
        })
        t_acc = seg_t
    return out


def apply_clone_fields(draft, model, fields):
    # 用户在表单里改的值覆盖草稿；留空的沿用源记录
    f = fields or {}
    dur = f.get("duration")
    if dur in ("", None):
        dur = draft.get("duration") or 0
    dur = max(1, int(round(float(dur))))
    km_in = f.get("distance")
    if km_in in ("", None):
        dist = float(draft.get("distance") or 0)
    else:
        dist = float(km_in)
    start = f.get("startTime")
    if start in ("", None):
        start = int(draft.get("startTime") or 0)
    else:
        start = int(start)
    draft["startTime"] = start
    draft["endTime"] = start + dur * 1000
    draft["duration"] = dur
    draft["distance"] = round(dist, 2)
    km = dist / 1000.0
    if km > 0:
        draft["averagePace"] = int(round(dur / km))
        draft["averageSpeed"] = round(km / (dur / 3600.0), 2)
    for key in ("calorie", "feel"):
        v = f.get(key)
        if v not in ("", None):
            draft[key] = int(round(float(v)))
    cad = f.get("cadence")
    if cad in ("", None):
        cad = draft.get("averageStepFrequency") or 0
    else:
        cad = float(cad)
        draft["averageStepFrequency"] = cad
    if cad:
        draft["totalSteps"] = int(round(float(cad) * dur / 60.0))
    hr_avg = f.get("hrAvg")
    hr_max = f.get("hrMax")
    if hr_avg not in ("", None):
        hr = synth_heart_rate(hr_avg, hr_max if hr_max not in ("", None) else hr_avg, dur)
        if hr:
            draft["heartRate"] = hr
    if km > 0:
        ck = synth_cross_km(dist, dur, cad, draft.get("region"), f.get("laps"))
        if ck:
            hr_fill = (draft.get("heartRate") or {}).get("averageHeartRate")
            if hr_fill:
                for item in ck:
                    item["averageHeartRate"] = hr_fill
            draft["crossKmPoints"] = ck
    if draft.get("specialDistancePoints") is None:
        draft["specialDistancePoints"] = []
    return draft


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # 安静一点
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        data = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        route = self.path.split("?")[0]
        if route in ("/", "/index.html"):
            self._send(200, render_page(), "text/html; charset=utf-8")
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
        elif self.path.split("?")[0] == "/api/studio/status":
            self._send(200, json.dumps(studio_status(), ensure_ascii=False))
        elif self.path == "/health":
            self._send(200, json.dumps({"ok": True, "fitdecode": fitdecode is not None,
                                        "version": APP_VERSION, "dataDir": DATA_DIR,
                                        "port": PORT}, ensure_ascii=False))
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

    def _do_clone(self, payload):
        token = payload.get("token")
        log_id = (payload.get("logId") or "").strip()
        shift = int(payload.get("shiftSec") or 0)
        write = bool(payload.get("write"))
        if not log_id:
            self._send(200, json.dumps({"error": "缺 logId"}, ensure_ascii=False))
            return
        st, body = call_keep(token, "GET", "/pd/v3/runninglog/" + log_id, None)
        if st != 200:
            self._send(200, json.dumps({"error": f"读源记录失败 HTTP {st}: {body[:200]}"}, ensure_ascii=False))
            return
        try:
            model = json.loads(body)["data"]
        except Exception:
            self._send(200, json.dumps({"error": "源记录 JSON 解析失败"}, ensure_ascii=False))
            return
        draft = build_clone_payload(model, shift)
        draft = apply_clone_fields(draft, model, payload.get("fields"))
        geo = draft.get("geoPoints") or ""
        out = {"draft": draft, "hasMap": bool(geo), "geoLen": len(geo)}
        if write:
            st2, body2 = call_keep(token, "POST", "/pd/v5/sportlog", draft)
            log_request("POST", "/pd/v5/sportlog(clone)", st2, body2)
            out["status"] = st2
            out["body"] = body2
            out["explain"] = explain_text(st2, body2)
        self._send(200, json.dumps(out, ensure_ascii=False))

    def _do_import(self, payload):
        """半自动导入：mode=prepare 推到手机并打开选择器；mode=finish 等记录出现。"""
        try:
            import keep_import
        except Exception as e:
            self._send(200, json.dumps({"error": "keep_import.py 加载失败: %s" % e}, ensure_ascii=False))
            return
        mode = (payload.get("mode") or "prepare").strip()
        token = (payload.get("token") or "").strip()
        start_ms = payload.get("startTime") or None
        if mode == "finish":
            try:
                ok, msg, rec = keep_import.finish(token, start_ms,
                                                  timeout=int(payload.get("timeout") or 300))
            except Exception as e:
                ok, msg, rec = False, "%s: %s" % (type(e).__name__, e), None
            log_request("POST", "/api/import/finish", 200 if ok else 500, msg[:400])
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
        tmp = os.path.join(tempfile.gettempdir(), "_keep_upload_" + safe)
        try:
            with open(tmp, "wb") as f:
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
        log_request("POST", "/api/import/prepare", 200 if ok else 500, msg[:400])
        self._send(200, json.dumps({"ok": ok, "msg": msg, "fileName": safe}, ensure_ascii=False))

    def do_POST(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(n) or b"{}")
        except Exception as e:
            self._send(400, json.dumps({"error": f"bad request: {e}"}))
            return

        try:
            if self.path == "/api/parse":
                raw = base64.b64decode(payload.get("b64") or "")
                parsed = parse_fit(raw)
                draft = build_payload_guess(parsed)
                self._send(200, json.dumps({"parsed": parsed, "draft": draft}, ensure_ascii=False))
            elif self.path == "/api/clone":
                self._do_clone(payload)
            elif self.path == "/api/import":
                self._do_import(payload)
            elif self.path == "/api/tokens/save":
                name = (payload.get("name") or "").strip() or "未命名账号"
                tok = (payload.get("token") or "").strip()
                if not tok.startswith("eyJ"):
                    self._send(200, json.dumps({"error": "token 看着不对（应以 eyJ 开头）"}, ensure_ascii=False))
                    return
                items = [a for a in load_accounts() if a.get("name") != name]
                info = token_info(tok)
                items.append({"name": name, "token": tok, "uid": info.get("_id"),
                              "exp": info.get("exp"), "savedAt": int(time.time())})
                save_accounts(items)
                self._send(200, json.dumps({"ok": True, "name": name}, ensure_ascii=False))
            elif self.path == "/api/tokens/delete":
                name = (payload.get("name") or "").strip()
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
                items = [p for p in load_presets() if p.get("name") != name]
                items.append({"name": name, "data": data, "savedAt": int(time.time())})
                save_presets(items)
                self._send(200, json.dumps({"ok": True, "name": name}, ensure_ascii=False))
            elif self.path == "/api/presets/delete":
                name = (payload.get("name") or "").strip()
                save_presets([p for p in load_presets() if p.get("name") != name])
                self._send(200, json.dumps({"ok": True}, ensure_ascii=False))
            elif self.path == "/api/payload/apply":
                draft = payload.get("draft") or {}
                if not isinstance(draft, dict) or not draft:
                    self._send(200, json.dumps({"error": "草稿是空的，先解析文件或读入草稿"}, ensure_ascii=False))
                    return
                try:
                    out = apply_clone_fields(dict(draft), {}, payload.get("fields") or {})
                except Exception as e:
                    self._send(200, json.dumps({"error": "%s: %s" % (type(e).__name__, e)}, ensure_ascii=False))
                    return
                self._send(200, json.dumps({"ok": True, "draft": out}, ensure_ascii=False))
            elif self.path == "/api/proxy":
                method = payload.get("method", "GET")
                path = payload.get("path", "/")
                st, body = call_keep(payload.get("token"), method, path, payload.get("body"))
                log_request(method, path, st, body)
                self._send(200, json.dumps({"status": st, "body": body}, ensure_ascii=False))
            else:
                self._send(404, json.dumps({"error": "not found"}))
        except Exception as e:
            self._send(200, json.dumps({"error": f"{type(e).__name__}: {e}"}, ensure_ascii=False))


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


def open_ui(url):
    """默认用 --app 模式打开：没有地址栏和标签页，看起来就是一个独立软件窗口。
    找不到 Chromium 浏览器、或设了 KEEP_TOOLBOX_UI=tab 时，退回普通浏览器标签页。"""
    if os.environ.get("KEEP_TOOLBOX_UI", "app").lower() != "tab":
        exe = _browser_exe()
        if exe:
            try:
                # 不要传 _STARTUPINFO：里面的 SW_HIDE 会把浏览器窗口藏起来
                proc = subprocess.Popen(
                    [exe, "--app=" + url, "--window-size=1180,900",
                     "--user-data-dir=" + os.path.join(DATA_DIR, "ui-profile"),
                     "--no-first-run", "--no-default-browser-check"],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
                )
                for _ in range(12):
                    time.sleep(0.25)
                    if proc.poll() is not None:
                        break  # 浏览器自己退出了，退回标签页
                else:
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
