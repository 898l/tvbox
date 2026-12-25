# TVBox Stable

将多个 TVBox 配置源合并成一个稳定的聚合地址。默认输出约 50 个经探测验证、带分类、分散来源的正常影视站点；全量版保留全部子站点。直播只保留各电视台频道（无直播平台），带 EPG 节目单与台标。

支持四种部署方式：**Cloudflare Worker**（免费）、**Vercel**（免费）、**Docker**（一行命令）、**本地运行**（一键脚本）。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/898l/tvbox)

点上面按钮即可跳转 Cloudflare 网页部署（需先登录 CF，按提示授权 GitHub、创建 KV 绑定即可，不用装 Node.js、不用敲命令）。

也可以部署到 Vercel：[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/898l/tvbox&env=ADMIN_TOKEN)

## 功能

- **多源聚合** — 添加多个 TVBox 配置 JSON 地址，自动合并为一个
- **站点去重** — 不同源中的相同站点只保留一份
- **Spider JAR 智能分配** — 自动处理 type:3 站点的 JAR 依赖冲突
- **测速筛选**（可选） — 自动过滤不可达或高延迟的源
- **稳定版筛选** — 母链接作候选池，全量版保留全部子站点，默认只输出约 50 个经限量探测与质量评分筛选的站点（解析 ≤8、直播 ≤12）
- **只看正常影视** — 稳定版剔除网盘、短剧、动漫专站、体育、BT/P2P 等；除直播外站点必须有分类证据（配置自带或探测读回）
- **不把鸡蛋放一个篮子** — 限制单个母链接、api 主机、JAR、ext 主机与同品牌采集站的占比
- **探测轮换与健康账本** — 轮换测下一批候选站（Cloudflare 每小时最多一轮，省 KV 写入）；连续失败自动剔除，多次通过优先入选
- **质量门与回滚** — 新稳定版骤降时保留上一版，后台可一键回滚
- **电视台直播** — `/live-tv.m3u` 只含央视/卫视/港澳台/地方台，带 EPG 与台标，每 12 小时刷新
- **管理后台** — 网页端添加/删除源，触发刷新
- **定时更新** — 默认每天自动重新聚合，后台可改 1/3/6/12/24 小时（Vercel 免费档每天一次），客户端无感知
- **容错设计** — 聚合失败时保留上次有效缓存

---

## 部署方式一：Docker（推荐）

最简单的部署方式，适合有服务器/NAS 的用户。

### 1. 克隆仓库

```bash
git clone https://github.com/898l/tvbox.git
cd tvbox
```

### 2. 配置环境变量

```bash
cp .env.example .env
```

编辑 `.env`，至少修改 `ADMIN_TOKEN`：

```
ADMIN_TOKEN=你的管理密码
PORT=5678
```

### 3. 启动

```bash
docker compose up -d
```

完成！访问 `http://你的IP:5678/admin` 管理源。

### 常用命令

```bash
docker compose logs -f      # 查看日志
docker compose restart      # 重启
docker compose down         # 停止
docker compose up -d --build  # 重新构建并启动
```

---

## 部署方式二：一键脚本

适合没有 Docker 但有 Node.js 环境的用户（需要 Node.js 18+）。

### 1. 克隆仓库

```bash
git clone https://github.com/898l/tvbox.git
cd tvbox
```

### 2. 一键启动

**Mac 用户**：双击项目目录中的 `start.command` 文件

**Windows 用户**：双击项目目录中的 `start.bat` 文件

**命令行用户**：
```bash
node scripts/start.js
```

首次启动会自动完成：
- 检查 Node.js 版本
- 安装依赖
- 创建数据目录
- 引导配置 `.env`（提示设置管理密码）
- 检查端口是否可用
- 编译并启动服务

### 后台运行

```bash
# 使用 pm2
npm install -g pm2
pm2 start scripts/start.js --name tvbox

# 或使用 nohup
nohup node scripts/start.js > tvbox.log 2>&1 &
```

---

## 部署方式三：Cloudflare Worker

免费，不需要自己的服务器。两种方式任选：**网页部署**（推荐，不用敲命令）或本地命令行部署。

### 方式 A：网页部署（不用装 Node.js）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/898l/tvbox)

1. 点按钮，登录 Cloudflare，按提示授权 GitHub（会自动 fork 本仓库到你的账号）
2. 确认项目名后点部署，KV 存储会自动创建并绑定
3. 部署完成后进 Worker → 设置 → 变量和机密，添加机密 `ADMIN_TOKEN` = 你想的管理后台密码，保存后重新部署一次
4. 打开分配的 `*.workers.dev` 地址 + `/admin` 登录即可

也可以手动走 Git 集成：先 fork 本仓库 → CF 后台「Workers 和 Pages」→ 创建 → 导入 Git 仓库 → 选择你 fork 的仓库 → 部署。之后你 fork 的仓库每次更新，CF 会自动重新部署。

> workers.dev 域名在部分网络下不可直连，**基本都需要一个自己的域名**：没有域名可先去 [DigitalPlat](https://dashboard.digitalplat.org/signup?ref=ehx1NIePKn)（邀请链接）注册免费域名并托管到 Cloudflare，再在 Worker → 设置 → 域和路由里添加自定义域名。

### 方式 B：本地命令行部署

适合想用 wrangler 管理的用户，需要本地装 Node.js 18+：

```bash
git clone https://github.com/898l/tvbox.git
cd tvbox
npm install
npx wrangler login
echo "your-admin-password" | npx wrangler secret put ADMIN_TOKEN
npm run deploy
```

KV 不用手动创建，`wrangler.toml` 里只声明了绑定，部署时自动创建。自定义域名在 CF 后台 Worker → 设置 → 域和路由里添加，或取消 `wrangler.toml` 中 routes 注释填自己的域名。

## 部署方式四：Vercel

免费，不用自己的服务器，全程网页操作，不用装 Node.js、不用敲命令。

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/898l/tvbox&env=ADMIN_TOKEN)

### 第 1 步：导入仓库

1. 点上面的 **Deploy with Vercel** 按钮
2. 登录 Vercel（没有账号可用 GitHub 账号直接登录）
3. 按提示授权 GitHub，它会把本仓库 fork 到你的 GitHub 账号下
4. 页面会让你填环境变量 `ADMIN_TOKEN`：这是管理后台 `/admin` 的登录密码，自己设一个并记住
5. 点 **Deploy**，等构建完成（约 1 分钟）。这时先别打开网站，还差数据库

### 第 2 步：添加数据库（Upstash Redis，免费）

Vercel 本身没有持久存储，聚合结果要存 Redis：

1. 回到 Vercel 项目页，点顶部 **Storage** 页签
2. 点 **Create Database**，选 **Upstash Redis**（Marketplace 里）
3. 套餐选免费档（Free），区域随便选一个离你近的，点创建
4. 创建时选择 **Connect to Project** 连接到刚才的项目，它会自动注入 `KV_REST_API_URL` 和 `KV_REST_API_TOKEN` 两个环境变量，不用手动填

### 第 3 步：重新部署

1. 点顶部 **Deployments** 页签
2. 最新一条部署右侧 `···` 菜单 → **Redeploy**（让新注入的环境变量生效）

### 第 4 步：首次聚合

1. 打开分配的域名（形如 `xxx.vercel.app`），访问 `/admin`
2. 用第 1 步设的 `ADMIN_TOKEN` 登录
3. 点 **Refresh** 触发首次聚合（自带默认源，聚合完即可用）
4. TVBox 里填你的域名地址即可；稳定版在根路径，全量版在 `/full`，直播在 `/live-tv.m3u`

### 可选配置

在项目 **Settings → Environment Variables** 里添加，改完要重新部署：

| 变量 | 说明 |
|------|------|
| `ADMIN_TOKEN` | 管理后台密码（必填） |
| `CLOUD_ME_API_KEY` | 可选，cloud.me 测速 Key |
| `STABLE_MAX_SITES` | 稳定版站点上限，默认 50 |
| `CRON_SECRET` | 可选，定时任务接口的校验密钥 |

### 注意事项

- **定时任务每天一次**：Vercel Hobby 免费档 Cron 每天只跑一次（聚合 + 直播刷新），其余时间靠后台手动 Refresh；想要每小时自动更新请用 Cloudflare Worker 或 Docker
- **域名**：`*.vercel.app` 国内直连可能不通，建议在项目 **Settings → Domains** 绑自己的域名。没有域名的话可以先去 [DigitalPlat](https://dashboard.digitalplat.org/signup?ref=ehx1NIePKn)（邀请链接）注册一个免费域名，再在 Vercel 里添加并按提示改 DNS 记录
- **更新版本**：你 fork 的仓库同步上游更新后，Vercel 会自动重新部署

---

## 使用

### 添加源

打开管理后台 `http://你的地址/admin`，输入密码登录：

- **添加源**：输入 TVBox 配置 JSON URL，点击 Add
- **删除源**：点击源旁边的 Remove
- **刷新**：点击 Refresh 触发一次聚合

### TVBox 配置

将你的聚合地址填入 TVBox 的接口地址：

```
http://你的地址:5678/
```

### 端点说明

| 端点 | 方法 | 说明 |
|------|------|------|
| `/` | GET | 稳定版 TVBox 配置 JSON（约 50 站，客户端填这个地址） |
| `/stable` / `/stable.json` | GET | 稳定版配置别名 |
| `/full` / `/full.json` | GET | 全量版配置（全部子站点） |
| `/status` | GET | 监控仪表盘页面 |
| `/status-data` | GET | 状态数据 JSON |
| `/admin` | GET | 管理后台（密码保护） |
| `/admin/sources` | GET/POST/DELETE | 源管理 API（密码保护） |
| `/admin/stable-profile` | GET/PUT | 稳定版筛选配置与最近报告（密码保护） |
| `/refresh` | POST | 手动触发聚合刷新 |

### 稳定版与全量版

母链接展开的子站点可能有数百个，其中不少已失效。聚合时除全量配置外，还会生成稳定版：

- 按 direct（type 0/1）/ DRPY（type 3 URL）/ CSP（type 3 类名）配额混合，默认约 50 站；
- 排除明文 http api、ext 本地引用（127.0.0.1）、指纹重复与探测失败站点；
- 限制单个母链接 / api 主机 / JAR 的占比，避免单点依赖占满列表；
- CF 部署只对候选池做限量探测（默认预算 30 个子请求），不测全部站点；
- 解析只留约 8 条、直播列表只留约 12 条，并修复 `https://https://` 畸形地址。

`/` 默认输出稳定版，`/full` 输出全量版。筛选参数可用环境变量或
`GET/PUT /admin/stable-profile` 调整，修改后下一次聚合生效。
`/status-data` 会返回全量与稳定版计数及最近一次筛选报告。

---

## 默认自带源（开箱即用）

首次部署、未配置任何源时，会自动写入几个社区公开源（王二小、老刘备、刺桐娱乐、jsm、极简单仓、小鱼摸鱼、潇洒、饭太硬），聚合后即可直接使用；之后可在管理后台自由增删，删光也不会重新写入。

> 说明：以上仅为社区公开源的推荐汇总，**非付费宣传**，与各源维护方无任何商业关系；源的可用性与内容以其维护方为准，请自行判断使用。

---

## 可选：测速功能（cloud.me）

注册 [cloud.me](https://www.cloud.me/?ref=j3p2uvvr)（邀请链接），在会员中心创建 API Key（需要 test 权限）。免费额度约 1000 点/5 小时、6000 点/7 天，消耗按 目标数 × 节点数 计。

**Docker / 本地**：在 `.env` 中设置：
```
CLOUD_ME_API_KEY=your-api-key
```

**Cloudflare Worker**：
```bash
echo "your-api-key" | npx wrangler secret put CLOUD_ME_API_KEY
```

开启后：
- Docker/本地：每次聚合用 cloud.me 国内节点（3 个）批量测速，过滤不可达站点并在站名后标注延迟；
- Cloudflare：Worker 每 12 小时用 cloud.me 国内节点测速稳定版站点和直播线路（央视/卫视优先），按速度重排（站点直连 > DRPY > CSP 分层、层内快者在前；直播每频道快者在前）。

未配置 Key 时不影响使用：站点回退到本地 HTTP 直连测速 + 直连 > DRPY > CSP 分层排序；直播线路按 https 域名 > http 域名 > 裸 IP > IPv6 > 运营商 OTT 的可达性顺序排（运营商 OTT 多为省内限制，外省常连不上，故排最后），每频道最多 8 条、单主机最多 2 条保证多样。

---

## 项目结构

```
├── src/
│   ├── core/              # 业务逻辑
│   │   ├── fetcher.ts     # 批量 fetch 配置 JSON
│   │   ├── parser.ts      # 配置规范化
│   │   ├── merger.ts      # 站点级合并引擎
│   │   ├── dedup.ts       # 去重逻辑
│   │   ├── speedtest.ts   # cloud.me 测速 API
│   │   ├── admin.ts       # 管理后台页面
│   │   ├── dashboard.ts   # 监控仪表盘页面
│   │   ├── types.ts       # TypeScript 类型
│   │   └── config.ts      # 配置常量
│   ├── storage/           # 存储抽象层
│   │   ├── interface.ts   # Storage 接口
│   │   ├── kv.ts          # Cloudflare KV 适配
│   │   ├── sqlite.ts      # SQLite 实现
│   │   └── json-file.ts   # JSON 文件降级
│   ├── routes.ts          # HTTP 路由（Hono）
│   ├── aggregator.ts      # 聚合流程编排
│   ├── cf-entry.ts        # Cloudflare Worker 入口
│   └── node-entry.ts      # Node.js 入口
├── scripts/
│   ├── start.js           # 一键启动脚本
│   └── build.js           # Node.js 构建脚本
├── Dockerfile
├── docker-compose.yml
├── .env.example           # 环境变量模板
├── wrangler.toml          # CF Worker 配置
└── package.json
```

## 环境变量

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `ADMIN_TOKEN` | 管理后台密码（必填） | - |
| `PORT` | 服务端口（Docker/本地） | `5678` |
| `CRON_SCHEDULE` | 定时聚合 Cron（UTC） | `0 5 * * *` |
| `CLOUD_ME_API_KEY` | cloud.me 测速 API 密钥（可选） | - |
| `REFRESH_TOKEN` | 刷新接口独立 Token | - |
| `SPEED_TIMEOUT_MS` | 源延迟阈值 | `5000` |
| `FETCH_TIMEOUT_MS` | fetch 配置超时 | `5000` |
| `DATA_DIR` | 数据存储目录（Docker/本地） | `./data` |
| `WORKER_BASE_URL` | CF 部署自己的域名（JAR/图片代理走自己 Worker） | - |
| `STABLE_ENABLED` | 是否启用稳定版默认输出 | `true` |
| `STABLE_MAX_SITES` | 稳定版站点上限 | `50` |
| `STABLE_PROBE_BUDGET` | 单次聚合探测子请求预算（CF 免费版建议 ≤30） | CF `30` / Node `120` |

## License

MIT


## 来源与改动说明

本项目是在 [riowang88/tvbox-source-aggregator](https://github.com/riowang88/tvbox-source-aggregator) 基础上修改的版本，感谢原作者的聚合框架。原项目的多源聚合、站点去重、Spider JAR 分配、管理后台等基础能力来自上游；以下为本版本新增/改动的部分：

**新增功能**
- 稳定版筛选：母链接作候选池，默认输出约 50 个经探测验证、带分类、只看正常影视的站点（剔除网盘/短剧/体育/BT 等），限制单母链接/单主机/JAR 占比防单点；全量版保留全部子站点
- 探测轮换与健康账本：轮换探测候选站、连续失败自动剔除、质量骤降自动回滚上一版
- 电视台直播聚合：12 个直播源合并为 `/live-tv.m3u`，只含央视/卫视/港澳台/地方台，带 EPG 与台标，频道名归一、国内线路优先
- 搜索优化：可搜索站默认只开直连采集站（后台开关可调），解决国内直连搜不出结果
- cloud.me 测速（可选）：替换原 zbape 测速，Worker 内定时分批调用，按直连 > DRPY > CSP 分层排序
- 默认自带源：首次部署自动写入几个社区源，开箱即用（仅推荐，非付费宣传）
- 管理后台登录 cookie（30 天免重复输密码）
- Vercel 部署支持（Upstash Redis 存储）；Cloudflare 一键部署按钮

**改动/修复**
- https JAR 保留原始地址不再全走本站代理；本地地址（127.0.0.1）引用清理
- KV 写入优化（相同内容不重复写、降低轮换频率），避免免费额度超限
- Docker 镜像改推 GHCR；仓库清理上游个人域名/配置等隐私信息
- 状态页增加稳定版进度与直播信息展示


## 常见问题

### 搜索不出结果，必须开节点才行？

不是屏蔽直连。TVBox 的聚合搜索是客户端直连每个可搜索站点的接口（不经过本服务），
部分采集接口与 DRPY 的 ext 脚本托管在境外主机（如 raw.githubusercontent.com），
国内直连常被阻断或超时，搜索就会一直等、最后不出结果；开节点后这些主机可达，结果就出来了。

稳定版已做缓解：后台「搜索只开直连站」开关默认开，可搜索站点上限 15 个、只给直连采集站开搜索；关掉开关则上限 30 个并包含 DRPY 站（其 ext 在境外主机时国内直连可能超时）。
若仍不出结果，多半是本地网络到采集接口的直连质量问题，可在后台减少母链接或换网络重试。
