# Runner image: CoreSweep and its browsers as an unprivileged user.
FROM mcr.microsoft.com/playwright:v1.66.1-noble
ENV NODE_ENV=production PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
WORKDIR /opt/coresweep
COPY package.json ./
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY dist ./dist
COPY schemas ./schemas
COPY skills ./skills
USER pwuser
ENTRYPOINT ["node", "/opt/coresweep/dist/cli.js"]
