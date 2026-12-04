# MiniMax 5小时自动激活与用量监控助手

仓库地址：<https://github.com/bbblq/minimax-auto-wake>

一个轻量、零外部依赖（仅使用 Node.js 原生模块）的 MiniMax 订阅 / Coding Plan 自动化工具。  
用于在每个 5 小时滚动限额窗口过期或未激活时，自动发送极简消息触发新周期计时，并提供 Web 后台实时查看**当前剩余用量**、**重置倒计时**和**触发记录**。

## 核心功能

- **5 小时窗口智能自动激活（`smart` 模式）**：自动轮询 MiniMax 用量接口，读取当前周期的 `end_time`，在周期结束 + 缓冲时间（默认 15 秒）后自动发一条 `hi`（`max_tokens: 1`）激活下一周期。
- **多种降级/定时模式**：支持 `smart`（智能周期对齐）、`interval`（固定间隔，默认 301 分钟）、`schedule`（每日定点时间，如 `07:00,12:05,17:10,22:15`），支持可选活跃时段（`ACTIVE_HOURS`）。
- **同时兼容百分比额度与计次额度**：自动适配返回 `current_interval_remaining_percent`（如无限总额度订阅的 `general`）和 `current_interval_total_count` 的账号，并识别 `current_weekly_status: 3`（无周限额）。
- **Web 后台看板**：
  - 实时展示当前 5 小时周期剩余额度、进度条、周期起止时间与重置倒计时
  - 支持周额度展示与**剩余量 / 已用量**一键切换解析
  - 查看每次自动/手动触发记录（时间、来源、耗时、Token 消耗、触发前后额度对比、报错详情）
  - 一键**立即测试触发**、**刷新剩余用量**、**暂停/开启自动触发**、**网页端修改参数**
  - 内置原始 Quota JSON 调试折叠面板，方便排查区域或接口字段

---

## Docker 部署

镜像支持 `linux/amd64` 与 `linux/arm64`：
- Docker Hub：`bbblq/minimax-auto-wake:latest`
- GitHub Container Registry（备用）：`ghcr.io/bbblq/minimax-auto-wake:latest`

### 1. `docker run`

```bash
docker run -d \
  --name minimax-auto-wake \
  --restart unless-stopped \
  -p 3000:3000 \
  -v $(pwd)/data:/app/data \
  -e TZ=Asia/Shanghai \
  -e MINIMAX_API_KEY="你的API_KEY" \
  -e MINIMAX_MODEL="MiniMax-M3.1-Flash" \
  bbblq/minimax-auto-wake:latest
```

### 2. Docker Compose

使用仓库根目录的 [docker-compose.yml](./docker-compose.yml)，填入 `MINIMAX_API_KEY` 后启动：

```bash
docker compose up -d
```

### 3. CasaOS 一键导入部署

1. 在 CasaOS 首页点击 **App Store** -> 右上角 **「安装自定义应用 / Custom Install」** -> **「导入 / Import」**。
2. 粘贴仓库中 [casaos-compose.yml](./casaos-compose.yml) 的全部内容，点击提交。
3. 在应用设置中填入 `MINIMAX_API_KEY`（也可以先留空安装，打开后台网页后在「参数设置」填入）并保存，点击应用图标即可进入 `http://<CasaOS_IP>:3000`。

---

## 本机直接运行（Node.js >= 20）

```powershell
cd minimax-auto-wake
Copy-Item .env.example .env
# 编辑 .env，填入 MINIMAX_API_KEY（也可启动后在网页右上角“参数设置”填写）
npm start
```

浏览器打开：`http://127.0.0.1:3000`

## 国内版 / 国际版与字段说明

- **区域 (`MINIMAX_REGION`)**：
  - `auto`：自动探测国内（`minimaxi.com`）与国际（`minimax.io`）端点并缓存可用区域。
  - `cn`：强制使用国内版 `minimaxi.com`。
  - `global`：强制使用国际版 `minimax.io`。
- **用量字段解析 (`USAGE_COUNT_MODE`)**：
  - 对于按次数计数的订阅，MiniMax 部分接口的 `current_interval_usage_count` 代表**当前周期剩余次数**，因此默认使用 `remaining`；如果发现“剩余/已用”相反，可在看板右上角点击「解析: 剩余量」切换为 `used`。
  - 对于返回 `current_interval_remaining_percent` 的无限总额度订阅，系统会自动使用百分比模式展示。
- **关于 `/remains` 用量接口的兼容性**：
  - 若你的 Key 类型不支持直接查询 `/coding_plan/remains` 或 `/token_plan/remains`，智能模式会自动降级为 `FALLBACK_INTERVAL_MINUTES`（默认 301 分钟）定时触发，并在看板提示具体的接口返回详情。
