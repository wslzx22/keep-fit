// Shared validation and piecewise linear interpolation for FIT and Keep.
export function optionalMetric(value, label, min, max, integer = false) {
  if (value == null || value === '') return undefined;
  const n = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw new RangeError(`${label}应为 ${min}–${max} 之间的${integer ? '整数' : '数值'}`);
  }
  return n;
}

export function validateProfile(profile, duration) {
  const result = {};
  for (const [key, label, min, max] of [['hr', '心率', 1, 254], ['alt', '海拔', -500, 12606.8]]) {
    const points = profile?.[key];
    if (points == null) continue;
    if (!Array.isArray(points) || points.length < 2 || points.length > 32) {
      throw new RangeError(`${label}曲线需要 2–32 个节点`);
    }
    let last = -1;
    for (const point of points) {
      if (!Array.isArray(point) || point.length !== 2 || !Number.isInteger(point[0]) ||
          point[0] <= last || (key === 'hr' && !Number.isInteger(point[1])) ||
          !Number.isFinite(point[1]) || point[1] < min || point[1] > max) {
        throw new RangeError(`${label}节点数值无效或时间没有递增`);
      }
      last = point[0];
    }
    if (points[0][0] !== 0 || last !== duration) throw new RangeError(`${label}曲线需覆盖从 0 到 ${duration} 秒`);
    result[key] = points;
  }
  return result;
}

export function valueAt(points, seconds) {
  if (seconds <= points[0][0]) return points[0][1];
  if (seconds >= points.at(-1)[0]) return points.at(-1)[1];
  let left = 0;
  let right = points.length - 1;
  while (right - left > 1) {
    const mid = Math.floor((left + right) / 2);
    if (points[mid][0] <= seconds) left = mid;
    else right = mid;
  }
  const [t0, y0] = points[left];
  const [t1, y1] = points[right];
  return y0 + ((seconds - t0) / (t1 - t0)) * (y1 - y0);
}
