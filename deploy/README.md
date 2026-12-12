# 自行部署

Linux 使用一个 Bun 实例并搭配本机 HTTPS 反代。核对 systemd 模板的用户、Bun 路径和数据目录。将 `production.env.example` 安装成服务的私有环境文件，配置域名与 OAuth。将站点配置并入现有 Caddyfile，验证后再重载。

升级前生成 SQLite 快照，并用独立副本验证恢复及历史回放。妥善保管备份，回退版本前检查数据兼容性。上线后执行 `bun run smoke:public https://你的域名`，再用外部设备验收参赛和观战。

[Cloudflare](CLOUDFLARE.md)
