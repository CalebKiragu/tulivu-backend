# Tulivu API image (backend-only repo)
# Built by CI and pushed to ECR as immutable sha-* tags (target state per aws-production-deploy skill).
FROM node:24-alpine

ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
ENV NODE_ENV=production
ENV PORT=8787

WORKDIR /app

# pnpm for dependency install
RUN corepack enable && corepack prepare pnpm@10.18.0 --activate

# Install dependencies first for better layer caching.
COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile --prod=false

# Copy application source.
COPY . .

# Runtime state (if used) must be writable by non-root user.
RUN mkdir -p /opt/tulivu-assets && chown -R node:node /app /opt/tulivu-assets

EXPOSE 8787
USER node

# Current runtime uses tsx; migrations run at boot (see server startup).
# Align to pre-swap migrations / compiled start as a follow-up hardening step.
CMD ["/app/node_modules/.bin/tsx", "/app/server/index.ts"]
