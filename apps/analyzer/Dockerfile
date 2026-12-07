FROM python:3.12-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
ARG KUBECTL_VERSION=v1.35.0
ARG TARGETARCH
# The analyzer invokes kubectl with argument arrays, never a shell string. The
# binary is verified via SHA256 and supports both amd64 and arm64 cloud nodes.
# Helm defaults to simulation until the team explicitly enables live mode.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && ARCH="${TARGETARCH:-$(dpkg --print-architecture)}" \
  && curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${ARCH}/kubectl" \
  && echo "$(curl -fsSL "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${ARCH}/kubectl.sha256")  /usr/local/bin/kubectl" | sha256sum -c - \
  && chmod +x /usr/local/bin/kubectl \
  && apt-get purge -y --auto-remove curl \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --system --gid 1001 sentinel \
  && useradd --system --uid 1001 --gid sentinel --home /app --shell /sbin/nologin sentinel
COPY pyproject.toml ./
COPY src ./src
RUN pip install --no-cache-dir . \
  && chown -R sentinel:sentinel /app
USER sentinel
EXPOSE 10000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD python -c 'import os,urllib.request; urllib.request.urlopen("http://127.0.0.1:%s/health" % os.getenv("PORT", "8001"), timeout=2)' || exit 1
CMD ["sh", "-c", "uvicorn src.main:app --host 0.0.0.0 --port ${PORT:-8001}"]
