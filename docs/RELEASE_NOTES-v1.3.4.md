# Keep 工具箱 v1.3.4

发布日期：2026-12-02

这一版只修「一键获取（从模拟器）」在别人电脑上取不到 token 的问题。

## 修了什么

1. **自动找 adb，不再只认默认安装路径**
   - 新增读取注册表卸载项里的 `InstallLocation`，覆盖 MuMu、雷电、夜神、BlueStacks、逍遥、MEmu；
   - 新增读取 MuMu 的 `%APPDATA%\Netease\MuMuPlayer\install_config.json`（注册表缺失时兜底）；
   - 新增 C/D/E 盘常见目录扫描；
   - 仍然支持环境变量 `KEEP_ADB` 手动指定 adb.exe。

2. **自动识别 MuMu 多开端口**
   - 从各实例的 `vm_config.json` 读 `adb.host_port`；
   - 默认再试 16384、16416、16448、16480，以及雷电 5555、MuMu 6 的 7555、夜神 62001/62025、逍遥 21503。

3. **读文件不再被 0 字节文件骗**
   - 原来 `su -c 'cat ... > /sdcard/_keep_ui.bin'` 在 `su` 不存在时会先创建一个 0 字节文件，后面 `adb pull` 又能成功，于是误报「Keep 没登录」；
   - 现在先 `adb exec-out cat` 直读，失败再试 `su`，最后才拷贝到 `/sdcard/Download` 再 pull，每一步都校验字节数。

4. **root 等待更稳**
   - `adb root` 后轮询设备状态最多 8 秒，不再固定睡 1.2 秒；
   - 记录进入前的 root 状态，取完 token 只在需要时 `unroot`。

5. **读不到 user_info 时扫 mmkv 目录**
   - 跳过 `.crc`，逐个文件找带 `username` / `_id` 的 JWT，按过期时间挑最新的。

6. **错误提示能自查**
   - 「没找到 adb.exe」会说明装模拟器或设置 `KEEP_ADB`；
   - 「没连上模拟器」会带上实际使用的 adb 路径；
   - 「读不到 Keep 数据」会说明开 ROOT 的具体菜单；
   - 「没有已登录的 token」会说明先去 Keep 登录。

## 验证

- Windows 11 + MuMu 模拟器 12（装在 `D:\模拟器\MuMu12`，非默认目录）；
- 关闭 MuMu 的 ROOT 开关，`adb root` 仍可用；
- 静默安装到临时目录后，页面 `POST /api/token/fetch` 返回 420 字符 token；
- 安装包 SHA-256：`B27BADEE76625EF3615672B5DBC3CF15C89AF138CDEF155DCD2C88A7FF794D31`。

## 升级

直接运行 `KeepToolbox-Setup-1.3.4.exe` 覆盖安装即可，`data\` 里的 token / 账号会保留。
