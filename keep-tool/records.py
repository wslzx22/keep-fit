"""Keep 跑步列表和详情。调用方必须显式传入当前账号，读取失败时不切换账号。"""

import json
import math
import re
import time
import urllib.error
import urllib.request


LIST_PATH = "/pd/v3/stats/detail?dateUnit=all&type=running&lastDate=0"
_LOG_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
_TRANSIENT = {-1, 408, 500, 502, 503, 504}


def normalize_token(value):
    """兼容粘贴完整 Authorization 行、Bearer 值或单独的 token。"""
    token = value.strip() if isinstance(value, str) else ""
    token = re.sub(r"^Authorization[ \t]*:[ \t]*", "", token, flags=re.I)
    token = re.sub(r"^Bearer(?:[ \t]+|$)", "", token, flags=re.I)
    if not token:
        raise ValueError("请先选择账号或填写 token。")
    if not re.fullmatch(r"[!-~]+", token):
        raise ValueError("token 含空格、换行或其他无效字符，请重新粘贴。")
    return token


def _read_data(token, path, call_keep):
    # 只对暂时性的 GET 失败补一次请求。HTTP 200 也可能携带未登录等业务错误。
    token = normalize_token(token)
    for attempt in range(2):
        try:
            status, body = call_keep(token, "GET", path, None)
        except OSError:
            status, body = -1, ""
        try:
            doc = json.loads(body)
        except (TypeError, ValueError):
            doc = None
        result = doc if isinstance(doc, dict) else {}
        code = str(result.get("errorCode") or result.get("code") or 0)
        if status == 401 or code in ("401", "100010"):
            raise ValueError("当前账号的 token 已失效，请重新登录并更新 token。")
        if status == 429 or code == "429":
            raise ValueError("Keep 限制了请求频率，请稍后再试。")
        if status == 403 or code in ("403", "100059"):
            raise ValueError("Keep 拒绝访问，请检查当前账号的权限和登录状态。")
        if status not in _TRANSIENT or attempt:
            break
        time.sleep(0.35)

    # 不透传服务端正文，正文可能含有账号信息、完整运动数据或请求头。
    if status == -1:
        raise ValueError("连接 Keep 超时或网络异常，请检查网络后重试。")
    if status != 200:
        raise ValueError(f"读取 Keep 记录失败（HTTP {status}）。")
    if not isinstance(doc, dict):
        raise ValueError("Keep 返回的数据无法解析，请稍后重试。")
    if result.get("ok") is False or result.get("success") is False or code not in ("0", "200"):
        detail = f"（错误码 {code}）" if code.isdigit() and code != "0" else ""
        raise ValueError(f"Keep 未能返回记录{detail}，请检查账号并重试。")
    if result.get("data") is None:
        raise ValueError("Keep 未返回记录数据，请检查登录状态或稍后重试。")
    return result["data"]


def _number(value):
    try:
        n = float(value)
    except (ValueError, TypeError, OverflowError):
        return None
    return n if math.isfinite(n) else None


def _summary(entry):
    if not isinstance(entry, dict):
        return None
    stats = entry.get("stats")
    stats = stats if isinstance(stats, dict) else entry
    identifier = stats.get("id") or stats.get("logId") or entry.get("logId") or entry.get("id")
    if not identifier or not _LOG_ID.fullmatch(str(identifier)):
        return None
    vendor = stats.get("vendor")
    vendor = vendor if isinstance(vendor, dict) else {}
    return {
        "id": str(identifier),
        "startTime": _number(stats.get("startTime")),
        "distance": _number(stats.get("distance")),
        "vendor": {k: vendor[k] for k in ("source", "genre", "deviceModel")
                   if isinstance(vendor.get(k), str)},
    }


def read_records(token, call_keep):
    """规范化分组、扁平两种列表，区分确实为空和返回结构已变化。"""
    data = _read_data(token, LIST_PATH, call_keep)
    groups = data.get("records", data.get("logs")) if isinstance(data, dict) else data
    if not isinstance(groups, list):
        raise ValueError("无法识别 Keep 的跑步列表格式，请稍后重试。")
    rows = {}
    malformed = False
    for group in groups:
        entries = group.get("logs", [group]) if isinstance(group, dict) else [group]
        if not isinstance(entries, list):
            malformed = True
            continue
        for entry in entries:
            row = _summary(entry)
            if row is None:
                malformed = True
                continue
            rows.setdefault(row["id"], row)
    if malformed and not rows:
        raise ValueError("Keep 返回了数据，但未找到有效的跑步记录 ID。")
    return sorted(rows.values(), key=lambda row: row["startTime"] or 0, reverse=True)


def read_record(token, log_id, call_keep):
    """按 ID 读取原始记录，防止将空响应、错误对象或其他记录当成克隆源。"""
    identifier = str(log_id or "").strip()
    if not _LOG_ID.fullmatch(identifier):
        raise ValueError("源记录 ID 无效，请重新选择记录。")
    model = _read_data(token, "/pd/v3/runninglog/" + identifier, call_keep)
    if not isinstance(model, dict) or not model:
        raise ValueError("未找到源记录，请确认它属于当前账号。")
    actual_id = model.get("logId") or model.get("id")
    if actual_id and str(actual_id) != identifier:
        raise ValueError("返回的记录 ID 不匹配，请重新拉取列表。")
    if any((_number(model.get(k)) or 0) <= 0 for k in ("startTime", "duration")):
        raise ValueError("源记录缺少开始时间或时长，请重新选择。")
    return model


# ---------------------------------------------------------------- Keep API

def _decode(raw: bytes) -> str:
    """Keep 有些响应是 GBK，先按 UTF-8 严格解，失败再回退 GBK。"""
    for enc in ("utf-8", "gbk", "gb18030"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "replace")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def call_keep(token, method, path, body_obj):
    valid = (method == "GET" and (path == LIST_PATH or re.fullmatch(r"/pd/v3/runninglog/[A-Za-z0-9_-]{1,128}", path))
             or method == "POST" and path == "/pd/v5/sportlog")
    if not valid:
        raise ValueError("无效的运动记录接口")
    url = "https://api.gotokeep.com" + path
    data = None
    if body_obj is not None:
        data = json.dumps(body_obj, ensure_ascii=False).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "okhttp/4.9.0",
    }
    headers["Authorization"] = "Bearer " + normalize_token(token)
    req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
    try:
        with urllib.request.build_opener(_NoRedirect).open(req, timeout=15 if method == "GET" else 40) as r:
            return r.status, _decode(r.read())
    except urllib.error.HTTPError as e:
        return e.code, _decode(e.read())
    except OSError:
        return -1, ""
