FROM node:20-alpine

WORKDIR /app

# Deps layer
COPY viewer/package.json ./
RUN npm install

# Source
COPY viewer/index.html viewer/vite.config.ts viewer/tsconfig.json ./
COPY viewer/src/ ./src/

EXPOSE 5173
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0", "--port", "5173"]
