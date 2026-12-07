# Keep 工具箱

把你自己的 `.fit` 运动数据写进 Keep，让记录来源显示为 **Keep App**，而不是「运动数据文件导入」。

纯本地运行：本地服务只监听 `127.0.0.1`，token 只存在你自己的电脑上，不经过任何第三方服务器。

> 非 Keep 官方产品，调的是 Keep App 自己的接口。账号风险（限流、风控、封禁）由使用者自行承担，请只写自己的真实运动数据。

## 安装

从 [Releases](../../releases) 下载 `KeepToolbox-Setup-<版本>.exe`，双击安装：

- 默认装到 `%LOCALAPPDATA%\KeepToolbox`（数据在 `…\KeepToolbox\data`），不需要管理员权限；
- 安装完会在桌面和开始菜单放「Keep 工具箱」图标；
- 卸载：开始菜单 →「卸载 Keep 工具箱」，或「设置 → 应用」里卸载（数据目录会一起删掉，想留 token 先备份）。

安装包内置了裁剪版 Python 运行时（约 35 MB），目标机**不需要装 Python**。

## 使用

1. 双击「Keep 工具箱」，浏览器自动打开 `http://127.0.0.1:8791/`；
2. 把 Keep token 粘到最上面的输入框（拿法见下），点「记住 token」；
3. 「从 FIT 导入」选文件 → 看预览 → 核对写入草稿 → 点「写入 Keep」；
4. 回 Keep App 下拉刷新，记录就出现了，来源显示 **Keep App**。

「克隆成 Keep App（带地图）」可以拿一条已有记录的轨迹（`geoPoints`）来生成新记录，这样写出来的记录**有地图**。

## token 从哪来

工具只认 token，不处理登录（Keep 新版登录接口带设备签名，程序化登录过不去）。

- Android root 后读 `/data/data/com.gotokeep.keep/files/mmkv/user_info`，`eyJ` 开头那串就是；
- 或用抓包工具抓 Keep 自己的请求，复制请求头里的 `Authorization`。

## 功能

| 模块 | 说明 |
| --- | --- |
| 从 FIT 导入 | 解析 `.fit`，生成可编辑草稿后写入 Keep |
| 克隆成 Keep App（带地图） | 复制一条已有记录的轨迹，可改时间/距离/心率/步频等 |
| 手填数据 | 不传 FIT，直接填距离时长 |
| 直接请求 | 自己贴 JSON 打接口，调试用 |
| 多账号 | 从模拟器一键取 token、保存/切换账号 |
| 一键导入到手机 | 配套 `keep_import.py`：推文件 + 驱动 Keep 的「运动数据文件导入」，记录带地图 |
| 制作 FIT 数据 | 顶部卡片，一键打开/内嵌 `fit-route-studio`（轨迹工坊）做 .fit |

技术细节（写入契约、去重规则、轨迹为什么带不过来等）见 [docs/internal-notes.md](docs/internal-notes.md)。

## 免责声明与教学视频

- **使用范围**：本工具只用于把自己真实产生的运动文件迁移到本人账号；不得用于刷量、代跑、排名或任何形式的商业变现。使用者自负账号风险。
- 界面上这条声明出现在**页面底部**（整段）和**页面左右两侧**（竖排小字，两侧各两列）。
- **教学视频**：抖音号 `93391271128`。页面顶部、底部各有一条入口，右上角也有一个；点「复制抖音号」后去抖音搜索即可。之所以复制号而不是给链接，是因为抖音没有稳定的「按抖音号直达网页」地址，硬编码深链会失效。

## 从源码运行

需要 Python 3.10+：

```bash
pip install -r requirements.txt
python keep_tool.py
```

然后打开 http://127.0.0.1:8791/ 。

- `KEEP_TOOL_PORT` 换端口，`KEEP_TOOL_DATA` 换数据目录，`KEEP_ADB` 指定 adb 路径；
- `启动工具箱.vbs` 静默启动（安装包里的快捷方式就是调它），`启动工具箱.bat` 带控制台启动。

## 打包成安装包

`_build/` 里是打包脚本，产物是单个 exe（内嵌 zip + C# 引导程序，用 Windows 自带的 `csc.exe` 编译，离线可用）：

```powershell
# 1) 组装 payload（app/ + 裁剪运行时 py/ + 启动/卸载脚本）
# 2) 压缩
Compress-Archive -Path _build\payload\* -DestinationPath _build\payload.zip -CompressionLevel Optimal
# 3) 编译
csc /nologo /target:winexe /platform:anycpu /codepage:65001 `
    /win32icon:_build\payload\app\keep.ico `
    /resource:_build\payload.zip,payload.zip `
    /out:_build\KeepToolbox-Setup-1.3.5.exe `
    /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll `
    /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.dll `
    _build\installer.cs
```

安装器支持 `/S` 静默安装，以及 `KEEP_TOOLBOX_INSTALL_DIR` / `KEEP_TOOLBOX_NO_SHORTCUTS` / `KEEP_TOOLBOX_NO_LAUNCH` 环境变量。

## 目录

```
keep_tool.py          本地服务 + 页面 + FIT 解析（单文件）
keep_import.py        adb 驱动 Keep 一键导入（可退回半自动）
keep.ico              图标
presets.json          页面里的预设（首次运行会自动补齐）
_build/               打包脚本与 installer.cs
docs/internal-notes.md  逆向出来的接口契约与踩坑记录
```

## 合规与免责

- 本项目仅用于导入**你自己的**运动数据，请勿用于刷量、伪造记录或任何违反 Keep 用户协议的行为；
- 接口随时可能变，变了解析就会失效；
- `accounts.json`、`token.txt`、`requests.log` 是个人数据，已被 `.gitignore` 排除，**不要提交**。

## License

MIT

