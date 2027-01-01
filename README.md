# Git Pulse

**看见并行开发，沿着真实提交找到汇合点。**

Git Pulse 是一个纯静态的 GitHub 仓库监控网页，适合多个开发者或 AI 同时推进同一项目。它把远端分支、提交关系和最近变化放进一个可交互的深色界面：看哪个方向在更新，展开分支，选择节点，再跳回 GitHub 查看原始提交。

监控软件源码可以公开，所观察的工程仍然可以是私有仓库。每个浏览器独立认证，GitHub Token 只在当前浏览器解锁使用；静态服务器不代理 GitHub API，也没有保存工程数据的数据库。

> 0.2.0 提供网页源码、Docker 配置和自动测试。仓库中的工作流只测试，不推送镜像、不发布 Pages、不部署服务器。执行下方部署命令才会创建运行中的服务。

## 界面与交互

- **真实 Git 拓扑。** 使用提交 SHA 与 `parents` 关系连线；普通提交、合并节点、分支头和未载入边界分别展示。
- **多方向视图。** 分支按命名分组，搜索或选择具体分支后缩小可视范围。分组是工程方向，不代表 AI 实例数量。
- **动态监控。** 检测远端新增、更新、删除分支；本次浏览器会话内的变化保留在事件流里。
- **细腻动效。** 背景光晕、图中路径流动、节点提示、面板与统计值过渡。减少动态效果偏好会被尊重，后台页减少视觉工作。
- **无凭据演示。** 可以先使用明确标为“模拟”的合成提交历史查看界面。演示不包含任何真实项目名称、分支、提交说明或代码。
- **节点详情。** 查看完整 SHA、作者、时间、父提交与引用分支，并在 GitHub 打开对应提交。

## 本地预览

安装 Python 3 后，在仓库目录执行：

```bash
python3 -m http.server 8080 --bind 127.0.0.1
```

打开 [http://localhost:8080](http://localhost:8080)。本地预览用于查看界面和交互；生产部署使用下方 Nginx 容器，它额外提供 CSP、只读方法限制与健康检查。

不要通过双击 `index.html` 的 `file://` 地址运行；JavaScript 模块和浏览器加密需要正常的网页来源。

## Docker 部署

需要已安装 Docker Engine 和 Compose V2。网页运行时不需要 Node.js、npm 或数据库。

### 本机，或已有 HTTPS 反向代理

```bash
git clone https://github.com/yukaichao-ai/git-pulse.git
cd git-pulse
docker compose up -d --build --wait
docker compose ps
```

默认地址为 [http://localhost:8080](http://localhost:8080)，只绑定服务器的 `127.0.0.1`。已有反向代理时，将自己的 HTTPS 域名转发到同机的 `127.0.0.1:8080`；容器网络中的代理则转发到 `web:8080`。不要把 loopback 的地址当成另一台电脑可访问的网址。

可用环境变量改变宿主端口或镜像名：

```bash
GIT_PULSE_PORT=8090 docker compose up -d --build --wait
```

`GIT_PULSE_IMAGE` 可指定自己构建或发布的镜像；本仓库目前不会自动向镜像仓库推送。`NGINX_IMAGE` 可指定经过验证的 Nginx 基础镜像或固定摘要。默认使用 Nginx 官方维护的 `ghcr.io/nginx/nginx-unprivileged:stable-alpine`，重建时可用 `docker compose build --pull` 获取更新。

容器配置包括：

| 项目 | 配置 |
| --- | --- |
| Web 进程用户 | `101:101`，非 root |
| 根文件系统 | 只读 |
| 临时目录 | `/tmp` 内存文件系统，16 MiB，`noexec` / `nosuid` |
| Linux capabilities | 全部移除，禁止获取新权限 |
| 对外监听 | 默认只绑定 `127.0.0.1:8080` |
| 健康检查 | `GET /healthz`，返回 `ok` |
| 请求方法 | 只接受 GET / HEAD |
| 静态内容 | 构建白名单中的 HTML、CSS、JS 和 SVG |
| GitHub 访问 | 浏览器直连 `https://api.github.com` |

服务器不会挂载 Docker socket、源码工作区或任何凭据文件。

### 可选：用 Caddy 提供 HTTPS

如果没有现成代理，可使用附带的 Caddy 配置。先将自己拥有的域名解析到服务器，并确保 TCP 80 / 443 可用于这个服务；UDP 443 用于 HTTP/3。下面的 `pulse.example.com` 只是说明用占位域名，必须替换。

```bash
GIT_PULSE_DOMAIN=pulse.example.com \
  docker compose -f compose.yaml -f compose.https.yaml up -d --build --wait
```

Caddy 自动申请和续期证书，证书保存在独立 Docker volume。它以 `1000:1000` 运行，容器内使用 8080 / 8443，宿主机映射为 80 / 443。应用本身仍只提供静态文件。首次 HTTPS 验证需要 DNS 和网络条件满足；`--wait` 的 Web 健康状态不等于证书已签发。

已有 80 / 443 服务时，请使用现有代理，不要停止其他服务。此配置不会自动修改 DNS、防火墙或宿主机软件。

### 更新与停止

```bash
git pull --ff-only
docker compose build --pull
docker compose up -d --wait
```

采用 Caddy 时，为更新命令加上同样的 `-f compose.yaml -f compose.https.yaml` 和 `GIT_PULSE_DOMAIN`。停止本项目使用相同 Compose 文件执行 `docker compose down`；不加 `--volumes` 可以保留 Caddy 证书。

## 浏览器独立认证

1. 在 [GitHub 的 fine-grained PAT 页面](https://github.com/settings/personal-access-tokens/new) 创建 Token，只选择需要观察的仓库，并设置 **Contents: Read-only**；Metadata 读取权限由 GitHub 必要授权提供。无需给网页写入权限。
2. 在网页中输入 `owner/repository` 和 Token。若要在当前浏览器保存，设置至少 12 个字符的本地解锁口令。
3. 本地凭据库使用 WebCrypto：PBKDF2-SHA256、随机 salt、随机 IV 和 AES-256-GCM。浏览器的 localStorage 只保存密文，解锁口令不保存。
4. 刷新或锁定后需要重新解锁。取消“保存”则只在本次页面内存中使用；不同设备、浏览器、配置文件、站点来源互不共享登录状态。

Token 通过 HTTPS `Authorization` 请求头直接发往 GitHub。网页服务器只收到静态资源请求；不应将 Token 放进 URL、环境变量、Docker build args 或仓库文件。

**解锁口令忘记后没有服务器恢复渠道。** 删除本地凭据，重新输入 GitHub Token 即可建立新的本地凭据库。删除按钮删除浏览器中的密文，不承诺设备存储介质层面的安全擦除。Token 的撤销与权限修改仍在 GitHub 中完成。

### 站点信任与 HTTPS

WebCrypto 在可信 HTTPS 来源或 localhost 下使用。远端 HTTP 页面可用于查看演示，但不应在其中输入真实 Token。不要为运行本软件关闭浏览器证书检查。

浏览器本地加密保护的是保存状态，不是被恶意脚本控制后的浏览器。只在自己信任的站点使用，站点运营方可以替换 JavaScript。建议使用独立来源，避免与不可信网页共享 origin；例如同一个 `owner.github.io` 下的多个项目通常共享同源存储。

Nginx 配置的 CSP 只允许本地脚本和样式，网络连接限定为 GitHub API。没有外部字体、第三方 CDN、遥测或服务工作线程。使用其他静态主机时，需要自行复制等效响应头；仅上传 HTML 不会自动应用 `nginx.conf`。

## 实时性的准确范围

默认周期性检查远端分支，页面中可选择刷新间隔。它是自动轮询，不是 GitHub webhook 推送；初次载入历史、网络速度、GitHub 配额和浏览器后台限制都会影响更新延迟。ETag 缓存与历史去重减少重复读取，限流或权限错误会显示状态并退避。

图中的统计仅针对已经加载的提交窗口。主线与各分支的历史按需读取，边界虚线表示父提交尚未载入或被当前窗口截断，不能将它理解成断开的实际历史。

合并节点指至少存在两个真实父提交的 Git commit。Squash merge、rebase merge 不一定产生这样的节点，不能只看图就判断是否发生过 Pull Request 合并。监控器也看不到尚未 push 的代码、模型的思考或机器上的未提交更改，因此不显示未经证实的“模型在线数”或“任务完成率”。

分组规则位于 `core.js` 的 `GROUPS` 与 `groupOf()`。可以根据自己团队的命名习惯调整；目前没有把分支作者映射到模型身份的后台服务。当前 API 目标是 github.com，不包含 GitHub Enterprise Server 适配。

## 开发与验证

需要 Node.js 22 或以上；没有运行时 npm 依赖，无需 `npm install`。

```bash
npm run check
npm test
```

在已启动的 Web 容器上验证响应头、资源和错误响应：

```bash
npm run test:container
```

测试其他地址时使用：

```bash
GIT_PULSE_TEST_URL=http://127.0.0.1:8090 npm run test:container
```

`.github/workflows/test.yml` 在推送与 PR 时进行以下检查：

1. JavaScript 语法与单元测试。
2. 两份 Compose 配置解析。
3. 构建镜像，在 CI runner 的 loopback 上临时启动只读容器。
4. 校验健康检查、六个静态资源、CSP、隐藏文件不暴露、HTTP 方法限制。
5. 在隔离的 CI 环境安装固定版本的 Playwright，使用 Chromium 在实际 Nginx CSP 下测试网页。截图与 JSON 报告只包含合成演示数据，保存为 CI 工件。
6. 销毁测试容器。

CI 没有 `packages: write` 或服务器凭据，不会推送镜像或部署站点。工作流使用官方 Actions 的明确主版本；更新版本后应重新跑完整测试。

浏览器测试脚本也可在已安装 Playwright 1.66.1 与 Chromium 的开发环境执行 `npm run test:ui`。它使用 `PULSE_BASE_URL`，默认地址以脚本定义为准。Playwright 只是开发验证工具，不会复制进容器或发布给网页访客。

真实私有仓库的只读 Token 连接仍需由获得该仓库授权的浏览器验证。合成演示测试不代表已经读取过任何真实私有工程。

## 参考文档

- [GitHub 分支 REST API](https://docs.github.com/en/rest/branches/branches)
- [GitHub 提交 REST API](https://docs.github.com/en/rest/commits/commits)
- [Nginx 非特权容器](https://github.com/nginx/docker-nginx-unprivileged)
- [Docker 的 GitHub Actions 构建指南](https://docs.docker.com/build/ci/github-actions/)
- [Caddy HTTPS 快速开始](https://caddyserver.com/docs/quick-starts/https)
