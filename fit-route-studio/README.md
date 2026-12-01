# Fit Route Studio · 轨迹工坊

在浏览器地图上画一条路线，填几个身体参数，本地生成一个能被 Garmin 设备 / Garmin Connect / Strava 等接受的 `.fit` 活动文件。纯本地运行，零运行时依赖，MIT 开源。

> 本项目是**独立重写**：交互上参考了网上现有的 Fit Tool 类工具，但代码、FIT 编码器和模拟逻辑全部从零写起，没有复制任何闭源项目的代码或反编译产物。FIT 编解码为自研实现，不引入 Garmin FIT SDK 的代码，因此可以按 MIT 自由分发。

## 功能

- **画路线**：在地图上点击加点，任意折线；自动闭合成环。
- **锁定地图编辑**：点「开始编辑」后地图锁定（不再跟着拖动），点地图打点才准；`Alt`+点圆点删点、`Ctrl+Z` 撤回上一点、按住 `Shift` 拖动可临时平移、缩放用左上角 `+/-`。
- **获取当前定位**：面板最上方的独立按钮。按当前图源自动纠偏（高德是 GCJ-02，浏览器给的是 WGS-84），画出位置点和 `±精度` 圈；会连续取 6 秒定位、自动保留**精度最好**的那一次（一次 `getCurrentPosition` 常常只拿到几百米的网络定位，不会自己变准）；正在编辑且路线为空时，这个点直接当起点。
- **导入 GPX**：`<trkpt>` / `<rtept>` 自动识别。
- **多圈 + 圈间偏移**：同一环形跑 N 圈；偏移方式可选 `关闭`（各圈完全重合）、`自动`（每圈 0~N 米随机）、`手动`（每圈固定 N 米），并且**第 2 圈起每一圈都能单独开关**（想更真实就全开，想轨迹整齐就关掉某几圈）。第 1 圈永远贴着画出来的线，保证起点对得上。
- **四种运动**：跑步、步行、徒步、骑行，默认配速、步频、心率区间各不相同。
- **生理参数**：静息心率、最大心率、体重；心率有热身爬升、随距离漂移和自然波动。
- **批量导出**：一次生成 1–10 份，多份自动打成一个 ZIP。
- **预设**：把「最大心率 + 体重 + 圈数 + 运动类型 + 偏移设置」存进浏览器 localStorage，下次一键套用。
- **坐标纠偏**：高德瓦片是 GCJ-02，程序按图源自动换算——选高德时点击会先纠偏成 WGS-84 再记录，选 WGS-84 图源时原样记录，面板上会提示当前图源的坐标系。
- **生成内容完整**：时间戳、经纬度、海拔、距离、速度、心率、步频、温度、圈数据、会话汇总、卡路里。

## 快速开始

需要 Node.js 20 或更高版本（不装任何 npm 依赖）。

```bash
npm start                 # http://localhost:3000
PORT=3456 npm start       # 换端口（Windows PowerShell: $env:PORT=3456; npm start）
npm run dev               # 改代码自动重启
```

Windows 上有两种双击启动方式：

- **`Fit Route Studio.vbs`**（桌面快捷方式指向它）：完全静默，不弹控制台。它会先探测 3000–3010 有没有已经跑着的实例——有就直接打开浏览器（不会起第二个），没有就隐藏启动服务并让服务自己打开浏览器。
- **`Fit Route Studio.cmd`**：会留一个控制台窗口，方便看日志、`Ctrl+C` 停掉。

两者默认端口被占用时都会自动顺延到 3001、3002……（最多 10 次），并用实际端口打开页面。想手动打开浏览器时，先 `set FIT_NO_BROWSER=1` 再运行即可。中途要彻底停止服务：用任务管理器结束对应的 `node.exe`，或改用 `.cmd` 启动后按 `Ctrl+C`。

静态文件（`index.html` / `app.js` / `style.css`）响应带 `Cache-Control: no-store, must-revalidate`：改完代码刷新就能看到新界面，不会出现「明明改了却还是旧界面」。

打开页面后：选地图源 → 在地图上点出路线（或导入 GPX）→ 调参数 → 「生成并下载 .fit」。

## 命令行

不启动网页也能生成，适合脚本化或做回归测试：

```bash
node src/cli.js --route "30.4800,114.3000;30.4820,114.3000;30.4820,114.3020;30.4800,114.3020" \
  --mode run --laps 2 --seed 42 --out out/demo.fit

node src/cli.js --gpx route.gpx --mode ride --jitter 8 --count 3 --out out/rides
```

| 参数 | 说明 |
| --- | --- |
| `--route` | 分号分隔的 `lat,lng` 列表 |
| `--gpx` | 从 GPX 读取路线（与 `--route` 二选一） |
| `--mode` | `run` / `walk` / `hike` / `ride`，默认 `run` |
| `--laps` | 圈数，默认 1 |
| `--jitter` | 圈间随机偏移上限（米），默认 0 |
| `--hr-rest` / `--hr-max` / `--weight` | 静息心率 / 最大心率 / 体重 |
| `--start` | 开始时间（ISO 字符串），默认现在 |
| `--seed` | 随机种子，同种子输出完全一致 |
| `--count` | 份数，>1 时输出目录或 ZIP |
| `--out` | 输出文件或目录 |

## HTTP API

`POST /api/generate`，请求体 JSON：

```json
{
  "route": [[30.48, 114.30], [30.482, 114.30], [30.482, 114.302]],
  "mode": "run",
  "hrRest": 60,
  "hrMax": 180,
  "weight": 70,
  "loopCount": 3,
  "jitterMode": "manual",
  "jitterMeters": 8,
  "lapOffsets": [false, true, false],
  "count": 1,
  "startTime": "2026-12-01T07:30:00+08:00",
  "fileName": "",
  "seed": 42
}
```

- `jitterMode`：`off` 各圈完全重合 / `auto` 每圈 0~N 米随机 / `manual` 每圈固定 N 米；缺省时按 `jitterMeters > 0` 推断为 `auto`，否则 `off`。
- `lapOffsets`：按圈索引（**0 基于**）。`false` 或 `0` 关闭该圈偏移，`true` 用模式默认值，数字则是该圈固定的偏移米数（会被夹到 0–100）。第 1 圈恒为 0，保证起点落在画出来的线上。
- `fileName`：可选自定义文件名，不带 `.fit` 也行；留空则用默认的 `route-<mode>-YYYYMMDD-HHmm`。份数 >1 时每份追加 `-01`、`-02`，ZIP 用同一文件名；中文名走 `filename*=UTF-8''`。
- 响应：`count = 1` 时是 `application/vnd.garmin.fit`，文件名默认 `route-<mode>-YYYYMMDD-HHmm.fit`（或自定义名）；`count > 1` 时是 `application/zip`，内含逐份 `.fit`。
- 参数校验失败返回 `400 {"error": "..."}`；`GET /api/health` 返回版本与可用运动类型。
- 上限：路线 5000 点、份数 10、圈数 50、请求体 20 MB。

## 生成的文件里有什么

| 消息 | 内容 |
| --- | --- |
| `file_id` | 类型 `activity`、制造商 `Garmin`、创建时间、序列号 |
| `event` | 开始计时（timer start）、结束（timer stop） |
| `record` | 每秒级采样：时间、经纬度、海拔、累计距离、速度、心率、步频、温度 |
| `lap` | 每圈起止时间、计时/总耗时、距离、平均/最大速度、平均/最大心率、平均/最大步频、卡路里、起止坐标、爬升/下降 |
| `session` | 运动类型、起止时间、总距离、总计时、平均/最大心率与速度、步频、卡路里、圈数、爬升/下降 |
| `activity` | 活动结束汇总，指向 1 个 session |

字段都按 FIT profile 的官方缩放编码（距离 ×100、速度 ×1000、时间 ×1000、经纬度用 semicircles、海拔 `(m + 500) × 5`），文件头与 CRC-16 校验齐全。

## 坐标与地图源

- 内部统一使用 **WGS-84**（GPS 原始坐标）。
- 高德底图使用 **GCJ-02**：选高德图源时，点击地图得到的点会自动换算回 WGS-84 再记录、定位点会换算成 GCJ-02 再画；选 Esri / OSM 时按原值处理。面板「地图源」下面会写明当前图源的坐标系。
- **默认「高德卫星 + 路网」**：`style=6` 的卫星影像打底，再叠一层 `style=8` 的**透明路网/注记**（Leaflet 两个 `tileLayer` 叠在一起），所以既有影像细节又能看清路名——单独看卫星图很难判断自己在哪条路上。
- **能一直放大到 22 级，但每个图源有「原生上限」**：地图本身 `maxZoom: 22`，图层用 `maxNativeZoom` 卡在数据源真正有的最深层级，超过之后由 Leaflet 放大最清晰的那一级瓦片（不会再向服务器要空白瓦片）。实测各家原生上限：

  | 图源 | 原生最深 | 19 级以上的情况 |
  | --- | --- | --- |
  | 高德卫星 / 高德路网 / 高德卫星+路网 | 18 | 服务端只返回 18 级的放大图或全透明瓦片，必须靠前端放大 |
  | Esri 影像（`World_Imagery`） | 19 | 20 级返回 2.5 KB 的占位图，不可用 |
  | Esri 街道 / OSM | 19 | 同上 |

  所以「卫星图放不到最大」不是程序错误，是高德公开瓦片本身只到 18 级。现在：① 想继续放大就放大，界面会提示「当前 21 级，原生 18 级，正在放大显示」，并把路网注记自动调淡避免糊成一团；② 需要真正更细的影像就切「Esri 卫星（原生 19 级，无路名）」。国内不给 Key 还能超过 19 级的公开影像源（Google 在本机网络不可达）没有，要更细只能接天地图/商业 Key。
- 另可选高德路网（`wprd0{1..4}`，实测 200/150ms）、高德卫星、Esri 影像、Esri 街道、OpenStreetMap。瓦片直接请求公共地址，不需要 Key；请遵守各瓦片服务的使用条款，商业用途请自行申请授权。
- 调试/分享用深链：`/?src=esri_sat&lat=30.483&lng=114.305&z=19`（`src` 切图源、`z` 直接定位到某一级）。

  静态文件响应带 `Cache-Control: no-store`，改完代码刷新即可，不会看到旧界面。
- **Esri 街道图在国内大部分区域会返回 200 但内容是「Map data not yet available」占位图**，所以它只是备选，不是默认。
- 地图控件 Leaflet 1.9.4 已 **vendored 到 `public/vendor/leaflet/`**，不再依赖 CDN：`unpkg` 在部分网络下不可达，会导致 Leaflet 加载失败、整片地图空白（这正是本项目早期「没有地图源」的原因）。

## Keep 同步（可选）

面板第二个标签「Keep 同步」是给 Keep（com.gotokeep.keep）用的，**不装 App、不碰手机也能读**，写入要 token：

| 功能 | 说明 |
| --- | --- |
| Keep 账号 | `一键获取` 从正在运行的 MuMu 模拟器里读 token（adb + root）；`保存为账号` 存在本机 `data/accounts.json`，可多账号切换；`验证 token` 打一次读接口确认有效 |
| 拉取我的记录 | 列出账号里的跑步记录，带 `🗺 有轨迹` / `⚠️ 无轨迹` 标记 |
| 克隆写入 | 拿一条**有轨迹**的记录当模板，改时间/时长/距离/卡路里/步频/心率/分段/感受，再写入；来源显示为 **Keep App** |
| 手机端导入 | 把生成的 FIT 推进模拟器 → 打开 Keep「数据文件导入」→ **你点一下文件** → 回来点「我已点好文件」核对是否入库 |

几个必须知道的约束：

- **轨迹（地图）只能在 Keep 自己算过之后复制**。Keep 记录里的 `geoPoints` 是它自己的加密二进制，塞经纬度数组或 polyline 会被存成 16 字节空占位；所以没有「从 FIT 直接生成地图」这回事，只有「先导入让 Keep 算轨迹 → 再克隆」。
- Keep 按**开始时间**判重：同时间再写，来源是 Keep 原生/文件导入的记录会**新建一条同时间副本**，来源是本工具写的记录会回 `EXISTED`。想覆盖某天，就把开始时间挪开。
- **被用户删过的开始时间不能再导入**（服务端墓碑，App 内「站内信 → 系统通知」会写「因用户主动删除数据不再同步」）。
- 删除记录没有公开接口，只能在 App 里左滑删除。
- token 只在你本机：浏览器 → `127.0.0.1` 的 Node 服务 → `api.gotokeep.com`，不经任何第三方。`data/` 已在 `.gitignore` 里，**别把 token 提交到仓库**。
- 写入用的是 App 自己的接口（`POST /pd/v5/sportlog`），只能写运动记录，改不了别人的数据；请只对自己的账号使用。

## 项目结构

```
src/
  fit/            自研 FIT 编码器与解码器
    constants.js  基础类型、消息号、semicircle 常量
    crc.js        CRC-16/ARC
    encoder.js    定义消息 + 数据消息 + 文件头/尾
    decoder.js    读取并校验 FIT（测试与自检用）
  core/
    geo.js        距离、加密、闭合、偏移、WGS-84/GCJ-02 转换
    simulate.js   路线 + 生理参数 -> 时间序列、圈、会话
    build.js      模拟结果 -> FIT
    zip.js        纯 store ZIP（批量导出）
  server.js       零依赖 HTTP 服务 + 静态文件
  cli.js          命令行入口
  keep/           Keep 同步（可选功能）
    api.js        api.gotokeep.com 请求封装、错误解释
    clone.js      克隆 payload 构造、心率/分段合成
    accounts.js   多账号与 token 存取（data/，已 gitignore）
    records.js    读记录、标轨迹、轮询导入结果
    adb.js        模拟器驱动（取 token、推 FIT、走导入流程）
    routes.js     /api/keep/* 路由
public/
  index.html      界面
  app.js          地图交互、参数、生成下载
  keep.js         Keep 面板逻辑
  vendor/leaflet/ 本地 Leaflet 1.9.4（不依赖 CDN）
  style.css
assets/
  app.ico         桌面快捷方式图标
  app.png
Fit Route Studio.cmd  Windows 一键启动（控制台 + 自动开浏览器）
test/             31 个单元测试
scripts/
  make-icon.py       生成图标
  verify-fitsdk.mjs  可选：用官方 SDK 做外部校验（不打包、不随项目分发 SDK）
```

更细的设计与取舍见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 测试

```bash
npm test                        # node --test，37 个用例
node test/fit.test.js           # 也可单文件跑
node test/lap-jitter.test.js    # 圈间偏移：关闭/自动/手动 + 逐圈开关
node test/keep-clone.test.js    # Keep 克隆 payload（离线，不碰网络）
node scripts/verify-fitsdk.mjs out/demo.fit   # 可选，用官方 SDK 独立解码
```

`verify-fitsdk.mjs` 不会随项目分发 SDK：它只在你本机已经装了 `@garmin/fitsdk`（或设置 `FITSDK_PATH`）时调用，用来确认生成的文件确实能被官方解析器读出来。

## 设计取舍

- **不用 Express**：`node:http` 加上不到 200 行路由就够，零依赖让开源、审计和离线运行都更简单。
- **不用 Garmin FIT SDK 生成文件**：SDK 的许可证禁止再分发，也不允许放进要求源码公开的许可证里；自研编码器（约 300 行）反而更可控，还顺带写了最小解码器做测试。
- **浏览器直接 import 服务端的 `geo.js`**：服务端把 `/src/` 作为静态目录暴露，前端 `import { wgs84ToGcj02 } from '/src/core/geo.js'`，坐标逻辑只有一份实现，不会出现「网页和 CLI 算得不一样」。
- **固定种子可复现**：`seed` 决定速度波动、心率抖动、圈间偏移，测试和排查都靠它。

## 开源与合规

- 代码：MIT，见 [LICENSE](LICENSE)。
- 第三方：地图控件 Leaflet 1.9.4 以源码形式内置在 `public/vendor/leaflet/`（BSD-2-Clause），npm 依赖为零；生成文件不包含任何第三方代码。详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 与商业 Fit Tool 无任何关联，未使用其代码、资源或卡密体系。

## 已知限制

- 只模拟「环形」路线：非闭合路线会自动补一条回到起点的直线。
- 没有真实 GPS 误差波形（只有圈间整体偏移与速度/心率抖动），也没有功率、踏频平衡、训练效果、天气等高级字段。
- 海拔是平滑正弦 + 噪声，不对应真实地形。
- 高德瓦片依赖联网；纯离线时页面能开，但地图空白（Leaflet 本身已在本地）。
- Keep 同步只能写「户外跑步」，轨迹必须来自一条已有记录；室内跑的 `geoPoints` 结构不同，没做支持。
- 未做安装包（Inno Setup / SEA 单文件）——需要的话可以在此基础上加，不影响当前开源。

## 免责声明

本项目用于**学习 FIT 格式、演示与测试**。生成的数据是合成的，不来自任何真实设备。请勿把生成记录用于体育赛事、校园跑考核、保险/健康评估等需要真实运动数据的场景；由此产生的一切后果由使用者自负。
