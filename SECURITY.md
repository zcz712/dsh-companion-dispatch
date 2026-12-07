# 安全模型

本插件把一个本地网页当作子 agent 的作答端。它**不是**沙箱，也**不是**多用户服务，默认假设：运行 DSH 的这台机器和操作收件箱的人是可信的。

## 边界

- 路由挂在 DSH Web 服务的 loopback 地址上（通常是 `127.0.0.1:<GUI 端口>`），没有独立的登录或 token。
- **本机任何进程/用户**都可以访问 `GET /companion-dispatch/state`、`/thread`、`/asset`、`/cache`、`/cache/file`，并可以用同源 POST 提交答案或删除缓存。同源 + `application/json` 策略阻止的是跨站表单，不是本机进程。
- `GET /state`、`GET /thread`、`GET /asset`、`GET /cache`、`GET /cache/file` 不做 Origin 校验：一个通过 DNS rebinding 指向 loopback 的网页可以读取待答题面、对话记录、白名单资产和缓存列表。写接口（answer/dismiss/forget/cache-delete/cache-clear）已要求同源 + JSON。
- `/asset` 只提供**题面实际引用过**、位于引用它的任务 `cwd` 内、扩展名在白名单内的文件；先 `realpath` 再做包含判断，符号链接/junction 不能逃出 cwd。
- `/cache/delete` 与 `/cache/clear` 只接受索引里的 entry id/file，不接收任意路径；服务端校验目标必须是 `.companion/outbox/<entry id>`，再对文件做 `realpath` 包含判断。进行中的委派（仍在 `state.pending`）拒绝删除，返回 409。删除是硬删除，无回收站。
- 插件不发起任何外部网络请求。

## 数据

- 待答任务和对话在进程内存里；插件停用/重载会结算它们，应用重启会丢失，父 agent 不会再收到完成通知。
- 已结束的对话最多保留 50 条（内存）；`/forget` 只删除内存中的这条记录，不删除 DSH 会话日志。
- 出向附件写到 `<任务 cwd>\.companion\outbox\<id>\`，不会自动清理；`/forget` 也不会删除这些文件。页面「缓存」可手动硬删除单个文件/整条/已结束的全部条目，删除后父 agent 已收到的路径会失效。缓存索引在 `%DSH_PROFILE_DIR%\companion-dispatch\cache.json`，只记录插件自己的 outbox。

## 建议

- 只在单机可信环境使用；不要把 DSH 的 Web 端口暴露到局域网或公网。
- 如果本机存在不可信网页/进程，或需要多人共用，请等待后续加入 per-boot token + 全路由同源校验的版本，或自行在反向代理层加认证。
- 发现安全问题请通过仓库的 issue/私密渠道报告，不要公开 PoC 前先联系维护者。
