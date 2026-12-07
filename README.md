# Keep 运动记录工具箱

把你自己的 `.fit` 运动数据写进 Keep，让记录来源显示为 **Keep App**，并且**带地图**。

> 非 Keep 官方产品，也不是 Keep 的合作方。只调用 Keep App 自己的 HTTP 接口，接口随时可能变。
> 账号风险（限流、风控、封禁）由使用者自行承担，请只写自己的真实运动数据。

- 发行版下载：[Releases](../../releases)
- 使用说明：[docs/使用说明.txt](docs/使用说明.txt)
- 技术细节（接口契约、踩坑记录）：[keep-tool/docs/internal-notes.md](keep-tool/docs/internal-notes.md)

## 它由两部分组成

| 目录 | 是什么 | 技术栈 |
| --- | --- | --- |
| [`keep-tool/`](keep-tool/) | Windows 工具箱：本地网页 + 把 FIT 写进 Keep + 驱动模拟器导入 | Python 3.10+，零第三方 Web 框架 |
| [`fit-route-studio/`](fit-route-studio/) | 路线工坊：在地图上画线 → 模拟一次运动 → 导出标准 `.fit` | Node.js ≥ 20，零 npm 依赖 |

两者可以单独用：工坊导出的 `.fit` 也能直接给别的工具；工具箱不装工坊也能导入 FIT。

## 能做什么

**工具箱（keep-tool）**

| 功能 | 说明 |
| --- | --- |
| 从 FIT 导入 | 解析 `.fit`，生成可编辑草稿，写入 Keep |
| 克隆成 Keep App（带地图） | 复用一条已有记录的 `geoPoints`，可改时间/距离/心率/步频；内置 10 条 2.0–2.1 km 现成样本，选一条就能直接写 |
| 一键导入到手机 | 推文件到 `/sdcard/Download`，驱动 Keep 自带的「运动数据文件导入」，记录带地图、来源为「运动数据文件导入」 |
| 手填数据 | 不传文件，直接填距离和时长 |
| 直接请求 | 自己贴 JSON 打接口，调试用 |
| 多账号 | 从模拟器一键取 token，本地保存、随时切换 |

**路线工坊（fit-route-studio）**

画路线 → 调时长/心率/步频/公里数/圈数 → 导出合规 FIT（可选自定义文件名、多份打包 ZIP）。
自带 CRC、压缩、FIT 编码，全部手写，运行时零依赖。

## 安装（Windows）

从 [Releases](../../releases) 下载 `KeepToolbox-Setup-<版本>.exe`，双击安装：

- 默认装到 `%LOCALAPPDATA%\KeepToolbox`，**不需要管理员权限**；
- 安装包内置 Python 与 Node 运行时，目标机不用另装任何东西；
- 卸载：开始菜单 →「卸载 Keep 工具箱」，数据目录 `%LOCALAPPDATA%\KeepToolbox\data` 会一起删（想留 token 先备份）。

静默安装：`KeepToolbox-Setup-x.y.z.exe /S`，另支持 `KEEP_TOOLBOX_INSTALL_DIR` / `KEEP_TOOLBOX_NO_SHORTCUTS` / `KEEP_TOOLBOX_NO_LAUNCH`。

## 从源码跑

```bash
# 工具箱（需要 Python 3.10+）
cd keep-tool
pip install -r requirements.txt      # 只有 fitdecode
python keep_tool.py                  # 打开 http://127.0.0.1:8791/

# 路线工坊（需要 Node 20+，无需 npm install）
cd fit-route-studio
node src/server.js                   # 打开 http://127.0.0.1:3000/
```

环境变量：`KEEP_TOOL_PORT`（端口）、`KEEP_TOOL_DATA`（数据目录）、`KEEP_ADB`（adb 路径）。

## token 从哪来

工具只认 token，不处理登录（Keep 新版登录接口带设备签名，程序化登录过不去）。

- 装 MuMu / 雷电等模拟器并在里面登录 Keep：点「一键获取（从模拟器）」；
- 或 root 后读 `/data/data/com.gotokeep.keep/files/mmkv/user_info` 里 `eyJ` 开头那串；
- 或用抓包工具抓 Keep 自己的请求，复制 `Authorization`。

token 只存在你本机 `%LOCALAPPDATA%\KeepToolbox\data`，不会上传到任何服务器。

## 目录

```
keep-tool/          Python 工具箱（本地服务 + 页面 + FIT 解析 + adb 驱动）
  _build/           打包脚本：build.ps1 + installer.cs（单文件安装器）
  docs/             逆向笔记
fit-route-studio/   Node 路线工坊（画线 → 模拟 → 导出 FIT）
  src/fit/          手写 FIT 编码器 / 解码器 / CRC
docs/               使用说明、第三方组件声明、发布清单
```

## 构建安装包

见 [docs/构建安装包.md](docs/构建安装包.md)。一次性脚本：

```powershell
powershell -ExecutionPolicy Bypass -File keep-tool\_build\build.ps1 -Version 1.3.5
# 产物：keep-tool\_build\KeepToolbox-Setup-1.3.5.exe
```

构建会检查 payload 里没有 token / 日志 / `.fit` / JWT 残留，任何一项命中直接失败。

## 合规与免责

- 只用于导入**你自己**的运动数据；禁止刷量、代跑、伪造记录、排名作弊或商业转售。
- 不含、不分发 Keep 的任何代码或素材；不含、不分发 Garmin FIT SDK。
- 地图瓦片来自 OpenStreetMap / Esri / 高德，版权归各图源，请遵守其服务条款，不要批量抓取。
- 第三方组件与许可证见 [docs/第三方组件声明.txt](docs/第三方组件声明.txt)。

## License

MIT，见 [LICENSE](LICENSE)。
