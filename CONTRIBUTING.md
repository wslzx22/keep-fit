# 参与贡献

先说清楚边界：这个项目只做「把**你自己**的运动数据搬进你自己的 Keep 账号」。涉及刷量、代跑、排名作弊、批量注册、商业转售的 PR 一律不接受。

## 开发环境

| 模块 | 需要 |
| --- | --- |
| `keep-tool/` | Python 3.10+，`pip install -r keep-tool/requirements.txt` |
| `fit-route-studio/` | Node.js 20+，**不需要** `npm install`（运行时零依赖） |
| 打包安装包 | Windows + 系统自带 `csc.exe`（.NET Framework 4.x），离线可编 |

## 跑测试

```bash
cd fit-route-studio
node --test            # 或逐个跑 test/*.test.js
```

`keep-tool/keep_tool.py` 目前没有自动化测试，改动后请至少 `python -m py_compile keep_tool.py keep_import.py` 并手动走一遍页面。

> 注意：在受限沙箱里 `node --test` 可能因为要起子进程而报 `spawn EPERM`，可以改成逐个文件跑：`node test/fit.test.js`。

## 提交

- 一个 PR 只做一件事；提交信息用中文或英文都行，能说清「为什么」比「改了什么」更重要。
- 不要提交任何个人数据：`token.txt`、`accounts.json`、`requests.log`、`*.fit`、`data/`。构建脚本会拦 JWT 和 token，但别指望它兜住一切。
- 改动接口相关逻辑时，在 PR 里贴一条脱敏后的请求/响应，方便验证。

## 代码风格

- Python：保持单文件 `keep_tool.py`（工具属性），不要为了拆而拆；新增模块单独成文件并由 `keep_import.py` 之类引用。
- JS：ESM、零依赖，标准库够用就不要引包。
- 中文注释和文案都可以，页面文案面向普通用户，别写内部黑话。

## 报问题

用 Issue 模板，附上：系统版本、Keep 版本、模拟器/真机型号、`data/requests.log` 里相关的**脱敏**片段。
