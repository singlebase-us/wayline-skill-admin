# Wayline Admin CLI + Skills

Admin 向的 Wayline Agent 工具包，同时发布 `wayline-cli-admin` 和四个按工作意图划分的 Skill：

- `skills/wayline-admin-workspace`：跨组织查询并管理 Delivery Request 内容与生命周期状态。
- `skills/wayline-admin-estimate`：分析需求并提交或恢复 Task Graph Version。
- `skills/wayline-admin-review`：审查版本并操作审批流程。
- `skills/wayline-admin-execution`：更新任务执行态、以 Developer Profile 身份发表节点评论，并查看或记录组织服务点数（充值、调整、按任务扣除；写入需用户明确指示并先预览）。

它保存在私有仓库中，仅供本地安装和使用，不配置托管 CI，也不随公开 User 包发布，从而避免向普通用户暴露管理端命令与 API 结构。

服务点数（1 点 = 1 分钟）只在 `wayline-admin-execution` 中使用。`wayline-admin-estimate` 与 `wayline-admin-review`
禁止读取或参考组织余额、流水与扣费：任务的正式预估就是可扣除的上限，估算不得因余额而放大或压缩。

## 开发

```bash
npm install
make build
npm run check
```

凭证存放在 `~/.wayline/credentials/`；API 调用结果输出 `wayline-cli-result/v1` JSON，本地参数或输入校验错误、鉴权和帮助输出人类可读文本。

Task Graph 契约的单一真源是仓库根的 `protocol/`；`npm run build` 会把其中每个文件分发到 `skills/wayline-admin-estimate/references/` 与 `skills/wayline-admin-review/references/`。这些副本必须提交，因为 Agent 客户端从本仓库安装技能，而不是从 npm 包，所以只修改 `protocol/`，构建后把再生成的副本一起提交。本仓库不跑托管 CI，漂移靠 `npm run check` 和提交前 `git diff` 自查。

TypeScript 版本兼容旧 Go CLI 的凭证格式；迁移期间不要并发运行两个实现。
