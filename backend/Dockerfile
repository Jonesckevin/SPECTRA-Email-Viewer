FROM python:3.14.3-slim-bookworm

# System dependencies for email parsing, image export
RUN apt-get update && apt-get install -y --no-install-recommends \
    libpst-dev \
    pst-utils \
    libmagic1 \
    wkhtmltopdf \
    xvfb \
    fonts-dejavu-core \
    fonts-liberation \
    libesedb-utils \
    && rm -rf /var/lib/apt/lists/*

# Create a wrapper script for wkhtmltoimage with xvfb
RUN printf '#!/bin/bash\nxvfb-run -a wkhtmltoimage "$@"' > /usr/local/bin/wkhtmltoimage-xvfb \
    && chmod +x /usr/local/bin/wkhtmltoimage-xvfb

WORKDIR /app

COPY requirements.txt .
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    libyara-dev \
    && pip install --no-cache-dir -r requirements.txt \
    && apt-get purge -y --auto-remove build-essential \
    && rm -rf /var/lib/apt/lists/*

COPY app/ ./app/
COPY auth/ ./auth/

RUN mkdir -p /app/data /app/uploads /app/watch /app/data/auth && \
    groupadd -r -g 1000 appuser && useradd -r -u 1000 -g appuser appuser && \
    chown -R appuser:appuser /app

# Create startup script to ensure mount permissions and drop privileges
RUN printf '#!/bin/sh\nset -e\nchown -R appuser:appuser /app/data /app/uploads /app/watch 2>/dev/null || true\nexec setpriv --reuid=appuser --regid=appuser --init-groups /usr/local/bin/uvicorn app.main:app --host 0.0.0.0 --port 8000\n' > /start.sh && \
    chmod +x /start.sh

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD python -c "import urllib.request, sys; urllib.request.urlopen('http://localhost:8000/docs').close(); sys.exit(0)" || exit 1

ENTRYPOINT ["/start.sh"]
