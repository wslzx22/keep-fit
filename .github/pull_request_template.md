## 这个 PR 做了什么

<!-- 一句话说清 -->

## 为什么

<!-- 关联 Issue：fixes #123 -->

## 怎么验证的

- [ ] `cd fit-route-studio && node --test` 全过
- [ ] `python -m py_compile keep_tool.py keep_import.py`
- [ ] 手动走了一遍相关页面 / 导入流程（写明模拟器或真机型号）

## 检查清单

- [ ] 没有提交 token / `data/` / `requests.log` / `.fit` / 个人路径
- [ ] 没有提交构建产物（`_build/payload/`、`*.exe`）
- [ ] 改了用户可见文案的话，`docs/使用说明.txt` 同步更新
- [ ] 只涉及导入自己的数据，不涉及刷量或排名作弊
