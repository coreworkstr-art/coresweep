# Runner image: CoreSweep and its browsers as an unprivileged user.
FROM mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199
ENV NODE_ENV=production PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
WORKDIR /opt/coresweep
COPY package.json npm-shrinkwrap.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY dist ./dist
COPY schemas ./schemas
COPY skills ./skills
COPY tools ./tools
COPY integrity.json ./
USER pwuser
ENTRYPOINT ["node", "/opt/coresweep/dist/cli.js"]
