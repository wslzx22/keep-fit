# Keep 工具箱 1.4.0

本地网页用于导入 FIT、编辑运动数据和克隆本人的跑步记录。安装版在 Windows 上使用内置 Python 与 Node，默认服务地址为 http://127.0.0.1:8791/ 。

- [使用说明](../docs/使用说明.txt) 介绍导入、曲线模板、克隆与核对。
- [运行逻辑与验证](../docs/运行逻辑与验证.md) 说明字段转换、账号状态、错误处理和测试方法。
- [构建安装包](../docs/构建安装包.md) 介绍版本、运行时和打包流程。

## 从源码启动

保留同级的 `fit-route-studio` 目录，两部分共用曲线编辑器。安装 Python 3.10 或更高版本。路线工坊另需 Node 20 或更高版本。在本目录执行下列命令。

```powershell
python -m pip install -r requirements.txt
python keep_tool.py
```

| 文件 | 职责 |
|---|---|
| keep_tool.py | 回环 HTTP 服务、FIT 解析、草稿转换、工坊启动和本机设置 |
| ui/、records.js | 两个工作页、账号切换、预设与草稿状态 |
| records.py | 读取跑步列表及详情、处理业务错误与暂时性网络错误 |
| workout.py | 心率与海拔序列、时间插值、抽样、感受和负载 |
| keep_import.py | 模拟器文件导入与完成确认 |
| default-presets.json | 随安装包分发的初始预设 |

安装版把个人数据保存在安装目录的 `data` 文件夹中。源码运行使用脚本目录或 `KEEP_TOOL_DATA`，不要提交账号、Token、个人轨迹或日志。开机启动选项仅用于 Windows 安装版。1.4.0 卸载会保留用户数据。

使用本人真实运动数据，注意账户安全并遵守平台规则。
