# Git Pulse

**看见并行开发，沿着真实提交找到汇合点。**

**在线使用：** [pulse.虞凯朝.cn](https://pulse.xn--w9q392c0zw.cn/) · **免凭据预览：** [pulse.虞凯朝.cn · 动态演示](https://pulse.xn--w9q392c0zw.cn/?demo=1)

Git Pulse 是一个纯静态的 GitHub 仓库监控网页，适合多个开发者或 AI 同时推进同一项目。它把远端分支、提交关系和最近变化放进一个可交互的深色界面：用立体汇合图看开发方向如何生长、合流，自动收拢连续历史，再按需要切换平面视图或逐条提交记录。

监控软件源码可以公开，所观察的工程仍然可以是私有仓库。每个浏览器独立认证并管理保存的仓库，凭据可选择密码加密或明文保存；静态服务器不代理 GitHub API，也没有保存工程数据的数据库。

> 通过 Nginx / OpenResty 提供纯静态网页：只需 14 个运行文件，无需 Node.js、数据库或构建步骤。词语聚类和立体绘制都在当前浏览器执行。Docker / Compose 仍作为可选部署方式提供；仓库工作流只测试，不自动推送镜像或部署服务器。

## 看见开发与汇合

- **立体视图**：从可旋转的空间布局观察分支、主线和真实合并节点；节点详情保留 SHA、父提交和 GitHub 原始记录入口。
- **平面视图**：用同一份 Git 父子关系查看更清楚的结构，适合比较密集的分支路径。
- **提交历史**：保留逐条提交列表，便于核对具体说明、作者、时间与完整父子关系。
- **自动收拢**：压缩连续的普通提交，保留分叉、合并和历史边界；展开后可以继续检查原始节点。压缩改变显示，不会删除或修改远端分支。

实时变化来自浏览器新收到的 GitHub 提交和引用更新：实际新节点出现时显示生长，存在多个父提交的新合并节点才显示汇合。首次读取旧历史属于历史加载，不应理解成模型正在执行工作。

### 每个仓库自己的词语分组

工作流分组使用分支名称和有限的近期提交摘要，在浏览器中拆词并按词语相似度聚类。分支名称给予更高权重；通用前缀、流水号和哈希等噪声会降低或排除影响，分类名称来自代表词。主线单独显示，低信息分支保留在未分类区域。

实现采用 TF-IDF 风格的词权重、余弦相似度和组间平均相似度约束，减少一个共同词把无关方向连成大组的情况。中文使用浏览器分词能力，缺少该能力时保留短词，并用相邻双字词拆分长词。在“分享配置”中可以调整最多分组数和自定义忽略词，这些参数也能一起复制给其他浏览器。

CAM、DISP、ETH 等不再是全局固定栏目。硬件项目、网站项目或其他仓库会根据各自词语形成分组；同一次连接中尽量复用分组身份、颜色和位置，减少刷新时的跳动。相似词语是浏览线索，不等于可靠的任务理解或模型身份识别，组后的数字仍然只是远端分支数量。

分支文本和聚类结果只在当前页面内处理，不发送给额外的模型服务，也不增加服务器数据库或 GitHub 写入权限。

### 复制、粘贴分享配置

打开“分享配置”，复制当前配置文字，便可粘贴到另一台设备或另一个浏览器导入。配置包含仓库名称、视图、刷新间隔、聚类参数、视角参数以及选择的凭据形式，不包含提交内容或自动生成的聚类结果。

| 保存方式 | 分享内容 | 接收方使用方式 |
| --- | --- | --- |
| 密码加密 | 加密凭据，不含明文 Token 或解锁口令 | 导入后输入口令解密，再连接 |
| 不加密 | 明文 Token | 导入后点击连接 |
| 无 Token | 仓库与展示设置 | 公开仓库可匿名连接，私有仓库另行提供 Token |

**获得明文 Token 的人可以访问它已获授权的仓库。** 分享窗口会明确提醒，复制前须勾选确认；加密分享同样要求确认，并且仍需接收方知道解锁口令。导入会先验证内容，不会把原会话的 Token 发给新仓库；格式错误或不支持的配置保留当前工作状态。导入的新凭据只有在点击仓库卡或输入解密口令后才参与连接。同一仓库的展示设置可以立即应用到当前页面，导入其他仓库则先清空原会话数据。

### 首页的保存仓库

成功保存后，仓库会出现在首页卡片中，点击即可恢复该仓库的连接设置。多个仓库可以选择同一份已保存 Token，避免重复填写和保存。新增 Token 默认启用密码加密，也可选择不加密；不加密模式会在当前浏览器保存明文 Token。解锁口令只可在当前页面会话内复用，不写入配置文本或浏览器持久存储。

仓库卡片保存仓库与展示设置，并引用一份本地凭据。删除一张仓库卡片不会删除其他仓库共用的凭据。分享时会带上这份凭据对应的加密内容或明文 Token，不把本地凭据编号当成接收方可用的授权。

## 界面预览

以下为 **v0.3 的浏览器截图**，全部使用合成演示数据或空白输入，不包含真实私有工程数据或凭据。也可以直接打开[动态演示](https://pulse.xn--w9q392c0zw.cn/?demo=1)拖动视角、切换视图和展开历史。

### 立体汇合与自动收拢

主线按真实父子关系贯穿图谱，不同词语分组使用不同颜色。连续的普通历史收拢为带数字的段；分叉、合并、当前分支头和未载入边界会保留，点击数字可展开原始提交。

![Git Pulse 立体汇合视图，展示按词语归组的合成分支、主线与折叠历史](docs/screenshots/flow-3d-demo.png)

### 平面汇合

使用同一份 Git 拓扑切换到平面布局，适合逐条比较路径；无需重新连接或重新下载仓库。

![Git Pulse 平面汇合视图，展示相同的合成提交关系](docs/screenshots/flow-flat-demo.png)

### 一个 Token，多张仓库卡

凭据独立保存，仓库卡引用所选凭据。截图中的两个仓库使用同一份合成测试凭据，卡片会显示保护方式、关联数量以及当前连接状态。实际 Token 不显示在卡片中。

![Git Pulse 首页仓库卡，同一份合成凭据关联两个仓库](docs/screenshots/repository-cards.png)

<details>
<summary>查看逐条提交与合并详情</summary>

左侧选择词语分组，中间查看逐条提交，右侧核对 SHA、父提交和引用分支。图片中的数据为合成示例。

![Git Pulse 提交明细中的合成分支历史](docs/screenshots/desktop-demo.png)

![Git Pulse 合成合并节点及父提交详情](docs/screenshots/merge-detail.png)

</details>

<details>
<summary>查看首页与连接设置</summary>

首页可以添加仓库、导入配置或体验演示。添加仓库时选择已有 Token 或新建凭据，并选择是否加密保存；以下输入框均为空白。

<img src="docs/screenshots/initial-screen.png" alt="Git Pulse 首页和添加仓库入口" width="1100">

<img src="docs/screenshots/vault-settings.png" alt="Git Pulse 浏览器本地凭据设置，敏感输入均为空白" width="820">

</details>

<details>
<summary>查看手机布局</summary>

小屏幕使用纵向布局，仍可切换三种视图、展开收拢历史和查看节点详情。截图启用了减少动态效果偏好。

<img src="docs/screenshots/mobile-flow-demo.png" alt="Git Pulse 手机立体汇合视图，使用合成演示数据" width="360">

<img src="docs/screenshots/mobile-demo.png" alt="Git Pulse 手机提交明细，使用合成演示数据" width="360">

</details>

## 界面与交互

- **真实 Git 拓扑。** 使用提交 SHA 与 `parents` 关系连线；普通提交、合并节点、分支头和未载入边界分别展示。
- **词语聚类。** 分支名称与近期摘要共同形成当前仓库的分组；搜索或选择具体分支后缩小可视范围。分组不代表 AI 实例数量。
- **动态监控。** 检测远端新增、更新、删除分支；本次浏览器会话内的变化保留在事件流里。
- **细腻动效。** 背景光晕、图中路径流动、节点提示、面板与统计值过渡。减少动态效果偏好会被尊重，后台页减少视觉工作。
- **无凭据演示。** 可以先使用明确标为“模拟”的合成提交历史查看界面。演示不包含任何真实项目名称、分支、提交说明或代码。
- **节点详情。** 查看完整 SHA、作者、时间、父提交与引用分支，并在 GitHub 打开对应提交。

## 静态部署（推荐）

已有 Nginx、OpenResty 或可管理静态站点的面板时，直接创建一个独立站点即可。网页没有服务端应用进程，不需要安装 Node.js、运行 npm 构建或准备数据库。

只将下面 **14 个运行文件**复制到站点根目录：

```text
index.html
style.css
flow.css
connections.css
app.js
core.js
api.js
lexical.js
flow.js
config.js
profiles.js
connections.js
motion.js
favicon.svg
```

其余源代码、文档、测试、截图和配置文件不需要放进站点根目录。不要上传 Token、解锁口令或其他凭据文件。

配置时完成以下几项：

1. 绑定自己的独立域名，默认文档设为 `index.html`，启用可信 HTTPS 与证书自动续期。
2. 正确提供 JavaScript、CSS 与 SVG 的 MIME 类型；资源不存在时返回 404，不把所有路径都重写成首页。
3. 将仓库 `nginx.conf` 中的 CSP、`nosniff`、禁止嵌入、无 Referer、`no-store` 等响应头应用到这个站点。该文件本身是容器用的完整 Nginx 配置，**不要直接覆盖现有服务器的全局配置**。
4. 站点只接受 GET / HEAD，其他方法返回 405；配置 `GET /healthz` 返回 200 和 `ok`，便于上线检查。

当前[线上实例](https://pulse.xn--w9q392c0zw.cn/)使用独立域名、HTTPS 和现有 OpenResty。发布时应核对全部 14 个运行文件的哈希、健康检查和 CSP 响应。服务器只提供静态文件，浏览器自行连接 GitHub API。

更新时先备份当前完整运行文件集，再完整替换为同一提交的 14 个文件，避免 HTML 和 JavaScript 混用不同版本。检查页面、资源与健康端点后完成更新；需要回滚时恢复整套旧文件。

## 本地预览

安装 Python 3 后，在仓库目录执行：

```bash
python3 -m http.server 8080 --bind 127.0.0.1
```

打开 [http://localhost:8080](http://localhost:8080)。本地预览用于查看界面和交互；生产环境可直接使用上方的 Nginx / OpenResty 静态站点，或选择下方容器方式。Python 预览服务器不会自动应用生产响应头、方法限制或健康检查配置。

不要通过双击 `index.html` 的 `file://` 地址运行；JavaScript 模块和浏览器加密需要正常的网页来源。

## Docker 部署（可选）

如果希望独立运行 Web 服务，可使用本仓库保留的 Docker 配置；已有静态站点时无需再启动容器。此方式需要 Docker Engine 和 Compose V2，网页运行时仍不需要 Node.js、npm 或数据库。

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

1. 在 [GitHub 的 fine-grained PAT 页面](https://github.com/settings/personal-access-tokens/new) 创建 Token。**Repository access（仓库范围）**选择需要观察的仓库；若确实需要观察账号下所有仓库，可选 **All repositories**。然后在 **Repository permissions（仓库权限）**单独添加 **Contents: Read-only**；Metadata 读取权限由 GitHub 必要授权提供。创建或修改后保存，并回到 Token 详情页确认已生效。无需给网页写入权限。
2. 在网页中输入 `owner/repository` 和 Token。若要保存，可选择密码加密或不加密；加密模式需要至少 12 个字符的本地解锁口令。
3. 加密保存使用 WebCrypto：PBKDF2-SHA256、随机 salt、随机 IV 和 AES-256-GCM，localStorage 中只保存对应凭据的密文。不加密保存则写入明文 Token，两种方式都不会把本地解锁口令写入持久存储。
4. 首页卡片可以重新打开已保存仓库。加密记录需要解锁，不加密记录可直接连接；取消“保存”则只在本次页面内存中使用。不同设备、浏览器、配置文件、站点来源互不自动共享登录状态，可通过上述配置复制、粘贴流程迁移。

Token 通过 HTTPS `Authorization` 请求头直接发往 GitHub。网页服务器只收到静态资源请求；不应将 Token 放进 URL、环境变量、Docker build args 或仓库文件。

**解锁口令忘记后没有服务器恢复渠道。** 删除对应保存项，重新输入 GitHub Token 即可建立新的本地凭据记录。删除操作不承诺设备存储介质层面的安全擦除。Token 的撤销与权限修改仍在 GitHub 中完成。

### 连接时提示仓库不可见

GitHub 网页已经登录，不代表粘贴到 Git Pulse 的 Token 已获得相同权限。连接私有仓库时，核对 **这枚 Token 已保存的配置**：

| 检查项 | 应有设置 |
| --- | --- |
| Resource owner | 目标仓库所属账号或组织 |
| Repository access | `Only select repositories` 中包含目标仓库，或按需选择 `All repositories` |
| Repository permissions | `Contents: Read-only`，以及 GitHub 必需的 Metadata 读取权限 |
| 保存结果 | 创建时提交生成；修改已有 Token 后点击 `Update`，再检查详情页 |

`Public repositories` 只覆盖公开仓库。**选择全部仓库与添加 Contents 读取权限是两个独立步骤**，只完成其中一项不能保证读到私有仓库的分支和提交。

如果错误出现在读取仓库信息阶段，请核对 `owner/repository`、Resource owner 和仓库授权范围；如果提示“无法读取分支”，优先检查 Contents 权限。Token 无效或过期会显示独立提示。连接失败后可以保留输入重试；连接成功、关闭连接窗口或锁定时清空敏感输入。

调试时可以取消保存仓库，仅在当前页面使用 Token，无需创建本地解锁口令。截图和反馈只需包含错误文字，勿包含 Token 或口令。

### 站点信任与 HTTPS

WebCrypto 在可信 HTTPS 来源或 localhost 下使用。远端 HTTP 页面可用于查看演示，但不应在其中输入真实 Token。不要为运行本软件关闭浏览器证书检查。

浏览器本地加密保护的是保存状态，不是被恶意脚本控制后的浏览器。只在自己信任的站点使用，站点运营方可以替换 JavaScript。建议使用独立来源，避免与不可信网页共享 origin；例如同一个 `owner.github.io` 下的多个项目通常共享同源存储。

Nginx 配置的 CSP 只允许本地脚本和样式，网络连接限定为 GitHub API。没有外部字体、第三方 CDN、遥测或服务工作线程。使用其他静态主机时，需要自行复制等效响应头；仅上传 HTML 不会自动应用 `nginx.conf`。

## 实时性的准确范围

默认周期性检查远端分支，页面中可选择刷新间隔。它是自动轮询，不是 GitHub webhook 推送；初次载入历史、网络速度、GitHub 配额和浏览器后台限制都会影响更新延迟。ETag 缓存与历史去重减少重复读取，限流或权限错误会显示状态并退避。

图中的统计仅针对已经加载的提交窗口。主线与各分支的历史按需读取，边界虚线表示父提交尚未载入或被当前窗口截断，不能将它理解成断开的实际历史。

合并节点指至少存在两个真实父提交的 Git commit。Squash merge、rebase merge 不一定产生这样的节点，不能只看图就判断是否发生过 Pull Request 合并。监控器也看不到尚未 push 的代码、模型的思考或机器上的未提交更改，因此不显示未经证实的“模型在线数”或“任务完成率”。

词语聚类实现位于 `lexical.js`，立体／平面绘制与压缩逻辑位于 `flow.js`。没有把分支作者映射到模型身份的后台服务。当前 API 目标是 github.com，不包含 GitHub Enterprise Server 适配。

## 开发与验证

需要 Node.js 22 或以上；没有运行时 npm 依赖，无需 `npm install`。

```bash
npm run check
npm test
```

在已启动、采用本项目响应策略的静态站点或 Web 容器上验证响应头、资源和错误响应（命令名沿用 `test:container`）：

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
4. 校验健康检查、十三个静态资源、CSP、隐藏文件不暴露、HTTP 方法限制。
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
