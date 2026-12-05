FROM node:24-alpine AS build
WORKDIR /workspace
RUN corepack enable
COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/dashboard apps/dashboard
COPY pnpm-lock.yaml ./
# Install after copying the workspace package. Copying source after pnpm install
# can replace the package-level node_modules symlinks, leaving Next unavailable.
RUN pnpm install --frozen-lockfile
ENV NEXT_STANDALONE=1
RUN pnpm --filter @sentinel/dashboard build

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0
COPY --from=build /workspace/apps/dashboard/.next/standalone ./
COPY --from=build /workspace/apps/dashboard/.next/static ./apps/dashboard/.next/static
RUN chown -R node:node /app
USER node
WORKDIR /app/apps/dashboard
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
