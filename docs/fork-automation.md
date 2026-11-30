# Fork 同步与镜像发布

## 范围与验收

本配置为 `SexyAhri/qq-farm-bot-404` 增加自动部署产物与上游同步，复用现有
`core/Dockerfile`。上游是 `muyuewang/qq-farm-bot-404` 的 `main` 分支。
只向当前 fork 写入提交和发布镜像，不向上游推送，也不创建上游 PR。

验收条件：main 推送可发布双架构镜像；定时同步保留 fork 独立提交；冲突不推送；
同步产生的提交在同次运行内构建；无更新的定时运行跳过构建；部署沿用既有数据卷。

## 工作流

`.github/workflows/image-and-upstream.yml` 包含同步准备与发布两个 job：

- 向 fork 的 `main` 推送：构建当前 main 并发布镜像。
- 每六小时：读取上游 `main`，通过普通 merge 合入 fork，再构建合并后的提交。
  计划时间为北京时间 02:23、08:23、14:23、20:23，GitHub 调度可能延迟。
- 手动运行：可选择先同步上游，或只构建现有 main；只允许在 main 上运行。
- 定时检查没有变化时不重复构建；手动运行仍会构建，可用于重试发布失败。

同步使用 `GITHUB_TOKEN` 推送至 `origin`。这种推送不会再次触发 push 工作流，
因此发布 job 直接依赖同步 job，并按其输出的完整 commit SHA 检出代码。
整个工作流共享并发组，避免旧运行晚于新运行覆盖 `latest`。

同步脚本将 upstream 的推送地址设为 `DISABLED`，唯一推送目标为
`origin HEAD:refs/heads/main`，不使用强推。冲突会中止合并并让运行失败；需要在
自己的 fork 中解决冲突后再运行。上游同步成功而构建失败时，fork 代码已经更新，
但 `latest` 仍保持上一次成功发布的版本。

## 首次启用

1. 把这些配置提交并推送到自己的 fork 的 `main`。
2. 在 fork 的 Actions 页面启用工作流（fork 的工作流可能默认禁用）。
3. 在仓库 Actions 设置中允许所用 Actions，并允许工作流按配置取得写权限。
   同步 job 使用 `contents: write`，发布 job 使用 `packages: write`。
4. 手动运行 **Sync upstream and publish image**，确认同步与两种架构构建成功。
5. 首次发布后检查 GHCR Package 可见性。需要免登录拉取时，将该 Package 设为 Public；
   私有包需要部署机器先完成 `docker login ghcr.io`。

默认不需要 Docker Hub 密码或额外 PAT。可选仓库变量 `UPSTREAM_REPOSITORY`
用于更换上游，值为 `owner/repository`，默认值就是本项目当前 upstream。

如果分支保护禁止 bot 直接更新 main，或上游更新工作流文件导致令牌权限拒绝，
本次同步会失败而不会强行覆盖；在自己的 fork 手工完成该次合并，或按仓库策略
调整授权后重跑。公开仓库长期无活动时，GitHub 可能停用定时工作流，需要在 Actions
重新启用。失败详情在 Actions 运行日志中查看。

## 镜像与部署

镜像地址按当前仓库名转小写生成，本 fork 为：

```text
ghcr.io/sexyahri/qq-farm-bot-404:latest
ghcr.io/sexyahri/qq-farm-bot-404:sha-<完整提交SHA>
```

包含 `linux/amd64` 和 `linux/arm64`。SHA 标签便于固定版本和回退。

使用独立的镜像部署配置，不与原构建版 Compose 叠加：

```bash
docker compose -f docker-compose.image.yml pull
docker compose -f docker-compose.image.yml up -d
docker compose -f docker-compose.image.yml logs -f
```

原来的 `docker-compose.yml` 继续用于本地源码构建。两种配置使用相同容器名与
命名数据卷；切换前停止旧容器，保留数据卷，不要执行 `down -v`。
发布新镜像不会自动更新已运行的容器，需要重新执行上面的 pull 与 up。

可在部署目录 `.env` 中配置端口、时区或固定镜像版本：

```dotenv
PORT=3007
TZ=Asia/Shanghai
FARM_IMAGE=ghcr.io/sexyahri/qq-farm-bot-404:latest
```

相关官方说明：
- https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow
- https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/publish-docker-images
- https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry
