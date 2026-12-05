# Marketing media studio: Claude Code + FFmpeg + yt-dlp + Whisper + Remotion + Hyperframes.
# Paperclip runs the marketing agents here over SSH; files live in /studio and sync to the bucket.
FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    HF_HOME=/models HF_HUB_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 \
    PATH=/opt/venv/bin:$PATH

RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg python3 python3-venv openssh-server rclone git curl ca-certificates jq unzip \
      chromium fonts-noto-core fonts-noto-ui-core fonts-noto-color-emoji fonts-noto-cjk fonts-dejavu-core \
      libnss3 libatk-bridge2.0-0 libgbm1 libxkbcommon0 libasound2 libxcomposite1 libxdamage1 libxrandr2 libpango-1.0-0 libcairo2 \
 && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/venv \
 && pip install --no-cache-dir "yt-dlp[default]==2026.10.21" faster-whisper==1.1.1 av==13.1.0 requests==2.32.3 \
 && ln -s /opt/venv/bin/yt-dlp /usr/local/bin/yt-dlp && ln -s /opt/venv/bin/python /usr/local/bin/python \
 && printf 'export PATH=/opt/venv/bin:$PATH\nexport HF_HOME=/models HF_HUB_OFFLINE=1\nexport CLAUDE_CONFIG_DIR=/studio/.claude-config\n' > /etc/profile.d/studio.sh

RUN npm install -g @anthropic-ai/claude-code@2.1.334 remotion@4.0.548 @remotion/cli@4.0.548 hyperframes@0.10.7 \
 && npm cache clean --force

# Studio user (no password; SSH keys only).
RUN useradd -m -u 10002 -s /bin/bash studio \
 && mkdir -p /studio /run/sshd /opt/templates && chown studio:studio /studio /opt/templates

# Ready-made Remotion project so new videos don't download packages each time; browsers fetched at build.
USER studio
WORKDIR /opt/templates
RUN mkdir remotion && cd remotion && npm init -y >/dev/null \
 && npm install --no-audit --no-fund remotion@4.0.548 @remotion/cli@4.0.548 @remotion/media-utils@4.0.548 react@18.3.1 react-dom@18.3.1 lucide-react \
      @remotion/transitions@4.0.548 @remotion/shapes@4.0.548 @remotion/paths@4.0.548 @remotion/noise@4.0.548 @remotion/motion-blur@4.0.548 @remotion/layout-utils@4.0.548 @remotion/animation-utils@4.0.548 @remotion/lottie@4.0.548 @remotion/captions@4.0.548 @remotion/light-leaks@4.0.548 \
 && npx remotion browser ensure \
 && cd .. && npx --yes hyperframes@0.10.7 doctor || true
USER root

# Official skills the agents read (pinned): Remotion's own, and the ones Hyperframes ships.
RUN mkdir -p /opt/skills && cd /tmp && git init -q rs && cd rs && git fetch -q --depth 1 https://github.com/remotion-dev/skills 10b5cd071dbddba63e0cf14f651a0dea529eae53 && git checkout -q FETCH_HEAD \
 && cp -r skills /opt/skills/remotion && cp -r /usr/local/lib/node_modules/hyperframes/dist/skills /opt/skills/hyperframes \
 && cd / && rm -rf /tmp/rs && chmod -R a+rX /opt/skills

COPY bin/ /usr/local/bin/
COPY sshd_config /etc/ssh/sshd_config.d/studio.conf
COPY STUDIO.md /opt/templates/STUDIO.md
COPY locales/ /opt/templates/locales/
COPY agents/ /opt/templates/agents/
RUN chmod 755 /usr/local/bin/studio-*

EXPOSE 22
ENTRYPOINT ["/usr/local/bin/studio-entrypoint"]
