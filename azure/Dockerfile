FROM node:22-slim

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev && npm install tsx
COPY azure ./azure
COPY mcp ./mcp
COPY src/mcp ./src/mcp
COPY src/server ./src/server
COPY src/shared ./src/shared

ENV PORT=8080
EXPOSE 8080
CMD ["npx", "tsx", "azure/hubServer.ts"]
