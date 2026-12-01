#!/bin/zsh
set -euo pipefail

if [[ $# != 3 || "$2" != /* || "$3" != /* ]]; then
  print -u2 'Usage: renew-certificate.sh magicdns-name.ts.net /absolute/tailscale.crt /absolute/tailscale.key'
  exit 2
fi

umask 077
cert_staging=$(mktemp -d "${2:h}/.xu-tls.XXXXXX")
trap 'find "$cert_staging" -type f -delete; rmdir "$cert_staging"' EXIT
tailscale cert --cert-file "$cert_staging/cert" --key-file "$cert_staging/key" "$1"
mv "$cert_staging/cert" "$2"
mv "$cert_staging/key" "$3"
sudo launchctl kill SIGHUP system/com.personal-planner.app
