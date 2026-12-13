# 在 Crossnode 查看 MiniMax M Plan 余量

打开成员档案的「配置 M Plan 余量」。也可以从简易或高级编辑页面查看指引，点击复制对应的变量名。

在运行 MiniMax 的节点上，为运行 Crossnode 的用户设置下表中的一个环境变量，值填该站点的 **M Plan 订阅 Key**。本机设置完成后重启 Crossnode，远端需要让新的执行进程能读取变量。然后在成员的额度面板点「刷新账号额度」。

| 站点 | 执行节点环境变量 | 说明 |
|---|---|---|
| 中国站 | `CROSSNODE_MINIMAX_CN_QUOTA_KEY` | [中国站用量查询](https://platform.minimax.cn/docs/m-plan/usage-rules#api-query) |
| 国际站 | `CROSSNODE_MINIMAX_QUOTA_KEY` | [国际站用量查询](https://platform.minimax.io/docs/m-plan/usage-rules#api-query) |

同一节点的成员共用这份订阅读数。两项同时设置时优先中国站，查询失败不会把密钥发给另一站。密钥无需填入成员档案或对话，原有 `mcode` 登录与模型调用保持不变。若不同成员登录了不同账号，请核对展示的订阅归属。

- 接口使用对应站点的 `GET /backend/account/token_plan/remains_percent`。按官方字段换算剩余百分比，展示重置时间。MiniMax-M4 优先展示周额度。接口标明无限制的窗口不显示。
- 没有单独配置时，沿用 mcode 原有的无额度展示。订阅 Key 无效时保留刷新和排查入口。暂时读不到时保留同一来源已有的读数并标记过期。
- 查询失败不阻止发送，独立订阅读数不参与 OAuth 会话自动续跑判断。配置只用于额度查询，不写入档案、浏览器缓存或 Agent 的环境变量引用。移除该环境变量并重启对应进程即可停用。
- `tests/quota-minimax.test.ts`、`tests/dashboard-quota.test.ts` 和 `tests/workbench-dashboard-usage-browser.test.ts` 使用模拟响应验证查询、缓存及界面。没有使用真实订阅 Key。
