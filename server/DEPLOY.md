# 账号与云同步部署

## 当前验证

- 本机 Wrangler 已在独立 SQLite 测试库应用三份 D1 迁移。
- 在本机 workerd 和 D1 联合验证了注册、会话、同步读写、注销与注销后的会话失效。手机尺寸浏览器验证使用模拟接口，覆盖注册跳过邮箱、旧资料导入、离线退出和备站游客模式。
- Cloudflare 临时 Worker 的健康请求返回 200。本机测得密码哈希探针 200，用时约 0.68 秒，包含网络时间。临时域名只能证明候选运行时可用。
- 权威 DNS 当前由 DNSPod 提供。公开查询确认 `api.touxianta.top` 尚未配置。已核对控制台的五条记录，包括根域各两条 A、AAAA 和 GitHub Pages 验证 TXT。
- 站主同意迁移 DNS 管理并保留现有 GitHub Pages。迁移前核对并复制根域名、`www`、域名所有权验证和其他仍在用的记录。旧 DNS 记录保留直至主站及证书验证成功。
- 正式 API 的 HTTPS、Cookie、国内手机网络和真实邮件投递需在目标环境验收。

## 本机检查

在 `server/` 中使用 Node.js 24 运行以下命令。

```powershell
npm ci
npm test
npx wrangler deploy --dry-run
npx wrangler d1 migrations apply touxianta-accounts-local --local
```

当前配置里的数据库 ID 仅用于本机。生产数据库单独创建并写入实际 ID。将 `AUTH_SECRET` 和 `RESEND_API_KEY` 写进 Worker secrets。 `AUTH_SECRET` 使用至少 32 字节随机材料。 `MAIL_FROM` 使用已验证的发信地址。按站主批准的域名计划配置 `api.touxianta.top`。先验证独立 API，随后开放网页入口。

## 验收与回退

- 按开发计划走通国内手机浏览器、安卓 App 和备站。用测试账号验证 QQ、163 邮箱、找回、注销、离线队列及跨端删除。
- 监测失败时保留生产数据库和本机队列，回退该次前端发布，使公开书库和游客书篓可继续使用。
- 域名切换异常时恢复登记处原权威 DNS 服务器，使用保留的原 DNSPod 记录恢复；再次检查主站 HTTPS。
