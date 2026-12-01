# 安全策略

## 这个项目会碰到什么

- **你的 Keep token**：等价于账号登录态。工具只把它存在本机 `%LOCALAPPDATA%\KeepToolbox\data`，不上传任何服务器。泄露 token 等于把账号交给别人。
- **adb**：导入功能会在模拟器上执行 `adb root` / `am start` / `input tap`。只对你自己的模拟器用。
- **本地 HTTP 服务**：只监听 `127.0.0.1`，不要改成 `0.0.0.0` 暴露到局域网。

## 不要做的事

- 不要在 Issue / PR / 截图里贴完整 token（`eyJ...` 整串）。需要贴就贴前 10 位。
- 不要提交 `data/`、`token.txt`、`accounts.json`、`requests.log`。

## 报告漏洞

如果发现 token 泄露、任意文件读写、本地服务被跨站利用之类的问题：

- 请**不要**开公开 Issue；
- 用 GitHub 的 [Security Advisory](../../security/advisories/new)（私密渠道）报告，或发邮件到 〔待填：邮箱〕；
- 尽量附复现步骤和版本号。

收到后会尽快回，修好再一起公开。

## 已知的「不是漏洞」

- 接口失效、Keep 改协议导致写入失败：这是功能问题，走 Issue。
- 杀软误报安装包：见 [docs/使用说明.txt](docs/使用说明.txt) 的说明，可附 VirusTotal 结果开 Issue。
