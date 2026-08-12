#!/usr/bin/env bash
#
# Build the agent sandbox image and push it to ECR.
#
#   ./deploy/aws/build-image.sh          # build + push if the tag is new
#   ./deploy/aws/build-image.sh --digest # print the digest only, build nothing
#
# This is the step that belongs in CI. Running it here, once, is what lets the
# workers stop building images at boot -- which in turn is what lets the worker
# security group close port 80 (see docs/aws-verification.md F1).
#
# The tag is the sha256 of Dockerfile.agent, truncated. That makes the tag a
# function of the recipe: an unchanged Dockerfile resolves to an image that is
# already in ECR and skips the build, and any edit produces a new tag rather
# than silently mutating one. The repository is created with IMMUTABLE tags, so
# an accidental overwrite is refused by the registry rather than by convention.
set -euo pipefail

PROFILE="${PROFILE:-${AWS_PROFILE:-temporal-sumo-eval}}"
export AWS_PROFILE="$PROFILE"
REGION="${REGION:-us-east-1}"
REPO="${REPO:-sdlc-agent}"

# The image bakes in the uid/gid of the user that will own the bind-mounted
# worktrees. On Amazon Linux 2023 ec2-user is 1000:1000. A developer on macOS
# (commonly 501:20) must still build locally with `npm run image:build` -- the
# ECR image is for the fleet, not for laptops.
AGENT_UID="${AGENT_UID:-1000}"
AGENT_GID="${AGENT_GID:-1000}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DOCKERFILE="${REPO_ROOT}/docker/Dockerfile.agent"

say() { printf '\033[1;36m[image]\033[0m %s\n' "$*" >&2; }

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
REGISTRY="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com"
TAG="$(shasum -a 256 "$DOCKERFILE" | cut -c1-12)"

resolve_digest() {
  aws ecr describe-images --repository-name "$REPO" --region "$REGION" \
    --image-ids "imageTag=${TAG}" \
    --query 'imageDetails[0].imageDigest' --output text 2>/dev/null || true
}

# --digest: used by provision.sh to pin the launch without rebuilding.
if [[ "${1:-}" == "--digest" ]]; then
  DIGEST="$(resolve_digest)"
  if [[ -z "$DIGEST" || "$DIGEST" == "None" ]]; then
    echo "No image for tag ${TAG} in ${REPO}. Run ./deploy/aws/build-image.sh first." >&2
    exit 1
  fi
  echo "${REGISTRY}/${REPO}@${DIGEST}"
  exit 0
fi

aws ecr describe-repositories --repository-names "$REPO" --region "$REGION" >/dev/null 2>&1 || {
  say "creating ECR repository ${REPO}"
  aws ecr create-repository --repository-name "$REPO" --region "$REGION" \
    --image-scanning-configuration scanOnPush=true \
    --image-tag-mutability IMMUTABLE >/dev/null
}

EXISTING="$(resolve_digest)"
if [[ -n "$EXISTING" && "$EXISTING" != "None" ]]; then
  say "tag ${TAG} already in ECR — Dockerfile unchanged, skipping build"
  echo "${REGISTRY}/${REPO}@${EXISTING}"
  exit 0
fi

say "logging in to ${REGISTRY}"
aws ecr get-login-password --region "$REGION" \
  | docker login --username AWS --password-stdin "$REGISTRY" >/dev/null

# --platform is not optional: workers are x86_64 and a developer Mac is arm64,
# so a plain `docker build` produces an image the fleet cannot run. The failure
# would otherwise appear at first agent run as an exec format error.
say "building linux/amd64 (emulated on arm64 hosts — slow) and pushing ${TAG}"
docker buildx build \
  --platform linux/amd64 \
  --build-arg "AGENT_UID=${AGENT_UID}" \
  --build-arg "AGENT_GID=${AGENT_GID}" \
  -t "${REGISTRY}/${REPO}:${TAG}" \
  --push \
  -f "$DOCKERFILE" \
  "${REPO_ROOT}/docker" >&2

DIGEST="$(resolve_digest)"
say "pushed ${REGISTRY}/${REPO}:${TAG}"
echo "${REGISTRY}/${REPO}@${DIGEST}"
