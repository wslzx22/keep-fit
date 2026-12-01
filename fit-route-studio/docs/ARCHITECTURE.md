# 架构说明

## 目标与约束

1. **能开源**：许可证必须干净。不复制闭源项目代码，不把 Garmin FIT SDK 的代码和许可证带进来。
2. **本地优先**：默认不联网（地图瓦片除外），不上传任何轨迹或身体数据。
3. **零运行时依赖**：克隆下来 `node src/server.js` 就能跑，不需要 `npm install`。
4. **与现有工具行为接近**：环形路线、多圈、圈间漂移、心率/体重参数、批量导出、坐标纠偏。

## 模块图

```
                 ┌──────────────────────────────┐
 浏览器           │ public/index.html            │
                 │ public/app.js  ── Leaflet    │
                 │     │  import /src/core/geo.js│
                 └─────┼────────────────────────┘
                       │ POST /api/generate
                       ▼
                 ┌──────────────────────────────┐
                 │ src/server.js (node:http)    │
                 │  /api/health                 │
                 │  /api/generate               │
                 │  /  /src/** 静态文件          │
                 └─────┬────────────────────────┘
                       │
                       ▼
     ┌─────────────────────────────────────────┐
     │ src/core/simulate.js                    │
     │  route + mode + hr/weight + loops       │
     │      -> records[], laps[], session      │
     └─────┬───────────────────────────────────┘
           │ sim
           ▼
     ┌──────────────────────────┐     ┌────────────────────┐
     │ src/core/build.js        │────▶│ src/fit/encoder.js │──▶ .fit Buffer
     │  组装消息顺序             │     │ 定义/数据/头/CRC    │
     └──────────────────────────┘     └────────────────────┘
                                              ▲
     src/core/zip.js  ── 批量导出 ZIP          │
     src/fit/decoder.js ── 测试与自检 ─────────┘
```

`src/core/geo.js` 被服务端和浏览器共用：服务端生成轨迹，浏览器负责坐标显示与纠偏，距离/闭合算法完全一致。

## 一次生成的调用链

1. 前端收集 `route`、运动类型、心率、体重、圈数、偏移、份数、开始时间、文件名、种子。
2. `simulate()`：
   - `closeLoop()` 把首尾闭合，`densify(4 m)` 按 4 米采样，避免只有几个拐点导致记录太少。
   - 每圈按 `loopCount` 重复；第 2 圈起若 `jitterMeters > 0`，用种子随机一个方位和距离，把整圈平移。
   - 每个采样点按模式速度前进，时间戳累加；速度带 ±5% 正弦波动和 ±2% 随机抖动。
   - 心率 = 静息 + 6 + 目标区间 × 热身进度 + 正弦漂移 + 距离漂移 + 噪声，并夹在 `[hrRest, hrMax-2]`。
   - 步频、海拔、温度各自带模式基线与噪声。
   - 每圈结束后对圈内记录求汇总；整体再求一次 session 汇总。
3. `buildFit()` 按 FIT 要求顺序写消息，`encoder.finish()` 追加 CRC。
4. 服务端按份数决定回单个 `.fit` 还是 ZIP；文件名默认带开始时间，`fileName` 传了就用自定义名（中文走 `filename*=UTF-8''`），ZIP 名带生成时间戳或自定义名。

## FIT 编码器

手写编码，格式遵循 FIT Protocol：

```
文件头 14 字节：size=14, protocol=0x10, profile=21178, dataSize, ".FIT", headerCRC
[定义消息 0x40|local] 全局消息号、字段数、字段(号/大小/基础类型)
[数据消息 local]      字段值按定义顺序小端写入
...
文件 CRC：CRC-16/ARC，覆盖文件头 + 数据
```

缩放规则与 profile 一致：

| 字段 | 存储 | 写入方式 |
| --- | --- | --- |
| 经纬度 | sint32 semicircles | `deg * 2^31 / 180` |
| 距离 | uint32，单位 cm | `m * 100` |
| 速度 | uint16，单位 mm/s | `m/s * 1000` |
| 时间 | uint32，单位 ms | 秒 × 1000 |
| 海拔 | uint16，单位 0.2 m，偏移 500 | `(m + 500) * 5` |
| 温度 | sint8，摄氏度 | 原值 |
| 心率/步频 | uint8 | 原值 |

编码器内部先缓存定义（消息号 → 字段布局），同一种消息只写一次定义，后续数据消息只写 local 号与值；数据不足时按类型补 `0xFF` 无效值。

`decoder.js` 做反向解析，用来验证自己写出的文件：校验头 CRC 与文件 CRC、解析定义/数据、拒绝压缩时间戳定义，最后按消息号分组。测试里它和编码器互为对照（round-trip），另有 `scripts/verify-fitsdk.mjs` 调用官方 SDK 做第三方校验。

## 模拟算法的可复现性

- 所有随机数来自 `mulberry32(seed)`，不读系统随机源（除未提供 seed 的 API 调用）。
- `speed`、`heartRate` 等虽然含随机项，但同一 seed + 同一参数必然得到逐字节相同的文件，便于回归测试。

## 服务端

- 只做三件事：静态文件、`GET /api/health`、`POST /api/generate`。
- 静态文件做了路径穿越防护：`path.resolve` 后必须仍位于目标根目录内。
- `/src/**` 暴露共享模块给浏览器 `import`；`/public/**` 暴露界面。
- 端口 `PORT` 可覆盖；`EADDRINUSE` 时给出明确提示而不是抛栈。
- 请求体上限 20 MB，份数上限 10，圈数上限 50，路线点上限 5000。

## 前端

- 无构建步骤：原生 ES module + Leaflet CDN。
- 点击地图加点；`GCJ-02 → WGS-84` 纠偏只在勾选时对「高德系瓦片」的坐标做换算，内部始终存 WGS-84。
- 预设存 `localStorage['fit-route-studio.presets']`，只存最大心率和体重，不碰轨迹。
- 生成用 `fetch` 拿 Blob，再触发下载；批量时下载 ZIP。

## 关键决策

| 决策 | 原因 |
| --- | --- |
| 自写 FIT 编解码 | Garmin SDK 许可证禁止再分发、禁止 GPL 类项目使用；自写约 300 行即可满足活动文件需求 |
| 零依赖、`node:http` | 开源审计简单、离线可用、避免 Express 版本与供应链问题 |
| 前后端共用 `geo.js` | 消除两套坐标/距离实现不一致的隐患；通过 `/src` 静态暴露实现 |
| 4 米加密采样 | 记录密度接近 1 Hz，文件大小可控（10 km 约 1 MB 以内），Garmin 侧曲线平滑 |
| 环形强制闭合 | 与常见「操场/公园刷圈」场景一致；非闭合路线补直线并在 README 说明 |
| 种子化随机 | 测试可断言、用户可复现，避免「每次生成都不一样」的不可控 |

## 扩展点

- **新运动类型**：在 `src/core/simulate.js` 的 `MODES` 增加一条（sport 编号、速度、步频、心率系数、卡路里系数）。
- **新 FIT 字段**：在 `src/fit/encoder.js` 的对应方法里加字段号与写值逻辑，同步更新 `decoder.js` 的字段表。
- **导出其他格式**：`simulate()` 的输出与 FIT 解耦，可直接写 GPX/TCX/CSV。
- **安装包**：后续可用 Node SEA 或 Inno Setup 包一层；当前不打包，保持 `node` 直跑。

## 测试策略

- `crc.test.js`：CRC-16 标准向量与位翻转检测。
- `geo.test.js`：距离、闭合、加密、偏移、GCJ-02/WGS-84 往返（容差 1e-5°）。
- `fit.test.js`：编码后自解码 round-trip，断言消息数、session 汇总、CRC、坏文件被拒。
- `simulate.test.js`：同种子复现、记录单调递增、心率/步频边界、圈数、偏移生效。
- `zip.test.js`：ZIP 结构、CRC、条目顺序、文件名。
- 外部校验：`scripts/verify-fitsdk.mjs` 用官方 SDK 解码，已确认 1 file_id / 417 record / 2 lap / 1 session / 1 activity，距离与计时正确。

## 性能与边界

- 10 km、4 m 采样约 2500 条记录，生成耗时几十毫秒，文件约 60–100 KB。
- 单次请求最多 5000 点 × 50 圈；超过会先被参数校验挡住，避免内存放大。
- 浏览器端只画折线与少量标记，数千点无压力；Leaflet 瓦片按需加载。
