# Wayline Admin CLI + Skills

Admin 向的 Wayline Agent 工具包，同时发布 `wayline-cli-admin` 和四个按工作意图划分的 Skill：

- `skills/wayline-admin-workspace`：跨组织查询并管理 Delivery Request 内容与生命周期状态。
- `skills/wayline-admin-estimate`：分析需求并提交或恢复 Task Graph Version。
- `skills/wayline-admin-review`：审查版本并操作审批流程。
- `skills/wayline-admin-execution`：更新任务执行态并以 Developer Profile 身份发表节点评论。

它保存在私有仓库中，仅供本地安装和使用，不配置托管 CI，也不随公开 User 包发布，从而避免向普通用户暴露管理端命令与 API 结构。

## 开发

```bash
npm install
make build dev
make build prod
npm run check
```

dev/prod 构建会固化不同的 Cloudflare Gateway，不支持运行时 API URL。凭证存放在 `~/.wayline/credentials/`；业务命令输出 `wayline-cli-result/v1` JSON，鉴权和帮助输出人类可读文本。

TypeScript 版本兼容旧 Go CLI 的凭证格式；迁移期间不要并发运行两个实现。
