FROM node:22-bookworm

ENV DEBIAN_FRONTEND=noninteractive
ENV DISPLAY=:99
ENV RESOLUTION=1280x800x24
ENV FLOW_MCP_HOME=/root/.flow-mcp
ENV MCP_HTTP_PORT=8000

# Install system dependencies, Google Chrome, Xvfb, fluxbox, x11vnc, novnc
RUN apt-get update && apt-get install -y --no-install-recommends \
    wget \
    curl \
    ca-certificates \
    xvfb \
    fluxbox \
    x11vnc \
    novnc \
    python3-websockify \
    supervisor \
    git \
    ffmpeg \
    procps \
    net-tools \
    fonts-liberation \
    libasound2 \
    libnss3 \
    && wget -q https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
    && apt-get install -y --no-install-recommends ./google-chrome-stable_current_amd64.deb \
    && rm google-chrome-stable_current_amd64.deb \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy repo content
COPY . /app

# Build flow-mcp
RUN npm install && npm run build

COPY supervisord.conf /etc/supervisor/supervisord.conf
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 6080 8000 8787

VOLUME ["/root/.flow-mcp"]

ENTRYPOINT ["/entrypoint.sh"]
