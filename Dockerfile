FROM xorao/omnichrome:latest

ENV DEBIAN_FRONTEND=noninteractive
ENV HOMEPAGE_URL="https://flow.google.com/?hl=en"
ENV FLOW_MCP_CDP_PORT=9222
ENV FLOW_MCP_HOME=/root/.flow-mcp
ENV MCP_HTTP_PORT=8000

# Install Node.js 22 and ffmpeg
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    ffmpeg \
    && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y nodejs \
    && rm -rf /var/lib/apt/lists/*

# Point /data/profile to /root/.flow-mcp so Chrome session persists on the Easypanel volume
RUN mkdir -p /root/.flow-mcp && rm -rf /data/profile && ln -s /root/.flow-mcp /data/profile

WORKDIR /app

# Copy repo content
COPY . /app

# Install dependencies and build
RUN npm install && npm run build

# Add flow-mcp service to supervisor
RUN printf "\n[program:flow-mcp]\ncommand=/usr/bin/env node sse-bridge.mjs\ndirectory=/app\npriority=8\nautorestart=true\nenvironment=DISPLAY=\":99\",MCP_HTTP_PORT=\"8000\",FLOW_MCP_CDP_PORT=\"9222\",FLOW_MCP_PORT=\"8787\",FLOW_MCP_HOME=\"/root/.flow-mcp\"\nstdout_logfile=/var/log/supervisor/flow_mcp.log\nstderr_logfile=/var/log/supervisor/flow_mcp.err\n" >> /etc/supervisor/supervisord.conf

EXPOSE 6080 8000 9222 8787

VOLUME ["/root/.flow-mcp"]
