#!/usr/bin/env bash
# Segment 1 — the fleet is real, and it is locked down.
set -uo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

banner "1. THE FLEET"

step "Two workers in a VPC"
aws ec2 describe-instances \
  --filters "Name=tag:Stack,Values=sdlc-harness" "Name=instance-state-name,Values=running" \
  --query 'Reservations[].Instances[].[InstanceId,InstanceType,PrivateDnsName]' \
  --output table
pause

step "Inbound rules — there are none"
SG=$(aws ec2 describe-security-groups --filters "Name=group-name,Values=sdlc-harness-worker" \
     --query 'SecurityGroups[0].GroupId' --output text)
echo
echo "  inbound:"
aws ec2 describe-security-groups --group-ids "$SG" \
  --query 'SecurityGroups[0].IpPermissions' --output text | sed 's/^/    /'
echo "    (empty — no SSH, no bastion, no key pair)"
echo
echo "  outbound:"
aws ec2 describe-security-groups --group-ids "$SG" \
  --query 'SecurityGroups[0].IpPermissionsEgress[].[IpProtocol,FromPort,ToPort,IpRanges[0].Description]' \
  --output text | sed 's/^/    /'
note "Temporal is long-poll: the worker always dials out. Nothing needs to reach it."
note "Shell access is SSM Session Manager, which also dials out."
pause

step "The agent container cannot reach instance credentials"
aws ec2 describe-instances \
  --filters "Name=tag:Stack,Values=sdlc-harness" "Name=instance-state-name,Values=running" \
  --query 'Reservations[].Instances[].[InstanceId,MetadataOptions.HttpTokens,MetadataOptions.HttpPutResponseHopLimit]' \
  --output table
note "hop limit 1 — IMDS is unreachable from inside a container."
note "A compromised agent cannot mint instance-role credentials."
pause

step "Agent image: pulled from ECR, pinned by digest"
on_workers 'grep SANDCASTLE_IMAGE /etc/sdlc-harness.env'
note "Same digest on both hosts. A floating :latest tag could differ between workers."
pause

step "Secrets come from a broker, not a .env file"
on_workers 'ls -l /etc/sdlc-harness.env; echo; grep -c . /etc/sdlc-harness.env | sed "s/^/vars: /"'
note "Mode 0400, root-owned. systemd reads it as root, then drops to ec2-user."
note "The uid the agent shares never has read access to that file."
echo
aws secretsmanager describe-secret --secret-id sdlc-harness/worker \
  --query '[Name,ARN]' --output text | sed 's/^/    /'
echo
