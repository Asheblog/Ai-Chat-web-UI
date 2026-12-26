# 使用稳定的 Debian Slim Node.js 镜像，避免 musl + OpenSSL 兼容问题
FROM node:20-slim AS base

# 基础镜像阶段仅做系统依赖与依赖安装，不限制 Node 堆内存，避免安装阶段内存不足
ENV NODE_ENV=production
ENV PRISMA_CLI_BINARY_TARGETS="debian-openssl-3.0.x"
ENV DATABASE_URL="file:/app/data/app.db"
ENV APP_DATA_DIR="/app/data"
ENV PLAYWRIGHT_BROWSERS_PATH="/ms-playwright"

# 安装必要的系统依赖（最小化安装）
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        sqlite3 \
        curl \
        dumb-init \
        git \
        python3 \
        python3-venv \
        python3-pip \
        openssl \
        ca-certificates \
        gosu \
    && rm -rf /var/lib/apt/lists/*

# Python 正文提取：独立 app venv，锁定依赖全部预装；与 Skill Python runtime 完全隔离。
# requirements.lock 是 pip freeze 全量锁定（含传递依赖），只 COPY 锁文件以复用构建缓存。
COPY packages/backend/scripts/web-extractor/requirements.lock /tmp/web-extractor-requirements.lock
RUN python3 -m venv /opt/python-extractor && \
    /opt/python-extractor/bin/pip install --no-cache-dir --disable-pip-version-check \
        -r /tmp/web-extractor-requirements.lock && \
    rm -f /tmp/web-extractor-requirements.lock

# 运行时通过该变量定位解释器；不写死平台路径，Windows 宿主可覆盖成自己的 venv。
ENV APP_WEB_EXTRACTOR_PYTHON="/opt/python-extractor/bin/python"

# 启用 corepack 并固定 pnpm 版本，确保锁文件兼容
RUN corepack enable && corepack prepare pnpm@8.15.0 --activate

# 设置工作目录
WORKDIR /app

# 复制 workspace 元数据（仅 package.json 与 lock 文件，用于缓存依赖安装层）
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
COPY packages/backend/package.json packages/backend/
COPY packages/frontend/package.json packages/frontend/
COPY packages/shared/package.json packages/shared/
COPY packages/shared ./packages/shared
RUN mkdir -p /app/data

# 开发阶段
FROM base AS development

# 安装依赖需要完整开发环境
ENV NODE_ENV=development

# 安装所有依赖
RUN pnpm install --frozen-lockfile

# 复制后端构建所需源码（排除 frontend/mobile/desktop 改动击穿缓存）
COPY packages/shared ./packages/shared
COPY packages/backend ./packages/backend

# 切换到 backend 包目录运行脚本
WORKDIR /app/packages/backend

# 生成Prisma客户端
RUN pnpm run db:generate

# 暴露端口
EXPOSE 8001

# 启动开发服务器
CMD ["dumb-init", "npm", "run", "dev"]

# 生产构建阶段
FROM base AS build

# 构建阶段需要开发依赖（TypeScript 等）
ENV NODE_ENV=development

# 安装所有依赖（包括开发依赖用于构建）
RUN pnpm install --frozen-lockfile

# 先仅复制 shared 与 prisma schema 生成客户端，避免仅改 backend 业务源码时重生成并击穿下游缓存
COPY packages/shared ./packages/shared
COPY packages/backend/prisma ./packages/backend/prisma

WORKDIR /app/packages/backend

# 显式构建 shared dist（prepare 可能因缓存或过滤安装被跳过），并预生成 Prisma 客户端
RUN pnpm --filter @aichat/shared build && \
    pnpm run db:generate

WORKDIR /app
COPY packages/backend ./packages/backend

WORKDIR /app/packages/backend

# 构建TypeScript
RUN pnpm run build

# 生产阶段 - 优化内存占用
FROM node:20-slim AS production

# 优化Node.js运行时内存设置（移除 --optimize-for-size，避免 NODE_OPTIONS 限制报错）
ENV NODE_OPTIONS="--max-old-space-size=1024"
ENV NODE_ENV=production
ENV PRISMA_CLI_BINARY_TARGETS="debian-openssl-3.0.x"
ENV DATABASE_URL="file:/app/data/app.db"
ENV APP_DATA_DIR="/app/data"
# Playwright-managed Chromium lives here; prefer it over apt chromium for CDP stability.
ENV PLAYWRIGHT_BROWSERS_PATH="/ms-playwright"
# 正文提取器解释器（构建阶段已装好 Trafilatura 锁定依赖）
ENV APP_WEB_EXTRACTOR_PYTHON="/opt/python-extractor/bin/python"

# 只安装运行时必需的系统依赖
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        sqlite3 \
        curl \
        dumb-init \
        docker.io \
        git \
        fonts-noto-cjk \
        python3 \
        python3-venv \
        python3-pip \
        gosu \
        openssl \
        ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# 创建非root用户（安全性）
RUN groupadd --gid 1001 nodejs && \
    useradd --uid 1001 --gid nodejs --system --no-create-home backend

# 设置工作目录
WORKDIR /app

# 先仅复制依赖树并安装 Playwright Chromium（与业务源码隔离，避免改动业务代码时重复安装 Chromium）
COPY --from=build --chown=backend:nodejs /app/node_modules /app/node_modules
COPY --from=build --chown=backend:nodejs /app/pnpm-workspace.yaml /app/pnpm-workspace.yaml
COPY --from=build --chown=backend:nodejs /app/packages/backend/package.json /app/packages/backend/package.json
COPY --from=build --chown=backend:nodejs /app/packages/backend/node_modules /app/packages/backend/node_modules

# Install Playwright Chromium matching playwright-core (used by export_pdf + url reader).
# Prefer this over apt `/usr/bin/chromium`, which often fails CDP launch in containers.
# cli.js is not in package "exports"; resolve via package.json then join.
RUN cd /app/packages/backend && \
    node -e "const {spawnSync}=require('child_process'); const path=require('path'); const cli=path.join(path.dirname(require.resolve('playwright-core/package.json')),'cli.js'); const r=spawnSync(process.execPath,[cli,'install','--with-deps','chromium'],{stdio:'inherit'}); process.exit(r.status ?? 1)" && \
    chown -R backend:nodejs /ms-playwright

# 复用构建阶段装好的提取器 venv（只读，非 root 可直接执行）并在复制业务源码前做 smoke 校验
COPY --from=base /opt/python-extractor /opt/python-extractor
COPY --from=build --chown=backend:nodejs /app/packages/backend/scripts/web-extractor /app/packages/backend/scripts/web-extractor

# 构建时校验提取器真实可用：依赖缺失或解析失败会让镜像构建失败，而不是静默降级
RUN cd /app/packages/backend/scripts/web-extractor && \
    /opt/python-extractor/bin/python smoke_test.py

# 最后复制 shared 与 backend 构建产物（含 dist、prisma、tsx 脚本所需 src）
COPY --from=build --chown=backend:nodejs /app/packages/shared /app/packages/shared
COPY --from=build --chown=backend:nodejs /app/packages/backend /app/packages/backend

# 构建期注入应用版本（留空时由服务端 constants/version.ts 回退默认版本；放在末尾避免击穿 Playwright/依赖缓存）
ARG APP_VERSION=""
ENV APP_VERSION=${APP_VERSION}

# 创建数据和日志目录
RUN mkdir -p /app/data /app/logs && \
    chown -R backend:nodejs /app/data /app/logs

# 复制启动脚本（以 root 运行修复权限，随后降权运行）
COPY --chown=backend:nodejs packages/backend/docker/start-backend.sh /usr/local/bin/start-backend.sh
RUN chmod +x /usr/local/bin/start-backend.sh

# 运行期以 root 进入，entrypoint 内会降权到 backend 用户
USER root

# 暴露端口
EXPOSE 8001

# 健康检查（轻量级）——与服务端实际路由保持一致
# 注意：后端健康检查路由为 /api/settings/health
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS http://localhost:8001/api/settings/health > /dev/null || exit 1

# 使用dumb-init作为PID 1，优化信号处理和内存
ENTRYPOINT ["dumb-init", "--"]

# 启动应用（入口脚本会做权限修复与DB初始化，然后降权）
CMD ["/usr/local/bin/start-backend.sh"]
