FROM mcr.microsoft.com/playwright:v1.55.0-noble

ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY --chown=pwuser:pwuser server.js index.html ./
USER pwuser
EXPOSE 3000
CMD ["node", "server.js"]
