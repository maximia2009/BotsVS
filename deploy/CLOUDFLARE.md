# Cloudflare 自行部署

用 `bun run cf:dev` 启动隔离的本地 workerd。正式发布前，在 `wrangler.jsonc` 设置自己的 Worker、账户和域名，保留已有 SQLite Durable Object。核对远端变量与帐号后，在获准发布时执行 `bun run cf:deploy`。

用 `wrangler secret put` 设置 Google 和 GitHub 的 OAuth 客户端 ID 和密钥。在两个供应商处登记实际 HTTPS origin 下的 `/auth/google/callback` 和 `/auth/github/callback`。

发布后执行 `bun run smoke:public https://你的域名`，再验证真实浏览器观战和 OAuth。容量取决于账户实际配额与流量。
