# 第三方组件与许可

本项目自身以 MIT 许可发布（见 `LICENSE`）。运行时没有 npm 依赖。

## Leaflet 1.9.4

- 用途：浏览器端地图交互（缩放、平移、折线、标记）。
- 引入方式：**源码内置**在 `public/vendor/leaflet/`（`leaflet.js`、`leaflet.css`、`images/`），页面从本地加载，不依赖 CDN。这样做的原因是 unpkg 在部分网络下不可达，会导致地图整片空白。
- 许可证：BSD-2-Clause，https://github.com/Leaflet/Leaflet/blob/main/LICENSE

## 地图瓦片服务

界面可选以下公开瓦片地址，仅发送瓦片请求，不上传轨迹或身体数据：

- OpenStreetMap：© OpenStreetMap contributors，ODbL。
- Esri World Imagery：遵循 Esri 的使用条款。
- 高德地图（卫星/路网）：遵循高德开放平台条款；商用请自行申请授权。

瓦片服务可能限流、变更地址或要求 Key，本项目不对其可用性作保证。

## Garmin FIT SDK（未打包）

- 本项目**不包含、不再分发** Garmin FIT SDK 的任何代码或二进制。
- `scripts/verify-fitsdk.mjs` 只是可选的校验脚本：当你本机已经安装 `@garmin/fitsdk`（或设置 `FITSDK_PATH`）时才会调用，否则直接跳过。
- Garmin FIT SDK 使用 Garmin 自己的 FIT Protocol License，禁止再分发，也不允许放入要求源码公开的许可证；如需使用请自行从 Garmin 官方获取并遵守其条款。

## Node.js

运行环境，MIT 许可。项目不打包 Node 运行时。

## Keep 同步（可选功能）

- 该功能只调用 Keep 的公开 HTTP 接口（`api.gotokeep.com`），不包含、不再分发 Keep 的任何代码、图像或资源。
- 逆向出的接口字段来自对公开协议行为的观察，仅用于让用户同步**自己账号**的数据。
- 开启「手机端导入」时会通过 adb 驱动本机已安装的 Keep App；不会修改 App 本身。
