<div align="center">

<p>
  <a href="https://trendshift.io/repositories/263663?utm_source=trendshift-badge&amp;utm_medium=badge&amp;utm_campaign=badge-trendshift-263663" target="_blank" rel="noopener noreferrer"><img src="https://trendshift.io/api/badge/trendshift/repositories/263663/daily?language=TypeScript" alt="aozorae/EdgeSSH | Trendshift" width="250" height="55"/></a>
</p>

# EdgeSSH · 开源 WebSSH 工作台

<p><strong>浏览器里的 SSH 终端与 SFTP 文件管理，运行在你自己的 Cloudflare 上。</strong></p>

把主机管理、在线终端、文件传输、进程监控与远程 HTTP 服务预览，收进一个个人服务器管理工作台，无需额外维护 SSH 中转服务器。

<p><sub>An open-source, self-hosted WebSSH client on Cloudflare Workers — browser-based SSH terminal, SFTP file manager, and server monitoring.</sub></p>

**Cloudflare-native · Self-hosted · Single-admin · Open source**

<br />

<p>
  <a href="https://workers.cloudflare.com/"><img src="https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&amp;logoColor=white" alt="Cloudflare Workers" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-546E7A" alt="Apache License 2.0" /></a>
  <a href="https://edgessh-docs.pages.dev/"><img src="https://img.shields.io/badge/Docs-EdgeSSH-0B84F3" alt="EdgeSSH 产品与使用文档" /></a>
</p>

<br />

<p>
  <strong><a href="https://edgessh-docs.pages.dev/deploy/actions">快速部署</a></strong> ·
  <a href="#功能特性">功能特性</a> ·
  <a href="#安全设计">安全设计</a> ·
  <a href="#本地开发">本地开发</a> ·
  <a href="https://edgessh-docs.pages.dev/">文档站 →</a>
</p>

<br />

![EdgeSSH WebSSH 工作台：全球主机总览与服务器管理](docs/images/showcase/01-dashboard.png)

<sub>全部演示数据使用文档保留地址与虚构信息，不对应任何真实服务器。</sub>

<br />

**你的服务器 · 你的凭据 · 你的 Cloudflare · 你的 SSH 工作台**

</div>

<details>
<summary><strong>快速导航 · 功能、部署与技术说明</strong></summary>

- **了解产品**：[为什么是 EdgeSSH](#为什么是-edgessh) · [功能特性](#功能特性) · [当前支持](#当前支持)
- **开始使用**：[快速部署](#快速部署) · [认证方式](#认证) · [完整部署指南](https://edgessh-docs.pages.dev/deploy/actions)
- **了解边界**：[安全设计](#安全设计) · [信任边界](#信任边界) · [端口转发安全](#端口转发安全)
- **参与开发**：[本地开发](#本地开发) · [项目结构](#项目结构) · [Contributing](#contributing)

</details>

---

## CLI / Agent 调用

本地 Agent 可以通过 CLI 使用现有主机、SSH 和文件功能，使用 Cloudflare Access 浏览器登录并复用令牌。需要先部署本次代码并安装 Node.js 22.12+ 与 cloudflared。

```sh
npm --prefix cli ci
npm install --global ./cli
edgessh login --url https://ssh.example.com
edgessh hosts
edgessh exec "主机名" --json -- 'uname -a'
edgessh get "主机名" /var/log/app.log ./app.log
```

支持交互终端、目录查看、上传下载、创建目录、重命名和删除。命令执行与文件操作按需连接，完成即断开，设有超时和输出上限。安装、指纹确认、Agent 用法和资源消耗说明见 [CLI 文档](cli/README.md)。

## 为什么是 EdgeSSH？

SSH 客户端不少，WebSSH 也算不上新鲜。

EdgeSSH 想解决的是另一件事：

> **能不能不再维护一套 SSH 中转服务器，却依然拥有一个随时能从浏览器打开的个人 SSH 工作台？**

EdgeSSH 把 WebSSH 的连接层、主机管理与工作台界面，一起部署在 Cloudflare 上。

浏览器只负责交互；应用逻辑与认证交给 Cloudflare Worker；每一个 SSH 会话都由独立的 Durable Object 承载，再通过 Cloudflare TCP Sockets 连到你的服务器。

<table>
<tr>

<td width="25%" valign="top">

### ☁️ Cloudflare Native

跑在 Cloudflare Workers 上。

不用再单独维护一台 WebSSH 中转 VPS。

</td>

<td width="25%" valign="top">

### 🧰 SSH Workspace

不只是一个 Terminal。

主机、文件、进程、代码片段和远程服务，都在同一个工作台里。

</td>

<td width="25%" valign="top">

### 🔐 Self-hosted

部署在你自己的 Cloudflare 账户里。

数据库、Worker 和配置，全部由你掌控。

</td>

<td width="25%" valign="top">

### 👤 Single Admin

面向个人服务器管理场景。

没有多租户、没有成员系统，也没有复杂的权限模型。

</td>

</tr>
</table>

<div align="center">

**它不只是塞进浏览器里的一个 Terminal。**

<p><strong>它是部署在 Cloudflare 上的个人 SSH 工作台。</strong></p>

</div>

---

## 功能特性

### 一个地方，管好你所有的服务器

EdgeSSH 把散落各处的服务器连接信息，收进统一的主机库。

在这里你可以：

- 保存、编辑服务器信息
- 搜索与整理主机
- 记录系统类型与服务器所在地
- 从 Dashboard 直接跳进 SSH
- 用密码、上传的 SSH 私钥或密钥链中的已有密钥认证
- 在不同设备间访问同一份工作区

主机资料与连接凭据会先用 **AES-256-GCM** 加密，再写入 D1。

### 密钥链

- 直接粘贴或上传未设口令的 OpenSSH Ed25519 / RSA / ECDSA 私钥；也可点击「生成」将 Ed25519 公私钥填入输入框，确认后保存
- 公钥可填写并校验，也可从私钥自动提取；支持复制公钥和按需下载私钥
- 私钥加密保存在 D1，列表不返回私钥；主机只保存密钥引用，连接时由 Worker 解密
- 同一密钥可用于多台主机，以及终端、文件管理和端口转发；仍被主机引用时不可删除

下载的私钥文件未设口令，请妥善保管。密钥链不会自动把公钥安装到目标服务器。

---

### 🖥️ SSH 在线终端 · Terminal

**打开浏览器，就是进了服务器。**

![EdgeSSH 实时 SSH 终端](docs/images/showcase/02-ssh-terminal.png)

基于 xterm.js 的交互式终端，支持：

- SSH 2.0
- PTY
- 窗口尺寸同步
- Keepalive
- 全屏终端
- UTF-8 / GB18030 / Big5
- 密码认证
- keyboard-interactive
- OpenSSH 私钥认证

![EdgeSSH 终端命令工作流](docs/images/showcase/03-terminal-command-workflow.png)

第一次连接某台服务器时，EdgeSSH 会先展示它的 **SHA-256 Host Key Fingerprint**。

只有你确认无误后，才会继续发送 SSH 凭据。

---

### 📁 SFTP 文件管理 · File Manager

**不必为了改一个文件,再多开一个工具。**

![EdgeSSH SFTP 文件管理](docs/images/showcase/05-sftp-file-manager.png)

EdgeSSH 内置了一个基于 SFTP 的文件管理器：

- 浏览服务器目录
- 上传与下载
- 新建文件夹
- 重命名
- 删除文件
- 键盘导航
- 文件类型图标
- 在线编辑文本文件（代码高亮、Markdown 预览、自动保存）
- 从文件管理器直接跳回 SSH Terminal

选中 js/ts/css/html/json/md 等文本文件即可在弹窗里编辑：CodeMirror 6 与语言包按需加载，Markdown 预览依赖仅在预览时加载。
小文件停止输入 3 秒后自动保存，自动写入至少间隔 10 秒；达到 128K 字符时改为 15 秒防抖、30 秒最小间隔。
Ctrl/Cmd+S 和关闭前的保存不受此间隔限制。保存仍传输整个文件，但不会为每次自动保存重新读取整个目录。
文本按扩展名白名单 + 单文件 2 MiB 限制，读取使用现有 SFTP 连接的 64 KiB 二进制分块，超限与二进制文件仍走下载。
保存前和 rename 前都核对远端 mtime；未能取得新版本时暂停自动保存，不会静默跳过检查后覆盖。
mtime 仅为秒级尽力检测，并非文件锁或原子比较写入，请避免多人同时编辑同一文件。
文件管理器按主机记住上次目录（只存在浏览器本地）。

Terminal 与 File Manager 共用同一个 SSH 会话，切换之间不必重新连接。

---

### 📊 服务器进程监控 · Server Monitor

![EdgeSSH 实时进程监控](docs/images/showcase/04-process-monitor.png)

在 SSH 会话里就能直接看到：

**CPU · Load · Memory · Swap · Processes · OS · Architecture**

不需要跳出工作台,也不需要在服务器上额外装一个 Agent。

---

### 🔌 HTTP 端口转发 · Port Forwarding

服务器上有些服务只监听：

```text
127.0.0.1:3000
```

在 EdgeSSH 里,同样可以打开它。

![EdgeSSH 隔离端口转发预览](docs/images/showcase/07-isolated-web-preview.png)

EdgeSSH 能借助已有的 SSH 会话,访问服务器本地的 HTTP 服务,并在浏览器里给出一个临时预览。

适合这些场景:

**开发服务器 · 本地 Dashboard · 管理面板 · 调试接口**

如果要打开的是一个不太信任的网页,可以改用独立的 Preview Worker,把预览页面和 EdgeSSH 管理界面隔离开来。

> Port Forwarding 不是一个通用反向代理。WebSocket、HTTPS 上游以及部分复杂 Web 应用,目前还有一些限制。

[查看端口转发与安全说明 →](#端口转发安全)

---

### 📝 命令片段库 · Code Snippets

![EdgeSSH 加密同步命令库](docs/images/showcase/06-command-library.png)

把常用命令存下来:

```bash
docker ps
df -h
free -h
journalctl -xe
```

需要的时候:

**搜索 → 填入 Terminal → 检查一遍 → 执行**

代码片段通过 D1 同步,而不是只存在某一个浏览器里。

---

### 定时任务

从侧栏打开「定时任务」，选择已连接并保存指纹的主机。支持直连、跳板和密钥链。默认按北京时间每天执行，也可选择其他固定 UTC 偏移，夏令时需手动调整。主 Worker 的 Cron 每 5 分钟检查一次，分钟只能选 00、05、10 等整档。即使关闭网页，任务仍会运行。实际开始可能延后，漏投时会回看前两个时段，同一计划时段只执行一次。

如果账号的 Cron 配额已满，部署时可将 GitHub 仓库变量 `TASK_SCHEDULER` 设为 `alarm`。首次打开「定时任务」或保存任务时启动独立的 Durable Object 闹钟，之后自动按相同的 5 分钟节奏调度。

例如，每天 09:05 运行 `systemctl is-active nginx`，选择正则表达式 `^active$`。退出码为 0 且标准输出有一行匹配时才继续。还可以选择仅检查退出码或包含指定文本。正则采用 RE2 多行模式，无需两侧的斜杠，不支持前后查找和反向引用。

- 每个工作区最多 24 个任务。一个工作流可按顺序执行 1 到 6 条单行命令，每条最多 4096 字节。各步共用 SSH 连接，独立执行，不继承上一步的工作目录和变量。
- 失败时可重试当前步骤 1 或 2 次。仍失败时可执行一次备用命令，随后停止，原任务仍记为失败。超时、断线或未收到退出码时直接停止，远端进程可能仍在运行。仅对可安全重复执行的命令开启重试。
- 单条命令最长 60 秒，SSH 认证和执行合计最长 120 秒。输出合计超过 16 KiB 时不再判定文本匹配成功。更换地址、用户、路由或指纹后，请核实主机并重新保存任务。
- 「立即执行」也会实际运行失败处理。暂停不影响已经开始的执行。「执行日志」记录计划和实际开始时间、每步尝试、退出码和输出。每次尝试的标准输出和错误输出各保留前 2048 个字符。任务内容和日志详情加密存入 D1，日志保留 30 天。避免在命令或输出中包含敏感信息。

---

### 🌍 服务器,也可以从地球上看

EdgeSSH 按直连服务器的公网 IP 估算位置。经跳板打开网页终端后，最终目标机会在后台用 `curl` 或 `wget` 查询公网出口 IP（ipify，备用 icanhazip.com），Worker 再通过 ipwho.is 或 GeoJS 获取国家和坐标，更新主机列表与地球标记。查询失败会保留上次成功的位置，不影响终端使用。使用 NAT 或共享出口时，标记表示出口所在地，可能与机房不同。

点一下主机,就能从地图直接跳进对应的服务器。

地球组件用的是轻量的 Canvas 球面投影,没有引入 Three.js 这类较重的 3D Runtime。

> 地理位置仅用于可视化展示,不代表服务器的实时在线状态。

---

## 一套工作台,多种服务器管理方式

```text
                         EdgeSSH
                            │
        ┌───────────────────┼───────────────────┐
        │                   │                   │
      Hosts              Workspace           Tools
        │                   │                   │
    Credentials          Terminal          File Manager
      Groups              SFTP             Monitoring
    Locations           Sessions           Snippets
        │                   │             Port Forward
        └───────────────────┼───────────────────┘
                            │
                       Your Servers
```

不管你手上是:

**VPS · Cloud VM · NAS · Home Server · Development Machine**

可以直接添加公网 SSH 主机，也可以通过一台公网跳板访问内网主机。

### 通过跳板机访问内网（ProxyJump）

1. 保存一台可公网直连的 SSH 主机，连接时核对并记住它的指纹。该主机的 SSH 服务需允许向目标地址和端口打开 `direct-tcpip` 通道。
2. 添加或编辑目标主机，在「跳板机（ProxyJump）」中选择它。目标地址可以填 `192.168.1.10` 或只有跳板机能解析的域名，用户名和凭据填写目标机自己的。
3. 连接时单独核对目标指纹。总览会显示所经跳板，终端、文件管理、进程面板和 HTTP 预览共用这一配置。临时连接也可选择跳板。

两层 SSH 在同一个 Durable Object 内运行，只建立一个出站 TCP 连接。跳板通道随 SSH 会话保持，HTTP 预览仍只访问目标机的 `127.0.0.1`，空闲 60 秒关闭。两层加解密会增加大文件传输开销，任一层主动发起 Rekey 都会中断当前会话。

---

## Cloudflare-native

EdgeSSH 不需要你另外部署一套 WebSSH Backend。

```text
Browser
│
│ HTTPS / WebSocket
▼
Cloudflare Worker
│
├── Authentication
├── Host Management
├── Encrypted Storage ──────→ D1
├── Static App / API
│
└── Session Ticket
        │
        ▼
Durable Object
│
│ Cloudflare TCP Socket
▼
SSH Server
```

SSH 握手、认证、密钥交换以及 Channel 通信,都在 Worker 一侧完成。

浏览器实际连接的是你的 EdgeSSH Worker,而不是直接跟目标服务器建立 TCP 连接。

### SSH 密钥交换

服务器支持时,EdgeSSH 优先使用 `mlkem768x25519-sha256` 混合后量子密钥交换；旧服务器仍可协商 `curve25519-sha256` 或 `ecdh-sha2-nistp256`。新算法保护的是 Worker 到 SSH 服务器的连接,主机指纹校验与登录方式保持原有流程。

为保持已保存的主机指纹稳定,优先使用原有主机密钥算法。仅当双方没有共同的传统主机密钥算法且运行时支持时,才会选用 `ssh-mldsa44-ed25519` 复合签名。

部署模板已启用 Workers 原生 API 所需的 `webcrypto_modern_algorithms` 兼容性开关。更新代码后重新部署即可,不需要更换 SSH 登录密钥。若运行时未提供原生 ML-KEM,客户端会在协商前省略该算法；已经选中混合算法的握手若失败,会断开连接,不会降级重试。当前会话仍不支持服务器主动发起的 Rekey。

运行 `npm run test:ssh:kex` 可用临时密钥和本地 OpenSSH 检查真实握手；需要 Unix、`sshd` 与 `ssh-keygen`,混合算法测试需要 OpenSSH 9.9+ 和支持原生 ML-KEM 的 Node.js。设置 `EDGESSH_TEST_WORKERD=1` 可在本地 Workers 运行时执行同一组握手测试。

### 用到的 Cloudflare 能力

**Workers**

跑起 EdgeSSH 的应用、API 与 SSH 协议逻辑。

**Durable Objects**

给每个 SSH 会话一份独立的生命周期与 WebSocket 状态。

**D1**

存放加密后的主机资料、管理员信息和代码片段。

**TCP Sockets**

从 Cloudflare 网络出发,建立到 SSH Server 的 TCP 连接。

---

## 认证

EdgeSSH 是一个 **Single-admin Workspace**。

它不是 SaaS 多租户系统,没有成员、组织,也没有角色权限。

目前支持两种登录方式:

<table>
<tr>

<td width="50%" valign="top">

### GitHub OAuth

适合想快速部署的用户。

用指定的 GitHub 账号,作为唯一的管理员身份。

**不需要 Cloudflare Zero Trust。**

</td>

<td width="50%" valign="top">

### Cloudflare Access

适合已经在用 Cloudflare Zero Trust 的用户。

可以用邮箱 OTP,也可以接入已有的 Identity Provider。

</td>

</tr>
</table>

两种方式二选一即可。

切换认证 Provider 不会新建一个用户工作区,也不会重新生成一份主机资料库。

---

## 安全设计

服务器管理工具天生要经手高权限凭据,所以 EdgeSSH 一直在尽量收窄默认的攻击面。

### 加密存储

主机密码、私钥以及相关敏感资料,都会用 **AES-256-GCM** 加密后再存进 D1。

浏览器不会长期保存 SSH 凭据。

### Host Key Verification

第一次连接服务器,必须确认 SSH Host Key Fingerprint。

指纹一旦发生变化,会再次要求你确认。

![EdgeSSH SSH 主机指纹确认](docs/images/showcase/08-host-key-verification.png)

### Single-admin

EdgeSSH 不开放注册,也没有多租户的数据隔离逻辑。

整个实例只属于一个管理员工作区。

### Session Isolation

每个 SSH 会话都由 Durable Object 单独管理。

会话入口使用临时票据,辅助连接也会做身份检查。

### SSRF Protection

直连主机和公网跳板在建连前校验并固定公网地址。经跳板访问的目标由最后一台跳板解析，Worker 只用探测到的公网出口 IP 定位，不向公共 DNS 或定位服务提交内网地址或主机名。请在跳板机上限制允许转发的目标和端口。

---

### 信任边界

EdgeSSH **不是一个端到端加密的 SSH Gateway**。

Worker 本身就是真正的 SSH Client,建立连接时必然要处理 SSH 凭据和会话数据。

所以:

> **请只把 EdgeSSH 部署在你自己信任、自己掌控的 Cloudflare 账户里。**

同时建议给服务器上的 SSH 用户,配置刚好够用的最小权限。

---

## 快速部署

最推荐的方式是:

### 01 · Fork

把 EdgeSSH Fork 到你自己的 GitHub 账号下。

### 02 · 选择认证方式

GitHub OAuth:

```text
AUTH_PROVIDER=github          # Variable
GH_CLIENT_ID=<Client ID>      # Variable
GH_CLIENT_SECRET=<Secret>     # Secret
GH_ADMIN=<GitHub 用户名>      # Variable
```

首次部署请按 [GitHub OAuth 五步完整教程](DEPLOYMENT.md#github-模式准备)操作：创建的是 **OAuth App**，Client ID 放 Variable，Client Secret 放 Secret，回调必须是正式入口加 `/auth/callback`。无需 Zero Trust、Access 权限或额外 GitHub PAT。

**旧版点击登录报“服务暂时不可用”**：请同步含 2026-10-07 Base64 解码修复的代码，再对最新 `main` 运行 Deploy。保留原 Worker、D1 和 `ENCRYPTION_KEY`；不是靠扩大 Token 权限或换密钥解决。新版 Deploy 会自动检查 GitHub 登录入口与工作区状态。

或者 Cloudflare Access:

```text
AUTH_PROVIDER=cloudflare      # Variable,默认值
ADMIN_EMAIL=<管理员邮箱>       # Variable
```

从旧版升级时,请将 `GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`、`GITHUB_ADMIN`、`GITHUB_ADMIN_ID`
分别迁移为 `GH_CLIENT_ID`、`GH_CLIENT_SECRET`、`GH_ADMIN`、`GH_ADMIN_ID`。GitHub 保留 `GITHUB_`
前缀,旧名称无法作为 Actions Variable 或 Secret 使用。

### 03 · 添加 Cloudflare Token

无论选择哪种认证方式,都要在 GitHub Actions Secrets 里加入 `CLOUDFLARE_API_TOKEN`。

### 04 · Run workflow

运行 `Deploy` Workflow。

Worker 默认关闭持久化日志、追踪、Issues 和 Workers Logpush。已有独立预览 Worker 需要一起更新，见[日志与计费](DEPLOYMENT.md#cloudflare-日志与计费)。

剩下的交给 EdgeSSH 自动完成:

**Worker → Durable Object → D1 → Migration → Secrets → Deployment**

不用你手动去复制:

```text
D1 Database ID
Access AUD
Team Domain
Random Encryption Key
```

<div align="center">

### [查看完整部署指南 →](https://edgessh-docs.pages.dev/deploy/actions)

认证配置、API Token 权限、自定义域名、Preview Worker、升级与迁移,都在文档站里有详细说明。

</div>

---

## 当前支持

| 能力 | 支持情况 |
| --- | --- |
| SSH | SSH 2.0 / Shell / PTY / Resize / Keepalive |
| SFTP | SFTP v3 |
| Password | ✅ |
| keyboard-interactive | ✅ 单密码提示 |
| Ed25519 | ✅ |
| RSA | ✅ |
| ECDSA | ✅ P-256 / P-384 / P-521 |
| File Manager | ✅ |
| Process Monitor | ✅ |
| OS Detection | ✅ |
| Code Snippets | ✅ |
| HTTP Port Forward | ✅ |
| Multiple Admins | ❌ |
| SCP | ❌ |
| SSH 跳板 | ✅ 网页与 CLI 支持一台跳板机加一台目标机 |
| SSH Agent | ❌ |
| Encrypted Private Keys | 暂不支持 |

单一管理员工作区,最多可以保存 **200 台主机**。

WebSocket 的 `connect` 首帧可传 `jumpHostId` 引用本工作区已保存的直连主机，另可传 `jumpFingerprint` 核对本地记录。读取跳板目标的 `/credentials` 时，JSON 请求体需带上已保存的 `jumpHostId`。原有内联 `jumpHosts` 数组仍支持最多 3 台公网跳板，每项需提供认证参数和预先核实的 `expectedFingerprint`，不能与 ID 混用。两者都省略时直连。跳板指纹不符时立即停止，只有最终目标会触发交互式指纹确认和 `ready`。

SFTP 单文件上传上限为 **2 GiB**（网页与 CLI 均按 64 KiB 分块、最多 512 KiB 在途），下载上限仍为 **64 MiB**。上传不支持断点续传；大文件传输期间请保持连接。

---

## 端口转发安全

EdgeSSH 的 Port Forward 提供两种模式。

### Trusted

直接走 EdgeSSH 主 Worker。

适用于:

> **你自己开发、自己部署、自己信得过的网页。**

这种模式和 EdgeSSH 管理界面共享浏览器 Origin,所以不建议用来打开不可信的站点。

### Isolated

通过独立的 Preview Worker 提供页面。

适用于:

> **没法完全信任的远程 Web 应用。**

Preview Worker 和 EdgeSSH 主界面运行在不同的 Origin 上,能减少被代理页面反过来调用管理 API 的风险。

完整的安全模型、生命周期、Cookie 处理和当前的代理兼容范围,请看:

**[EdgeSSH 文档站 →](https://edgessh-docs.pages.dev/)**

---

## 本地开发

Requirements:

```text
Node.js >= 22.12
npm
Cloudflare Wrangler
```

Clone:

```bash
git clone https://github.com/aozorae/EdgeSSH.git
cd EdgeSSH

npm ci
cp .env.example .dev.vars
npx wrangler d1 migrations apply DB --local
npm run dev
```

前端开发:

```bash
npm run dev:web
```

### 常用命令

| Command | Description |
| --- | --- |
| `npm run dev` | Build frontend and start local Worker |
| `npm run dev:web` | Start Vite frontend |
| `npm run build:web` | Build frontend |
| `npm run typecheck` | TypeScript check |
| `npm test` | Run tests |
| `npm run test:browser` | Browser regression tests |
| `npm run showcase` | Regenerate privacy-safe README screenshots with local Chrome |
| `npm run check` | Full validation |
| `npm run deploy` | Deploy to Cloudflare |

---

## 项目结构

```text
EdgeSSH/
├── .github/workflows/    GitHub Actions deployment
├── frontend/             Web workspace
├── src/
│   ├── accounts/         Authentication & encrypted storage
│   ├── backend/          Sessions, SFTP & system detection
│   ├── ssh/              SSH protocol implementation
│   └── worker.ts         Worker entry
├── migrations/           D1 migrations
├── tests/                Tests
├── DEPLOYMENT.md         Deployment documentation
└── wrangler.toml         Cloudflare configuration
```

---

## 上游项目

EdgeSSH 基于:

### [Worker Web SSH / CF-Workers-WebSSH](https://github.com/cmliu/CF-Workers-WebSSH)

持续开发而来。

在原有的 Cloudflare WebSSH 能力之上,EdgeSSH 又加上了:

**Host Management · Encrypted Storage · File Manager · Monitoring · GitHub OAuth · Port Forwarding · Code Snippets · Globe Visualization**

感谢原作者 **CM / cmliu** 打下的这份开源基础。

---

## 特别致谢

特别感谢 [Linux.do 社区](https://linux.do/) 对 EdgeSSH 推广的支持，让 EdgeSSH 有机会在社区内发帖分享与交流。

---

## Contributing

欢迎提交:

**Issues · Bug Reports · Pull Requests · Documentation Improvements**

提交代码前,请先跑一遍:

```bash
npm run check
```

涉及 SSH、SFTP 或 Port Forward 的改动,请用你自己拥有授权的服务器来测试。

提交 Issue 时,有一件事拜托一定注意:

> **请不要上传密码、SSH 私钥、Access Token,或是包含敏感信息的日志。**

---

## Acknowledgements

- [cmliu/CF-Workers-WebSSH](https://github.com/cmliu/CF-Workers-WebSSH) — EdgeSSH 的直接上游
- [huashengdun/webssh](https://github.com/huashengdun/webssh) — WebSSH 与前端 API 参考
- [newbietan/CloudSSH](https://github.com/newbietan/CloudSSH) — Cloudflare Workers SSH 实现参考
- [crazypeace/huashengdun-webssh](https://github.com/crazypeace/huashengdun-webssh) — WebSSH 二次开发参考

---

## License

EdgeSSH is licensed under the [Apache License 2.0](LICENSE).

使用、修改与分发时,请保留适用的许可证与版权声明。

---

<div align="center">

<p><strong>EdgeSSH · 你的个人 WebSSH 工作台</strong></p>

<p>SSH infrastructure doesn't need another server to manage it.</p>

**Your servers · Your credentials · Your Cloudflare · Your workspace**

<br />

**[Deploy EdgeSSH →](https://edgessh-docs.pages.dev/deploy/actions)** · [📚 完整文档](https://edgessh-docs.pages.dev/)

</div>
