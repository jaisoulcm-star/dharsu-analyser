FROM node:24-alpine AS build
WORKDIR /workspace
RUN corepack enable
COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api apps/api
COPY pnpm-lock.yaml ./
# Install after copying the workspace package. Copying source after pnpm install
# can replace the package-level node_modules symlinks, leaving tsc/@types absent.
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @sentinel/api build

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /workspace/node_modules /app/node_modules
COPY --from=build /workspace/apps/api /app/apps/api
RUN chown -R node:node /app
USER node
WORKDIR /app/apps/api
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
