#!/usr/bin/env bash
#
# EC2 user-data for a Sandcastle x Temporal worker on Amazon Linux 2023.
#
# Runs as root on first boot. provision.sh substitutes the __PLACEHOLDER__
# tokens before passing this in.
#
# Deliberately not idempotent-by-cleverness: if it fails, replace the instance.
# A worker is cattle -- the durable state is the branch in git, not this disk.
set -euxo pipefail

CODE_BUCKET="__CODE_BUCKET__"
CODE_KEY="__CODE_KEY__"
SECRET_ID="__SECRET_ID__"
REGION="__REGION__"
TEMPORAL_ADDRESS="__TEMPORAL_ADDRESS__"
TEMPORAL_NAMESPACE="__TEMPORAL_NAMESPACE__"
TEMPORAL_TASK_QUEUE="__TEMPORAL_TASK_QUEUE__"
NODE_VERSION="__NODE_VERSION__"
DRAIN_SECONDS="__DRAIN_SECONDS__"
AGENT_IMAGE="__AGENT_IMAGE__"

APP_DIR=/opt/sdlc-harness
DATA_DIR=/var/lib/sdlc-harness
ENV_FILE=/etc/sdlc-harness.env

exec > >(tee /var/log/sdlc-bootstrap.log) 2>&1
echo "[bootstrap] starting at $(date -u +%FT%TZ)"

# --- 1. Docker -------------------------------------------------------------
# The worker bind-mounts host worktrees into containers, so it needs a real
# daemon on the same kernel. This is the constraint that rules out Fargate.
dnf install -y docker git tar
command -v aws >/dev/null || dnf install -y awscli-2
systemctl enable --now docker
usermod -aG docker ec2-user

# --- 2. Node 22 ------------------------------------------------------------
# AL2023's repo node is 20; package.json requires >=22. The official tarball is
# pinned and reproducible, unlike a NodeSource channel that floats.
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64)  NODE_ARCH=x64 ;;
  aarch64) NODE_ARCH=arm64 ;;
  *) echo "unsupported arch $ARCH" >&2; exit 1 ;;
esac
curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" \
  -o /tmp/node.tar.xz
mkdir -p /usr/local/node
tar -xJf /tmp/node.tar.xz -C /usr/local/node --strip-components=1
ln -sf /usr/local/node/bin/node /usr/local/bin/node
ln -sf /usr/local/node/bin/npm  /usr/local/bin/npm
export PATH=/usr/local/node/bin:$PATH
node --version

# --- 3. Application code ---------------------------------------------------
mkdir -p "$APP_DIR" "$DATA_DIR/worktrees" "$DATA_DIR/logs"
aws s3 cp "s3://${CODE_BUCKET}/${CODE_KEY}" /tmp/harness.tar.gz --region "$REGION"
tar -xzf /tmp/harness.tar.gz -C "$APP_DIR"
chown -R ec2-user:ec2-user "$APP_DIR" "$DATA_DIR"

# `npm run prepare` installs the secret-guard git hook via `git config
# core.hooksPath`, which exits non-zero outside a repo -- and the tarball ships
# without .git on purpose. An empty repo satisfies it without carrying history
# onto the instance.
sudo -u ec2-user git -C "$APP_DIR" init -q

# NODE_ENV must stay unset here. tsx is a devDependency and it is the ExecStart
# binary -- `npm ci` under NODE_ENV=production omits it and the unit dies with
# "no such file or directory" pointing at node_modules/.bin/tsx.
sudo -u ec2-user env PATH="$PATH" npm --prefix "$APP_DIR" ci

# --- 4. Agent sandbox image ------------------------------------------------
# Pulled by digest from ECR, never built here. Building on the instance is what
# forced port 80 open (Debian apt is http, and the slim base has no CA bundle to
# make it https) -- see docs/aws-verification.md F1. Pulling is pure 443.
#
# The image bakes AGENT_UID/AGENT_GID at build time. It is built for 1000:1000,
# which is ec2-user on AL2023; assert that rather than discovering the mismatch
# later as agent-written files the host cannot commit.
if [ "$(id -u ec2-user)" != "1000" ] || [ "$(id -g ec2-user)" != "1000" ]; then
  echo "ec2-user is $(id -u ec2-user):$(id -g ec2-user), but the ECR image is built for 1000:1000" >&2
  exit 1
fi

aws ecr get-login-password --region "$REGION" \
  | docker login --username AWS --password-stdin "${AGENT_IMAGE%%/*}"
docker pull "$AGENT_IMAGE"

# Give the credentials to ec2-user too -- the worker's reaper shells out to
# `docker` as that user, and a pull during a later retry would otherwise 401.
install -d -o ec2-user -g ec2-user /home/ec2-user/.docker
cp /root/.docker/config.json /home/ec2-user/.docker/config.json
chown ec2-user:ec2-user /home/ec2-user/.docker/config.json

# --- 5. Secrets ------------------------------------------------------------
# Fetched with the instance role, written 0400 root-readable... except systemd
# reads EnvironmentFile as root before dropping to ec2-user, so the worker gets
# them without the file ever being readable by the agent's uid.
SECRET_JSON="$(aws secretsmanager get-secret-value \
  --secret-id "$SECRET_ID" --region "$REGION" --query SecretString --output text)"

umask 077
{
  echo "TEMPORAL_ADDRESS=${TEMPORAL_ADDRESS}"
  echo "TEMPORAL_NAMESPACE=${TEMPORAL_NAMESPACE}"
  echo "TEMPORAL_TASK_QUEUE=${TEMPORAL_TASK_QUEUE}"
  echo "TEMPORAL_API_KEY=$(echo "$SECRET_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).TEMPORAL_API_KEY??""))')"
  echo "ANTHROPIC_API_KEY=$(echo "$SECRET_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).ANTHROPIC_API_KEY??""))')"
  echo "GH_TOKEN=$(echo "$SECRET_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).GH_TOKEN??""))')"
  echo "SANDCASTLE_IMAGE=${AGENT_IMAGE}"
  echo "WORKTREE_ROOT=${DATA_DIR}/worktrees"
  echo "AGENT_LOG_ROOT=${DATA_DIR}/logs"
} > "$ENV_FILE"
chmod 0400 "$ENV_FILE"
unset SECRET_JSON

# --- 6. Service ------------------------------------------------------------
sed "s/@@DRAIN_SECONDS@@/${DRAIN_SECONDS}/" \
  "${APP_DIR}/deploy/aws/sdlc-worker.service" > /etc/systemd/system/sdlc-worker.service
chmod 0644 /etc/systemd/system/sdlc-worker.service

# Refuse to start with an unsubstituted placeholder: systemd would ignore the
# bad TimeoutStopSec and silently fall back to its 90s default, quietly
# shortening the drain window the operator chose.
if grep -q '@@' /etc/systemd/system/sdlc-worker.service; then
  echo "unsubstituted placeholder left in sdlc-worker.service" >&2
  grep '@@' /etc/systemd/system/sdlc-worker.service >&2
  exit 1
fi
systemctl daemon-reload
systemctl enable --now sdlc-worker.service

echo "[bootstrap] done at $(date -u +%FT%TZ)"
systemctl --no-pager status sdlc-worker.service || true
