#!/usr/bin/env bash
#
# Remove everything provision.sh created.
#
#   STACK=sdlc-harness REGION=us-east-1 ./deploy/aws/teardown.sh
#
# The secret is scheduled for deletion with the shortest window AWS allows
# (7 days) rather than force-deleted, so a fat-fingered teardown is recoverable.
# Pass FORCE_SECRET=1 to delete it immediately -- do that at the end of the POC,
# alongside rotating the three credentials at their sources.
set -euo pipefail

PROFILE="${PROFILE:-${AWS_PROFILE:-temporal-sumo-eval}}"
export AWS_PROFILE="$PROFILE"

REGION="${REGION:-us-east-1}"
STACK="${STACK:-sdlc-harness}"
ROLE="${STACK}-worker"
SECRET_ID="${STACK}/worker"
ECR_REPO="${ECR_REPO:-sdlc-agent}"

say() { printf '\033[1;36m[teardown]\033[0m %s\n' "$*"; }

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
BUCKET="${STACK}-code-${ACCOUNT_ID}-${REGION}"

IDS="$(aws ec2 describe-instances --region "$REGION" \
  --filters "Name=tag:Stack,Values=${STACK}" "Name=instance-state-name,Values=pending,running,stopping,stopped" \
  --query 'Reservations[].Instances[].InstanceId' --output text)"

if [[ -n "$IDS" ]]; then
  say "terminating: ${IDS}"
  # shellcheck disable=SC2086
  aws ec2 terminate-instances --region "$REGION" --instance-ids $IDS >/dev/null
  # shellcheck disable=SC2086
  aws ec2 wait instance-terminated --region "$REGION" --instance-ids $IDS
else
  say "no instances tagged Stack=${STACK}"
fi

say "emptying and removing s3://${BUCKET}"
aws s3 rm "s3://${BUCKET}" --recursive --region "$REGION" >/dev/null 2>&1 || true
aws s3api delete-bucket --bucket "$BUCKET" --region "$REGION" >/dev/null 2>&1 || true

# The security group cannot be deleted until its ENIs are gone, which is why
# the terminate wait above is not optional.
SG_ID="$(aws ec2 describe-security-groups --region "$REGION" \
  --filters "Name=group-name,Values=${STACK}-worker" \
  --query 'SecurityGroups[0].GroupId' --output text 2>/dev/null || echo None)"
if [[ "$SG_ID" != "None" && -n "$SG_ID" ]]; then
  say "deleting security group ${SG_ID}"
  aws ec2 delete-security-group --region "$REGION" --group-id "$SG_ID" || \
    say "security group still in use; retry in a minute"
fi

# The ECR repo is kept by default: the image is a build artifact shared across
# provisions, and rebuilding it under emulation is the slowest step in the whole
# pipeline. DELETE_ECR=1 removes it and every image in it.
if [[ "${DELETE_ECR:-0}" == "1" ]]; then
  say "deleting ECR repository ${ECR_REPO} and all images"
  aws ecr delete-repository --repository-name "$ECR_REPO" --region "$REGION" --force >/dev/null 2>&1 || true
else
  say "keeping ECR repository ${ECR_REPO} (DELETE_ECR=1 to remove)"
fi

say "removing IAM role ${ROLE}"
aws iam remove-role-from-instance-profile --instance-profile-name "$ROLE" --role-name "$ROLE" 2>/dev/null || true
aws iam delete-instance-profile --instance-profile-name "$ROLE" 2>/dev/null || true
aws iam delete-role-policy --role-name "$ROLE" --policy-name "${STACK}-worker-access" 2>/dev/null || true
aws iam detach-role-policy --role-name "$ROLE" \
  --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore 2>/dev/null || true
aws iam delete-role --role-name "$ROLE" 2>/dev/null || true

if [[ "${FORCE_SECRET:-0}" == "1" ]]; then
  say "force-deleting secret ${SECRET_ID}"
  aws secretsmanager delete-secret --secret-id "$SECRET_ID" --region "$REGION" \
    --force-delete-without-recovery >/dev/null 2>&1 || true
else
  say "scheduling secret ${SECRET_ID} for deletion in 7 days (FORCE_SECRET=1 to purge now)"
  aws secretsmanager delete-secret --secret-id "$SECRET_ID" --region "$REGION" \
    --recovery-window-in-days 7 >/dev/null 2>&1 || true
fi

say "done"
