#!/usr/bin/env bash
#
# Provision N Sandcastle x Temporal workers into a sandbox AWS account.
#
#   ./deploy/aws/provision.sh            # 2 workers, us-east-1
#   WORKERS=1 REGION=eu-west-1 ./deploy/aws/provision.sh
#
# Reads Temporal coordinates and the three secrets from the repo's .env, pushes
# the secrets to Secrets Manager, and never puts them in user-data -- user-data
# is readable from inside the instance by anyone who can reach IMDS, which
# includes the agent container unless you block it.
#
# Teardown: ./deploy/aws/teardown.sh
set -euo pipefail

# Exported rather than passed as --profile on every call, so the aws CLI picks
# it up everywhere including the helper commands printed at the end.
PROFILE="${PROFILE:-${AWS_PROFILE:-temporal-sumo-eval}}"
export AWS_PROFILE="$PROFILE"

REGION="${REGION:-us-east-1}"
WORKERS="${WORKERS:-2}"
INSTANCE_TYPE="${INSTANCE_TYPE:-t3.large}"
VOLUME_GB="${VOLUME_GB:-40}"
NODE_VERSION="${NODE_VERSION:-22.14.0}"

# systemd's TimeoutStopSec. Must exceed drainPolicy().forceMs (660s) so the
# worker abandons cleanup on its own terms instead of being SIGKILLed mid-way,
# which would leave containers for the next boot's reaper.
DRAIN_SECONDS="${DRAIN_SECONDS:-690}"

STACK="${STACK:-sdlc-harness}"
SECRET_ID="${STACK}/worker"
ECR_REPO="${ECR_REPO:-sdlc-agent}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

say() { printf '\033[1;36m[provision]\033[0m %s\n' "$*"; }

# --- 0. Preconditions ------------------------------------------------------
command -v aws >/dev/null || { echo "aws CLI not found" >&2; exit 1; }

# SSO tokens expire daily and the failure otherwise surfaces halfway through
# provisioning, leaving a bucket and a role behind.
if ! ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)"; then
  echo "Not authenticated for profile '${PROFILE}'. Run: aws sso login --profile ${PROFILE}" >&2
  exit 1
fi
say "profile ${PROFILE}, account ${ACCOUNT_ID}, region ${REGION}, ${WORKERS} worker(s)"

[[ -f "${REPO_ROOT}/.env" ]] || { echo ".env not found at ${REPO_ROOT}/.env" >&2; exit 1; }
# shellcheck disable=SC1091
set -a; source "${REPO_ROOT}/.env"; set +a
: "${TEMPORAL_ADDRESS:?}" "${TEMPORAL_NAMESPACE:?}" "${TEMPORAL_API_KEY:?}"
: "${ANTHROPIC_API_KEY:?}" "${GH_TOKEN:?}"
TASK_QUEUE="${TEMPORAL_TASK_QUEUE:-sdlc-agents}"

# --- 1. Secrets ------------------------------------------------------------
say "putting secrets in Secrets Manager as ${SECRET_ID}"
SECRET_JSON="$(TEMPORAL_API_KEY="$TEMPORAL_API_KEY" ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \
  GH_TOKEN="$GH_TOKEN" node -e \
  'process.stdout.write(JSON.stringify({
     TEMPORAL_API_KEY: process.env.TEMPORAL_API_KEY,
     ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
     GH_TOKEN: process.env.GH_TOKEN,
   }))')"

if aws secretsmanager describe-secret --secret-id "$SECRET_ID" --region "$REGION" >/dev/null 2>&1; then
  aws secretsmanager put-secret-value --secret-id "$SECRET_ID" \
    --secret-string "$SECRET_JSON" --region "$REGION" >/dev/null
else
  aws secretsmanager create-secret --name "$SECRET_ID" \
    --description "Sandcastle x Temporal worker credentials" \
    --secret-string "$SECRET_JSON" --region "$REGION" >/dev/null
fi
SECRET_ARN="$(aws secretsmanager describe-secret --secret-id "$SECRET_ID" \
  --region "$REGION" --query ARN --output text)"
unset SECRET_JSON

# --- 2. Code to S3 ---------------------------------------------------------
BUCKET="${STACK}-code-${ACCOUNT_ID}-${REGION}"
CODE_KEY="harness-$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo local).tar.gz"

if ! aws s3api head-bucket --bucket "$BUCKET" --region "$REGION" 2>/dev/null; then
  say "creating bucket ${BUCKET}"
  if [[ "$REGION" == "us-east-1" ]]; then
    aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" >/dev/null
  else
    aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" \
      --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null
  fi
  aws s3api put-public-access-block --bucket "$BUCKET" --region "$REGION" \
    --public-access-block-configuration \
    BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
  aws s3api put-bucket-encryption --bucket "$BUCKET" --region "$REGION" \
    --server-side-encryption-configuration \
    '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
fi

say "packaging repo -> s3://${BUCKET}/${CODE_KEY}"
# .env is excluded on purpose: secrets travel via Secrets Manager, not the
# tarball. .git is excluded because user-data re-inits an empty repo.
tar --exclude='./node_modules' --exclude='./.git' --exclude='./.env' \
    --exclude='./worktrees' --exclude='./logs' --exclude='./dist' \
    -czf /tmp/harness.tar.gz -C "$REPO_ROOT" .
aws s3 cp /tmp/harness.tar.gz "s3://${BUCKET}/${CODE_KEY}" --region "$REGION"
rm -f /tmp/harness.tar.gz

# --- 3. IAM ----------------------------------------------------------------
ROLE="${STACK}-worker"
if ! aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
  say "creating IAM role ${ROLE}"
  aws iam create-role --role-name "$ROLE" --assume-role-policy-document \
    '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
  aws iam attach-role-policy --role-name "$ROLE" \
    --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
  aws iam create-instance-profile --instance-profile-name "$ROLE" >/dev/null
  aws iam add-role-to-instance-profile --instance-profile-name "$ROLE" --role-name "$ROLE"
  say "waiting for instance profile to propagate"
  sleep 15
fi

# Scoped to exactly the one secret, the one prefix, and the one ECR repo -- a
# worker that can read every secret in the account is a worse story than .env
# was. (ecr:GetAuthorizationToken is the exception: AWS defines it only at
# account scope, so it cannot be narrowed further.)
ECR_ARN="arn:aws:ecr:${REGION}:${ACCOUNT_ID}:repository/${ECR_REPO}"
sed -e "s|__SECRET_ARN__|${SECRET_ARN}|g" -e "s|__BUCKET__|${BUCKET}|g" \
    -e "s|__ECR_ARN__|${ECR_ARN}|g" \
  "${REPO_ROOT}/deploy/aws/iam-policy.json" > /tmp/sdlc-inline-policy.json
aws iam put-role-policy --role-name "$ROLE" \
  --policy-name "${STACK}-worker-access" \
  --policy-document file:///tmp/sdlc-inline-policy.json
rm -f /tmp/sdlc-inline-policy.json

# --- 4. Network ------------------------------------------------------------
VPC_ID="$(aws ec2 describe-vpcs --region "$REGION" \
  --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)"
SUBNET_ID="$(aws ec2 describe-subnets --region "$REGION" \
  --filters "Name=vpc-id,Values=${VPC_ID}" "Name=default-for-az,Values=true" \
  --query 'Subnets[0].SubnetId' --output text)"

SG_ID="$(aws ec2 describe-security-groups --region "$REGION" \
  --filters "Name=group-name,Values=${STACK}-worker" "Name=vpc-id,Values=${VPC_ID}" \
  --query 'SecurityGroups[0].GroupId' --output text 2>/dev/null || echo None)"

if [[ "$SG_ID" == "None" || -z "$SG_ID" ]]; then
  say "creating security group ${STACK}-worker (egress only, no inbound)"
  SG_ID="$(aws ec2 create-security-group --region "$REGION" \
    --group-name "${STACK}-worker" --vpc-id "$VPC_ID" \
    --description "Sandcastle x Temporal worker: egress only, SSM for access" \
    --query GroupId --output text)"
  # No ingress rules at all. Shell access is SSM Session Manager, which dials
  # out. Nothing needs to reach a worker -- Temporal is long-poll, so the
  # worker always initiates.
  aws ec2 revoke-security-group-egress --region "$REGION" --group-id "$SG_ID" \
    --ip-permissions 'IpProtocol=-1,IpRanges=[{CidrIp=0.0.0.0/0}]' >/dev/null 2>&1 || true
  # 443: Anthropic, GitHub, S3, SSM, npm, nodejs.org, docker.io.
  # 7233: Temporal Cloud gRPC. Cannot be narrowed by hostname in a security
  # group -- in a real VPC this is where a NAT/proxy allowlist goes instead.
  # No port 80. The agent image is pulled from ECR over 443 rather than built
  # here, so nothing on the instance ever speaks plain http -- which is the
  # whole reason build-image.sh exists. See docs/aws-verification.md F1.
  aws ec2 authorize-security-group-egress --region "$REGION" --group-id "$SG_ID" \
    --ip-permissions \
      'IpProtocol=tcp,FromPort=443,ToPort=443,IpRanges=[{CidrIp=0.0.0.0/0,Description="TLS: Anthropic, GitHub, S3, SSM, ECR"}]' \
      'IpProtocol=tcp,FromPort=7233,ToPort=7233,IpRanges=[{CidrIp=0.0.0.0/0,Description="Temporal Cloud gRPC"}]' \
      'IpProtocol=udp,FromPort=53,ToPort=53,IpRanges=[{CidrIp=0.0.0.0/0,Description="DNS"}]' >/dev/null
fi

# --- 5. Launch -------------------------------------------------------------
AMI_ID="$(aws ssm get-parameters --region "$REGION" \
  --names /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 \
  --query 'Parameters[0].Value' --output text)"

# Pin the image by digest, resolved from the Dockerfile's own hash. Fails loudly
# if the image was never pushed, rather than launching workers that will die on
# their first agent run.
if ! AGENT_IMAGE="$(REGION="$REGION" REPO="$ECR_REPO" "${REPO_ROOT}/deploy/aws/build-image.sh" --digest)"; then
  echo "Build and push the agent image first: ./deploy/aws/build-image.sh" >&2
  exit 1
fi
say "agent image ${AGENT_IMAGE}"

sed -e "s|__CODE_BUCKET__|${BUCKET}|g" \
    -e "s|__CODE_KEY__|${CODE_KEY}|g" \
    -e "s|__SECRET_ID__|${SECRET_ID}|g" \
    -e "s|__REGION__|${REGION}|g" \
    -e "s|__TEMPORAL_ADDRESS__|${TEMPORAL_ADDRESS}|g" \
    -e "s|__TEMPORAL_NAMESPACE__|${TEMPORAL_NAMESPACE}|g" \
    -e "s|__TEMPORAL_TASK_QUEUE__|${TASK_QUEUE}|g" \
    -e "s|__NODE_VERSION__|${NODE_VERSION}|g" \
    -e "s|__DRAIN_SECONDS__|${DRAIN_SECONDS}|g" \
    -e "s|__AGENT_IMAGE__|${AGENT_IMAGE}|g" \
    "${REPO_ROOT}/deploy/aws/user-data.sh" > /tmp/sdlc-user-data.sh

say "launching ${WORKERS} x ${INSTANCE_TYPE} from ${AMI_ID}"
INSTANCE_IDS="$(aws ec2 run-instances --region "$REGION" \
  --image-id "$AMI_ID" \
  --instance-type "$INSTANCE_TYPE" \
  --count "$WORKERS" \
  --subnet-id "$SUBNET_ID" \
  --security-group-ids "$SG_ID" \
  --iam-instance-profile "Name=${ROLE}" \
  --metadata-options 'HttpTokens=required,HttpPutResponseHopLimit=1' \
  --block-device-mappings "[{\"DeviceName\":\"/dev/xvda\",\"Ebs\":{\"VolumeSize\":${VOLUME_GB},\"VolumeType\":\"gp3\",\"DeleteOnTermination\":true,\"Encrypted\":true}}]" \
  --user-data "file:///tmp/sdlc-user-data.sh" \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=${STACK}-worker},{Key=Stack,Value=${STACK}}]" \
  --query 'Instances[].InstanceId' --output text)"
rm -f /tmp/sdlc-user-data.sh

say "instances: ${INSTANCE_IDS}"
say "waiting for status ok (bootstrap continues after this; ~2 min for npm ci + ECR pull)"
# shellcheck disable=SC2086
aws ec2 wait instance-status-ok --region "$REGION" --instance-ids $INSTANCE_IDS

cat <<EOF

  Workers launched.

    watch bootstrap : aws ssm start-session --profile ${PROFILE} --region ${REGION} --target <id> \\
                        --document-name AWS-StartInteractiveCommand \\
                        --parameters 'command=["tail -f /var/log/sdlc-bootstrap.log"]'
    worker logs     : ... 'command=["journalctl -u sdlc-worker -f"]'
    shell           : aws ssm start-session --profile ${PROFILE} --region ${REGION} --target <id>
    teardown        : PROFILE=${PROFILE} STACK=${STACK} REGION=${REGION} ./deploy/aws/teardown.sh

  HttpPutResponseHopLimit=1 blocks the agent container from reaching IMDS,
  so a compromised agent cannot mint instance-role credentials.

EOF
