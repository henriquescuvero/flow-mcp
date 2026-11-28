#!/bin/bash
set -e

mkdir -p /root/.flow-mcp/chrome-profile
mkdir -p /var/log/supervisor

# Make sure novnc index.html redirects or auto-connects
if [ -f /usr/share/novnc/vnc.html ]; then
    cat << 'EOF' > /usr/share/novnc/index.html
<!DOCTYPE html>
<html>
<head>
    <meta http-equiv="refresh" content="0; url=vnc.html?autoconnect=true&resize=scale" />
</head>
<body>
    <p>Redirecionando para o painel noVNC...</p>
</body>
</html>
EOF
fi

exec /usr/bin/supervisord -n -c /etc/supervisor/supervisord.conf
