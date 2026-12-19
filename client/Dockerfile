FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ARG VITE_ALLOW_GUESTS=false
ARG VITE_ALLOW_REGISTRATION=false
ENV VITE_API_BASE_URL=/api/v1 \
    VITE_ALLOW_GUESTS=$VITE_ALLOW_GUESTS \
    VITE_ALLOW_REGISTRATION=$VITE_ALLOW_REGISTRATION
RUN npm run build

FROM caddy:2-alpine
COPY --from=build /src/dist /srv
COPY Caddyfile /etc/caddy/Caddyfile
