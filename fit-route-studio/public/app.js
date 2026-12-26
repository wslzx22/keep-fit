// Browser UI. Uses a locally vendored Leaflet (CDN is unavailable on some
// networks — that used to leave the map completely blank) and the shared geo
// module for distances / coordinate conversion, so browser and server agree.

import { haversine, smoothRing, wgs84ToGcj02, gcj02ToWgs84 } from '/src/core/geo.js';
import { MODES } from '/src/core/simulate.js';
import { initKeep } from './keep.js';

const $ = (id) => document.getElementById(id);

// Tile sources. Everything listed here was reachable from the machine this was
// written on; `gcj` marks the sources whose tiles are in GCJ-02 (Mars)
// coordinates, so clicks must be shifted back to WGS-84 before being stored or
// written into a FIT file.
//
// `nativeMax` is the deepest level the *provider* actually has data for (probed
// tile by tile): Amap satellite/road stop at 18 and answer 19+ with an upscaled
// copy or a fully transparent tile, Esri imagery goes to 19 here. Past that
// level Leaflet has to upscale — so the layer is capped at `nativeMax` and the
// map itself is allowed to zoom further, which is what makes "zoom to the max"
// work instead of turning white.
//
// Esri's *street* tiles answer 200 with a "Map data not yet available"
// placeholder over much of China, and its Transportation/Boundaries overlays are
// blank here (transparent 875B PNGs) — kept as fallbacks, never as the default.
const SOURCES = {
  amap_hybrid: {
    url: 'https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}',
    overlay: {
      // style=8 is Amap's transparent road + label layer meant to sit on style=6.
      url: 'https://webst0{s}.is.autonavi.com/appmaptile?style=8&x={x}&y={y}&z={z}',
      opacity: 1,
      nativeMax: 18,
    },
    attribution: '&copy; 高德地图（卫星 + 路网）',
    nativeMax: 18,
    subdomains: ['1', '2', '3', '4'],
    gcj: true,
  },
  amap: {
    url: 'https://wprd0{s}.is.autonavi.com/appmaptile?style=7&x={x}&y={y}&z={z}',
    attribution: '&copy; 高德地图',
    nativeMax: 18,
    subdomains: ['1', '2', '3', '4'],
    gcj: true,
  },
  amap_sat: {
    url: 'https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}',
    attribution: '&copy; 高德地图',
    nativeMax: 18,
    subdomains: ['1', '2', '3', '4'],
    gcj: true,
  },
  esri_sat: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics',
    nativeMax: 19,
    gcj: false,
  },
  esri: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
    attribution: '&copy; Esri, HERE, Garmin, OpenStreetMap contributors',
    nativeMax: 19,
    gcj: false,
  },
  osm: {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    nativeMax: 19,
    gcj: false,
  },
};

// Zoom the map freely up to 22; each layer caps itself at its provider's native
// level, so Leaflet upscales the deepest real tile instead of asking for blank
// ones (asking for z19+ tiles is what used to "break" the satellite view).
const MAX_ZOOM = 22;

const PRESET_KEY = 'fit-route-studio.presets';
const state = { route: [], source: 'amap_hybrid', editing: false };
const routeProfile = new window.ProfileEditor($('routeProfile'), { duration: profileDuration, onChange: () => {} });
const map = L.map('map', { zoomControl: true, preferCanvas: true, maxZoom: MAX_ZOOM }).setView([30.483, 114.305], 16);
let tileLayer = null;
let overlayLayer = null;
let polyline = null;
let closeLayer = null;
let markerLayers = [];
let tileErrors = 0;

function sourceInfo() {
  return SOURCES[state.source];
}

function toDisplay(point) {
  if (!sourceInfo().gcj) return [point.lat, point.lng];
  const [lat, lng] = wgs84ToGcj02(point.lat, point.lng);
  return [lat, lng];
}

function fromDisplay(latlng) {
  if (!sourceInfo().gcj) return { lat: latlng.lat, lng: latlng.lng };
  const [lat, lng] = gcj02ToWgs84(latlng.lat, latlng.lng);
  return { lat, lng };
}

function applySource(key) {
  if (!SOURCES[key]) key = 'amap_hybrid';
  state.source = key;
  $('source').value = key;
  const source = SOURCES[key];
  if (tileLayer) map.removeLayer(tileLayer);
  if (overlayLayer) map.removeLayer(overlayLayer);
  overlayLayer = null;
  tileErrors = 0;
  $('tileHint').hidden = true;
  const options = {
    attribution: source.attribution,
    maxZoom: MAX_ZOOM,
    maxNativeZoom: source.nativeMax,
    subdomains: source.subdomains || 'abc',
    crossOrigin: true,
  };
  tileLayer = L.tileLayer(source.url, options).addTo(map);
  // Satellite imagery without a label overlay is hard to draw on: the hybrid
  // source stacks Amap's transparent road/label tiles on top of the imagery.
  if (source.overlay) {
    overlayLayer = L.tileLayer(source.overlay.url, {
      ...options,
      maxNativeZoom: source.overlay.nativeMax ?? source.nativeMax,
      attribution: '',
      opacity: source.overlay.opacity ?? 1,
      zIndex: 3,
    }).addTo(map);
  }
  tileLayer.on('tileerror', () => {
    tileErrors += 1;
    // A handful of errors is normal (missing tiles at the edge); a run of them
    // means the host itself is unreachable.
    if (tileErrors >= 6) $('tileHint').hidden = false;
  });
  $('gcjHint').hidden = !source.gcj;
  updateZoomHint();
  paintLocation();
  redraw();
}

// Tell the user when they are past the provider's real resolution, otherwise an
// upscaled (softer) picture looks like a bug. The road/label overlay is faded in
// the same situation: at 4x upscale the labels turn into grey blobs and hide the
// imagery you are trying to draw on.
function updateZoomHint() {
  const el = $('zoomHint');
  const source = sourceInfo();
  const zoom = map.getZoom();
  const past = zoom > source.nativeMax;
  if (past) {
    el.hidden = false;
    el.textContent =
      `当前 ${zoom} 级：这个图源原生最高 ${source.nativeMax} 级，现在是把 ${source.nativeMax} 级的瓦片放大显示（能继续放大，但不会更清楚），路网注记已自动调淡。` +
      `要真正的 ${zoom} 级细节，换「Esri 卫星（原生 19 级，无路名）」。`;
  } else {
    el.hidden = true;
  }
  if (overlayLayer) overlayLayer.setOpacity(past ? 0.35 : (source.overlay?.opacity ?? 1));
}

function setStatus(text, kind = '') {
  const el = $('status');
  el.textContent = text;
  el.className = `status${kind ? ' ' + kind : ''}`;
}

function redraw() {
  if (polyline) {
    map.removeLayer(polyline);
    polyline = null;
  }
  if (closeLayer) {
    map.removeLayer(closeLayer);
    closeLayer = null;
  }
  markerLayers.forEach((layer) => map.removeLayer(layer));
  markerLayers = [];

  if (!state.route.length) {
    updateDistance();
    return;
  }
  const autoClose = $('autoClose').checked;
  const smooth = $('closeMode').value === 'smooth';
  let latlngs = state.route.map(toDisplay);
  if (autoClose && state.route.length >= 3 && smooth) {
    // Show the spline that will actually be written, so what you see is what
    // ends up in the FIT (no surprise straight chord across the last stretch).
    try {
      latlngs = smoothRing(state.route, 8).map(toDisplay);
    } catch {
      latlngs = state.route.map(toDisplay);
    }
    polyline = L.polyline(latlngs, { color: '#2f6df6', weight: 4, opacity: 0.9 }).addTo(map);
  } else {
    polyline = L.polyline(latlngs, { color: '#2f6df6', weight: 4, opacity: 0.9 }).addTo(map);
    if (autoClose && state.route.length >= 3) {
      // Straight closure: draw the chord itself, dashed, before it is exported.
      const a = state.route[state.route.length - 1];
      const b = state.route[0];
      closeLayer = L.polyline([toDisplay(a), toDisplay(b)], {
        color: '#d64545',
        weight: 3,
        opacity: 0.75,
        dashArray: '7 7',
      }).addTo(map);
    }
  }
  const marked = state.route;
  const last = marked.length - 1;
  marked.forEach((point, index) => {
    const at = toDisplay(point);
    const isStart = index === 0;
    const isEnd = index === last && last > 0;
    const marker = L.circleMarker(at, {
      radius: isStart || isEnd ? 7 : 4,
      color: isStart ? '#1f8a4c' : isEnd ? '#d64545' : '#2f6df6',
      fillColor: isStart ? '#1f8a4c' : isEnd ? '#d64545' : '#ffffff',
      fillOpacity: 1,
      weight: 2,
    }).addTo(map);
    // Alt+click a point removes it (the locked map makes grabbing points easy).
    marker.on('click', (event) => {
      if (!event.originalEvent || !event.originalEvent.altKey) return;
      L.DomEvent.stopPropagation(event);
      state.route.splice(index, 1);
      redraw();
    });
    markerLayers.push(marker);
  });
  updateDistance();
}

function updateDistance() {
  const autoClose = $('autoClose')?.checked ?? true;
  const smooth = autoClose && $('closeMode').value === 'smooth' && state.route.length >= 3;
  const points = smooth ? smoothRing(state.route, 4) : state.route;
  let total = 0;
  for (let i = 1; i < points.length; i += 1) total += haversine(points[i - 1], points[i]);
  if (autoClose && !smooth && points.length > 1) total += haversine(points.at(-1), points[0]);
  const label = total >= 1000 ? `${(total / 1000).toFixed(2)} km` : `${Math.round(total)} 米`;
  $('distance').textContent = `${label}（${autoClose ? '闭合后' : '未闭合'}） · ${state.route.length} 个点`;
  state.lapMeters = total;
  refreshTotals();
}

function profileDuration() {
  const estimate = state.lapMeters * lapCount() / MODES[$('mode').value].speed;
  return Math.max(1, Math.round(Number($('duration').value) || estimate || 1200));
}

function refreshTotals() {
  const total = (state.lapMeters || 0) * lapCount();
  $('lapTotal').textContent = total ? `${lapCount()} 圈共 ${(total / 1000).toFixed(2)} km` : '画好路线后显示总里程。';
  for (const el of $('lapToggles').querySelectorAll('[data-km]')) {
    el.textContent = total ? ` · ${(state.lapMeters * Number(el.dataset.km) / 1000).toFixed(2)} km` : '';
  }
  const t = profileDuration();
  const text = `${Math.floor(t / 60)} 分 ${t % 60} 秒`;
  $('durationHint').textContent = $('duration').value ? `总时长 ${text}` :
    total ? `按当前路线估算为 ${text}。可直接输入实际秒数。` : '曲线暂按 20 分钟预览，画好路线后自动适配。';
  routeProfile.refresh();
}

/* -------------------------- editing mode -------------------------- */

// While editing the map is locked (no drag), so a click lands where the user
// aims instead of nudging the map. Shift+drag is the escape hatch to pan.
function setEditing(on) {
  state.editing = Boolean(on);
  const button = $('editToggle');
  button.textContent = state.editing ? '结束编辑' : '开始编辑';
  button.classList.toggle('on', state.editing);
  document.body.classList.toggle('editing', state.editing);
  const method = state.editing ? 'disable' : 'enable';
  map.dragging[method]();
  map.doubleClickZoom[method]();
  map.boxZoom[method]();
  $('editHint').textContent = state.editing
    ? '编辑中：地图已锁定。点地图打点；Alt+点圆点删除该点；Ctrl+Z 撤回上一点；按住 Shift 拖动可临时平移。'
    : '「开始编辑」后地图锁定，点地图即可打点；缩放用左上角 +/-，按住 Shift 拖动可临时平移。';
}

map.on('click', (event) => {
  if (!state.editing) {
    setStatus('先点「开始编辑」再打点（锁定地图后才不会点歪）');
    return;
  }
  state.route.push(fromDisplay(event.latlng));
  redraw();
});

$('editToggle').addEventListener('click', () => setEditing(!state.editing));

// 收尾方式改了立刻重画，免得「看到的圈」和「导出的圈」不是同一条线。
$('autoClose').addEventListener('change', redraw);
$('closeMode').addEventListener('change', redraw);

// Shift = temporary pan, even while locked.
window.addEventListener('keydown', (event) => {
  if (event.key !== 'Shift' || !state.editing) return;
  map.dragging.enable();
});
window.addEventListener('keyup', (event) => {
  if (event.key !== 'Shift' || !state.editing) return;
  map.dragging.disable();
});

window.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
    if (!state.route.length) return;
    event.preventDefault();
    state.route.pop();
    redraw();
  }
});

/* -------------------------- geolocation -------------------------- */

let locationMarker = null;
let locationCircle = null;
let lastFix = null;

// Watch the position for a few seconds and keep the tightest fix. A single
// getCurrentPosition() usually returns a coarse network fix and never improves,
// which reads as "定位不准"; sampling lets the GPS/Wi-Fi triangulation settle.
function sampleFix(ms = 6000, options = { enableHighAccuracy: true, maximumAge: 0, timeout: 12_000 }) {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('这个浏览器不支持定位。'));
      return;
    }
    let best = null;
    let lastError = null;
    let stopped = false;
    let watchId = null;
    const finish = () => {
      if (stopped) return;
      stopped = true;
      if (watchId !== null) navigator.geolocation.clearWatch(watchId);
      if (best) resolve(best);
      else reject(lastError || { code: 2 });
    };
    watchId = navigator.geolocation.watchPosition(
      (position) => {
        if (stopped) return;
        const fix = {
          lat: position.coords.latitude,
          lng: position.coords.longitude,
          accuracy: position.coords.accuracy || 0,
        };
        if (!best || (fix.accuracy || 1e9) < (best.accuracy || 1e9)) {
          best = fix;
          lastFix = fix;
          paintLocation(false);
        }
      },
      (error) => {
        lastError = error;
        // Permission denied will not improve by waiting.
        if (!best && error.code === 1) finish();
      },
      options,
    );
    setTimeout(finish, ms);
  });
}

// The fix is WGS-84, the base map may be GCJ-02: always project before drawing,
// otherwise the marker (and the "use as start" point) lands 50–500 m off.
function paintLocation(focus = false) {
  if (!lastFix) return;
  const display = toDisplay(lastFix);
  if (focus) map.setView(display, Math.max(map.getZoom(), 17));
  if (locationMarker) map.removeLayer(locationMarker);
  if (locationCircle) map.removeLayer(locationCircle);
  locationCircle = null;
  if (lastFix.accuracy > 0) {
    locationCircle = L.circle(display, {
      radius: lastFix.accuracy,
      color: '#2f6df6',
      weight: 1,
      opacity: 0.6,
      fillColor: '#2f6df6',
      fillOpacity: 0.08,
    }).addTo(map);
  }
  locationMarker = L.circleMarker(display, {
    radius: 6,
    color: '#ffffff',
    weight: 2,
    fillColor: '#2f6df6',
    fillOpacity: 1,
  })
    .addTo(map)
    .bindPopup(
      `当前位置${lastFix.accuracy ? `（±${Math.round(lastFix.accuracy)} 米）` : ''}`,
    );
}

async function locate() {
  const status = $('locStatus');
  if (!navigator.geolocation) {
    status.textContent = '这个浏览器不支持定位。';
    return;
  }
  status.textContent =
    '正在定位…最多取 6 秒，挑最准的一次（地址栏左侧可以允许定位权限；页面需在 localhost 或 https 下）';
  let fix = null;
  try {
    fix = await sampleFix(6000);
  } catch (error) {
    const reasons = {
      1: '你拒绝了定位权限（点地址栏左侧的图标可以重新允许）',
      2: '系统定位服务取不到位置',
      3: '定位超时',
    };
    status.textContent = `定位失败：${reasons[error.code] || error.message || error}`;
    return;
  }

  lastFix = fix;
  paintLocation(true);
  let text = `已定位：${fix.lat.toFixed(6)}, ${fix.lng.toFixed(6)}`;
  if (fix.accuracy) text += `，精度 ±${Math.round(fix.accuracy)} 米`;
  if (state.editing && state.route.length === 0) {
    state.route.push({ lat: fix.lat, lng: fix.lng });
    redraw();
    text += '，已作为起点';
  }
  if (fix.accuracy > 100) text += '（精度较差，靠近窗口或用手机热点再试一次）';
  status.textContent = text;
}

$('locate').addEventListener('click', locate);

/* -------------------------- per-lap offsets -------------------------- */

function lapCount() {
  return Math.max(1, Math.min(50, Math.round(Number($('loopCount').value) || 1)));
}

function renderLapToggles() {
  const box = $('lapToggles');
  const count = lapCount();
  box.innerHTML = '';
  if (count < 2) box.innerHTML = '<span class="hint">只有 1 圈，没有圈间偏移可设。</span>';
  for (let lap = 1; lap < count; lap += 1) {
    const label = document.createElement('label');
    label.className = 'lap-toggle';
    label.innerHTML = `<input type="checkbox" data-lap="${lap}" checked><span>第 ${lap + 1} 圈<span data-km="${lap + 1}"></span></span>`;
    box.append(label);
  }
  applyJitterMode();
  refreshTotals();
}

function applyJitterMode() {
  const off = $('jitterMode').value === 'off';
  $('jitter').disabled = off;
  $('lapToggles').classList.toggle('disabled', off);
  $('lapToggles').querySelectorAll('input[type="checkbox"]').forEach((input) => {
    input.disabled = off;
  });
}

/** [false, true, false, ...] indexed by lap; index 0 is always off. */
function lapOffsets() {
  const count = lapCount();
  const list = new Array(count).fill(true);
  list[0] = false;
  $('lapToggles')
    .querySelectorAll('input[type="checkbox"]')
    .forEach((input) => {
      const lap = Number(input.dataset.lap);
      if (lap >= 0 && lap < count) list[lap] = input.checked;
    });
  return list;
}

$('jitterMode').addEventListener('change', applyJitterMode);
$('loopCount').addEventListener('input', renderLapToggles);
$('loopCount').addEventListener('change', renderLapToggles);
$('duration').addEventListener('input', refreshTotals);
$('mode').addEventListener('change', refreshTotals);

$('source').addEventListener('change', (event) => applySource(event.target.value));
map.on('zoomend', updateZoomHint);

$('undo').addEventListener('click', () => {
  state.route.pop();
  redraw();
});

$('clear').addEventListener('click', () => {
  state.route = [];
  redraw();
  setStatus('');
});

$('gpx').addEventListener('change', async (event) => {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const doc = new DOMParser().parseFromString(text, 'text/xml');
    const nodes = Array.from(doc.querySelectorAll('trkpt, rtept'));
    const points = nodes
      .map((node) => ({ lat: Number(node.getAttribute('lat')), lng: Number(node.getAttribute('lon')) }))
      .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
    if (points.length < 2) throw new Error('GPX 中没有找到轨迹点');
    state.route = points;
    redraw();
    map.fitBounds(points.map(toDisplay), { padding: [16, 16] });
    setStatus(`已导入 ${points.length} 个轨迹点`, 'ok');
  } catch (error) {
    setStatus(error.message, 'error');
  }
  event.target.value = '';
});

/* -------------------------- tabs -------------------------- */

function showTab(name) {
  document.querySelectorAll('#tabs .tab').forEach((button) => {
    button.classList.toggle('active', button.dataset.tab === name);
  });
  $('tab-draw').hidden = name !== 'draw';
  $('tab-keep').hidden = name !== 'keep';
  if (name === 'keep') setTimeout(() => map.invalidateSize(), 0);
}

document.querySelectorAll('#tabs .tab').forEach((button) => {
  button.addEventListener('click', () => showTab(button.dataset.tab));
});

// Deep link: /?tab=keep opens the Keep panel directly.
{
  const wanted = new URLSearchParams(location.search).get('tab');
  if (wanted === 'keep') showTab('keep');
}

/* -------------------------- presets -------------------------- */

function loadPresets() {
  try {
    return JSON.parse(localStorage.getItem(PRESET_KEY) || '{}');
  } catch {
    return {};
  }
}

function savePresets(presets) {
  localStorage.setItem(PRESET_KEY, JSON.stringify(presets));
}

function renderPresets() {
  const select = $('presetSelect');
  select.innerHTML = '<option value="">— 选择预设 —</option>';
  Object.keys(loadPresets())
    .sort((a, b) => a.localeCompare(b, 'zh-CN'))
    .forEach((name) => {
      const option = document.createElement('option');
      option.value = name;
      option.textContent = name;
      select.appendChild(option);
    });
}

$('presetSelect').addEventListener('change', (event) => {
  const name = event.target.value;
  if (!name) return;
  const preset = loadPresets()[name];
  if (!preset) return;
  if (preset.hrMax != null) $('hrMax').value = preset.hrMax;
  if (preset.weight != null) $('weight').value = preset.weight;
  if (preset.loopCount != null) $('loopCount').value = preset.loopCount;
  if (preset.hrRest != null) $('hrRest').value = preset.hrRest;
  if (preset.mode) $('mode').value = preset.mode;
  if (preset.jitterMode) $('jitterMode').value = preset.jitterMode;
  if (preset.jitterMeters != null) $('jitter').value = preset.jitterMeters;
  $('duration').value = preset.duration ?? '';
  $('feel').value = preset.feel ?? '';
  $('trainingLoad').value = preset.trainingLoad ?? '';
  renderLapToggles();
  for (const input of $('lapToggles').querySelectorAll('input')) {
    input.checked = preset.lapOffsets?.[input.dataset.lap] ?? true;
  }
  routeProfile.restore(preset.profile || {});
  syncFileName(false);
  setStatus(`已套用预设「${name}」`, 'ok');
});

$('presetSave').addEventListener('click', () => {
  const name = $('presetName').value.trim();
  if (!name) {
    setStatus('请先填写预设名称', 'error');
    return;
  }
  const presets = loadPresets();
  let profile;
  try {
    profile = routeProfile.value();
  } catch (error) {
    setStatus(error.message, 'error');
    return;
  }
  presets[name] = {
    profile,
    duration: $('duration').value,
    feel: $('feel').value,
    trainingLoad: $('trainingLoad').value,
    jitterMode: $('jitterMode').value,
    jitterMeters: Number($('jitter').value),
    lapOffsets: lapOffsets(),
    hrRest: Number($('hrRest').value),
    hrMax: Number($('hrMax').value),
    weight: Number($('weight').value),
    loopCount: Number($('loopCount').value),
    mode: $('mode').value,
  };
  savePresets(presets);
  renderPresets();
  $('presetSelect').value = name;
  $('presetName').value = '';
  setStatus(`已保存预设「${name}」`, 'ok');
});

$('presetDelete').addEventListener('click', () => {
  const name = $('presetSelect').value;
  if (!name) {
    setStatus('先选择一个预设', 'error');
    return;
  }
  const presets = loadPresets();
  delete presets[name];
  savePresets(presets);
  renderPresets();
  setStatus(`已删除预设「${name}」`);
});

/* -------------------------- export -------------------------- */

function toLocalInputValue(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

$('startTime').value = toLocalInputValue(new Date());

/* 文件名：默认跟着「开始时间 + 运动类型」自动生成，用户改过之后就不再自动覆盖 */
function pad2(n) {
  return String(n).padStart(2, '0');
}

function defaultFileName() {
  const raw = new Date($('startTime').value || Date.now());
  const date = Number.isNaN(raw.getTime()) ? new Date() : raw;
  const stamp = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}`;
  return `route-${$('mode').value}-${stamp}`;
}

let fileNameTouched = false;

function syncFileName(force) {
  if (force || !fileNameTouched) $('fileName').value = defaultFileName();
}

$('fileName').addEventListener('input', () => {
  fileNameTouched = $('fileName').value.trim() !== defaultFileName();
});
$('startTime').addEventListener('change', () => syncFileName(false));
$('mode').addEventListener('change', () => syncFileName(false));
syncFileName(true);

$('generate').addEventListener('click', async () => {
  if (state.route.length < 2) {
    setStatus('请先在地图上添加至少 2 个路线点', 'error');
    return;
  }
  const button = $('generate');
  for (const input of $('tab-draw').querySelectorAll('input[type="number"]')) {
    if (!input.reportValidity()) return;
  }
  button.disabled = true;
  setStatus('正在生成…');
  try {
    const payload = {
      route: state.route.map((p) => [p.lat, p.lng]),
      duration: profileDuration(),
      profile: routeProfile.value(),
      feel: $('feel').value,
      trainingLoad: $('trainingLoad').value,
      mode: $('mode').value,
      hrRest: Number($('hrRest').value),
      hrMax: Number($('hrMax').value),
      weight: Number($('weight').value),
      loopCount: Number($('loopCount').value),
      jitterMeters: Number($('jitter').value),
      jitterMode: $('jitterMode').value,
      closeMode: $('autoClose').checked ? $('closeMode').value : 'none',
      lapOffsets: lapOffsets(),
      count: Number($('count').value),
      startTime: new Date($('startTime').value || Date.now()).toISOString(),
      fileName: $('fileName').value.trim(),
    };
    const response = await fetch('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `生成失败（HTTP ${response.status}）`);
    }
    const blob = await response.blob();
    const disposition = response.headers.get('Content-Disposition') || '';
    const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
    const ascii = /filename="([^"]+)"/.exec(disposition);
    let name = 'route.fit';
    try {
      name = utf8 ? decodeURIComponent(utf8[1]) : ascii ? ascii[1] : name;
    } catch {
      name = ascii ? ascii[1] : name;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    setStatus(`已生成 ${name} · ${(blob.size / 1024).toFixed(1)} KB`, 'ok');
  } catch (error) {
    setStatus(error.message, 'error');
  } finally {
    button.disabled = false;
  }
});

renderPresets();
renderLapToggles();
applySource('amap_hybrid');
initKeep();

// Deep link for testing / sharing a spot: /?src=esri_sat&lat=30.483&lng=114.305&z=21
{
  const params = new URLSearchParams(location.search);
  const src = params.get('src');
  if (src && SOURCES[src] && src !== state.source) applySource(src);
  const lat = Number(params.get('lat'));
  const lng = Number(params.get('lng'));
  const zoom = Number(params.get('z'));
  if (params.get('lat') && params.get('lng') && Number.isFinite(lat) && Number.isFinite(lng)) {
    map.setView([lat, lng], Number.isFinite(zoom) ? Math.min(MAX_ZOOM, Math.max(3, zoom)) : map.getZoom());
  }
  updateZoomHint();
}

// 教学视频：抖音号复制（不写死任何人的链接，号搜到就是最新视频）
{
  const btn = $('copyDy');
  if (btn) {
    btn.addEventListener('click', async () => {
      const id = $('dyId')?.textContent?.trim() || '93391271128';
      try {
        await navigator.clipboard.writeText(id);
        btn.textContent = '已复制 ✓';
      } catch {
        btn.textContent = id + '（手动复制）';
      }
      setTimeout(() => { btn.textContent = '复制抖音号'; }, 2000);
    });
  }
}
