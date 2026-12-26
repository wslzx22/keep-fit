"""FIT 与 Keep 的运动曲线。内部时间都是相对起点的秒数，海拔单位为米。"""

import base64
import gzip
import io
import json
import math
import zlib
from bisect import bisect_right


# 海拔分段沿用 Keep 的 crossKmPoints[].altitude。altitudePoints 和
# trainingLoad 是扩展字段，客户端是否展示取决于 Keep 版本。
ALT_KEYS = ("altitudePoints", "altitudes", "altitude", "elevationPoints")
LOAD_KEYS = ("trainingLoad", "exerciseLoad", "sportLoad")
EXTRA_FIELDS = ALT_KEYS + LOAD_KEYS + (
    "minAltitude", "maxAltitude", "totalAscent", "totalDescent",
)
MAX_SAMPLES = 100_000
MAX_DECODED = 12 * 1024 * 1024
RANGES = {"hr": (1, 254), "alt": (-500, 12606.8)}


def _number(value):
    if isinstance(value, bool):
        return None
    try:
        v = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return v if math.isfinite(v) else None


def checked(value, label, low, high, *, integer=False):
    v = _number(value)
    if v is None or not low <= v <= high or (integer and not v.is_integer()):
        raise ValueError(f"{label}请填 {low} 到 {high} 之间的" + ("整数" if integer else "数值"))
    return int(v) if integer else v


def fit_session_metrics(session):
    """路线工坊将 Keep 的主观用力 1–30 映射到 FIT workout_rpe 0–100。"""
    rpe = _number(session.get("workout_rpe"))
    feel = None
    if rpe is not None and 0 <= rpe <= 100:
        feel = max(1, math.floor(rpe * 0.3 + 0.5))
    # workout_feel 是心情好坏，和主观用力方向不同，不能把它直接当 RPE。
    load = _number(session.get("training_load_peak"))
    return {"feel": feel, "workoutFeel": session.get("workout_feel"),
            "trainingLoad": load if load is not None and 0 <= load <= 32767 else None}


def _unpack(raw):
    """兼容明文数组和已有的 gzip + base64 心率；限制不可信草稿的解压大小。"""
    if isinstance(raw, str):
        if len(raw) > MAX_DECODED:
            return []
        try:
            packed = base64.b64decode(raw)
            with gzip.GzipFile(fileobj=io.BytesIO(packed)) as stream:
                decoded = stream.read(MAX_DECODED + 1)
            if len(decoded) > MAX_DECODED:
                return []
            raw = json.loads(decoded)
        except (ValueError, OSError, EOFError, RecursionError, zlib.error):
            return []
    return raw if isinstance(raw, list) and len(raw) <= MAX_SAMPLES else []


def _samples(rows, kind, duration):
    """秒数相同的采样保留最后一个有效值。0 海拔是有效值。"""
    low, high = RANGES[kind]
    values = {}
    for t, value in rows:
        t, v = _number(t), _number(value)
        if t is not None and 0 <= t <= duration and v is not None and low <= v <= high:
            values[t] = math.floor(v + 0.5) if kind == "hr" else round(v, 3)
    return [[int(t) if t.is_integer() else t, values[t]] for t in sorted(values)]


def fit_samples(points, duration):
    return {key: _samples(((p.get("timeAxis"), p.get(key)) for p in points),
                          key, duration) for key in ("hr", "alt")}


def fit_split_times(points, distance, duration, bounds):
    """用 FIT 的累计米数反查过公里线时刻，在相邻记录之间插值。"""
    axis = [(0, 0)]
    for p in points:
        d, t = _number(p.get("dist")), _number(p.get("timeAxis"))
        if (d is not None and t is not None and axis[-1][0] < d < distance
                and axis[-1][1] < t < duration):
            axis.append((d, t))
    axis.append((distance, duration))
    timeline = Curve(axis)
    return [timeline.at(bound * 1000) for bound in bounds]


def _rows(raw, kind):
    key = "beatsPerMinute" if kind == "hr" else "altitude"
    for item in _unpack(raw):
        if isinstance(item, dict):
            yield item.get("timeAxis", item.get("timestamp")), item.get(key, item.get("value"))
        elif isinstance(item, list) and len(item) == 2:
            yield item


def _split_time(item, duration):
    sec = _number(item.get("totalDuration"))
    if sec is None:
        ms = _number(item.get("timestamp"))
        if ms is not None:
            sec = ms / 1000
    return sec if sec is not None and 0 <= sec <= duration else None


def source_samples(draft, kind):
    dur = _number(draft.get("duration")) or 0
    if kind == "hr":
        hr = draft.get("heartRate")
        raw = hr.get("heartRates") if isinstance(hr, dict) else hr
        return _samples(_rows(raw, kind), kind, dur)
    for key in ALT_KEYS:
        raw = draft.get(key)
        if isinstance(raw, dict):
            raw = raw.get("altitudes") or raw.get("points")
        points = _samples(_rows(raw, kind), kind, dur)
        if points:
            return points
    # 有些记录只在各公里的终点包含海拔。
    splits = draft.get("crossKmPoints")
    if isinstance(splits, list):
        return _samples(((_split_time(s, dur), s.get("altitude"))
                         for s in splits if isinstance(s, dict)), kind, dur)
    return []


def _preview(points):
    """只缩减响应中的预览，保留每个区间峰谷和首尾样本。"""
    if len(points) <= 512:
        return points
    result = [points[0]]
    stride = math.ceil((len(points) - 2) / 255)
    for i in range(1, len(points) - 1, stride):
        portion = points[i:min(len(points) - 1, i + stride)]
        low = min(portion, key=lambda p: p[1])
        high = max(portion, key=lambda p: p[1])
        result.extend(sorted([low, high]) if low != high else [low])
    return result + [points[-1]]


def load_value(draft):
    for key in LOAD_KEYS:
        value = _number(draft.get(key))
        if value is not None:
            return value
    return None


def profile_preview(draft):
    return {"duration": draft.get("duration"), "feel": draft.get("feel"),
            "trainingLoad": load_value(draft),
            "hr": _preview(source_samples(draft, "hr")),
            "alt": _preview(source_samples(draft, "alt"))}


class Curve:
    """相邻节点线性插值，用梯形积分按实际用时计算每公里的平均心率。"""
    def __init__(self, points):
        self.times, self.values = zip(*points)
        self.areas = [self.times[0] * self.values[0]]
        for i in range(1, len(points)):
            dt = self.times[i] - self.times[i - 1]
            self.areas.append(self.areas[-1] + dt * (self.values[i - 1] + self.values[i]) / 2)

    def at(self, t):
        i = bisect_right(self.times, t)
        if not i or i == len(self.times):
            return self.values[0 if not i else -1]
        fraction = (t - self.times[i - 1]) / (self.times[i] - self.times[i - 1])
        return self.values[i - 1] + fraction * (self.values[i] - self.values[i - 1])

    def area(self, t):
        i = max(0, bisect_right(self.times, t) - 1)
        return self.areas[i] + (t - self.times[i]) * (self.values[i] + self.at(t)) / 2


def custom_samples(nodes, kind, duration):
    label = "心率" if kind == "hr" else "海拔"
    if not isinstance(nodes, list) or not 2 <= len(nodes) <= 4096:
        raise ValueError(f"{label}曲线需要 2 到 4096 个节点")
    points = []
    for node in nodes:
        if not isinstance(node, list) or len(node) != 2:
            raise ValueError(f"{label}节点需要时间和数值")
        t = checked(node[0], label + "节点秒数", 0, duration, integer=True)
        v = checked(node[1], label, *RANGES[kind], integer=kind == "hr")
        if points and t <= points[-1][0]:
            raise ValueError(f"{label}节点时间必须严格递增")
        points.append((t, v))
    if points[0][0] != 0 or points[-1][0] != duration:
        raise ValueError(f"{label}曲线需覆盖从 0 到 {duration} 秒")
    curve = Curve(points)
    # 长运动控制输出体积；即便不在采样时刻，也保留用户指定的峰谷。
    times = set(range(0, duration, max(1, math.ceil(duration / 3600))))
    times.update(curve.times)
    times.add(duration)
    return _samples(((t, curve.at(t)) for t in times), kind, duration)


def rescale(points, old_duration, duration, kind):
    return _samples(((round(t * duration / old_duration, 3), v) for t, v in points),
                    kind, duration) if old_duration else []


def heart_payload(points, duration):
    rows = [{"timestamp": t, "timeAxis": t, "beatsPerMinute": v} for t, v in points]
    raw = json.dumps(rows, separators=(",", ":")).encode("utf-8")
    mean = Curve(points).area(duration) / duration if duration else points[0][1]
    return {"heartRates": base64.b64encode(gzip.compress(raw, mtime=0)).decode("ascii"),
            "averageHeartRate": round(mean, 1), "maxHeartRate": max(v for _, v in points),
            "wearableDevices": []}


def set_altitude(draft, points):
    for key in ALT_KEYS:
        draft.pop(key, None)
    draft["altitudePoints"] = [{"timestamp": t, "timeAxis": t, "altitude": v} for t, v in points]
    values = [v for _, v in points]
    diffs = [b - a for a, b in zip(values, values[1:])]
    draft.update(minAltitude=min(values), maxAltitude=max(values),
                 totalAscent=round(sum(max(0, d) for d in diffs), 3),
                 totalDescent=round(sum(max(0, -d) for d in diffs), 3))


def update_splits(splits, duration, hr=None, alt=None, *, cadence=None, calorie=None):
    """只更新指定指标，保留原有分段坐标及其余字段。"""
    if not isinstance(splits, list):
        return splits
    heart, height = Curve(hr) if hr else None, Curve(alt) if alt else None
    previous = 0
    result = []
    for i, original in enumerate(splits):
        if not isinstance(original, dict):
            result.append(original)
            continue
        split = dict(original)
        end = _split_time(split, duration)
        if end is None:
            end = duration * (i + 1) / len(splits)
        if heart and end > previous:
            mean = (heart.area(end) - heart.area(previous)) / (end - previous)
            split["averageHeartRate"] = math.floor(mean + 0.5)
        if height:
            split["altitude"] = round(height.at(end), 3)
        if cadence is not None:
            split["totalSteps"] = round(cadence * end / 60, 1)
        if calorie is not None and duration:
            split["totalCalories"] = round(calorie * end / duration) - round(calorie * previous / duration)
        previous = end
        result.append(split)
    return result
