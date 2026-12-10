#!/usr/bin/env bash
# One-off migration: publish the renamed notifiers under their new
# @bangzi-dev/plugin-notifier-* names, pin them, configure trusted
# publishing, then unpublish the old names. Run the phases in order:
#
#   prepare    build + login check + pending list (no OTP; stops here
#              until `npm login --registry=https://registry.npmjs.org`
#              has been run by the owner)
#   publish    first-publish the 14 new names. Needs NPM_OTP (one TOTP
#              covers a fast loop; on EOTP just rerun with a fresh OTP,
#              already-published packages are skipped):
#                NPM_OTP=123456 bun this-script publish
#   pin        write the new tarballs' sha256 into registry.json
#              (no OTP; retry while npm's read side propagates)
#   trust      `npm trust github` per package. A fresh trust config
#              expires unless a publish succeeds from it within two
#              days, so cut the next patch of each package through the
#              Publish-plugin workflow right after this phase.
#   unpublish  delete the 14 old names. Guarded: refuses to run until
#              every new name@version reads back from npm. Needs a
#              fresh NPM_OTP; rerunning after an EOTP stop is safe
#              (already-gone packages are skipped).
#   deprecate  fallback if the unpublish window has closed: mark every
#              old version deprecated, pointing at the new name.
#
# Deadlines (npm unpublish policy): packages created 2026-12-08 are
# freely unpublishable until 2026-12-11T15:37Z; the 2026-12-10 batch
# until 2026-12-13T16:18Z. After 72h a package needs <300 downloads in
# the last week, no dependents and a single owner, which the Dec-08
# batch currently fails on downloads — hence unpublish before the
# deadline, deprecate after. Unpublishing is irreversible and a used
# name@version can never be published again under the same name.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
cd "$ROOT"

REGISTRY='https://registry.npmjs.org'
FIRST_PUBLISH='.agents/skills/plugin-local-test/scripts/first-publish.js'

# old:new pairs. smtp-notifier transposes to notifier-smtp, the rest
# just gain the notifier- prefix.
PAIRS=(
  'aliyun-sms:notifier-aliyun-sms'
  'bark:notifier-bark'
  'dingtalk:notifier-dingtalk'
  'discord:notifier-discord'
  'feishu:notifier-feishu'
  'ntfy:notifier-ntfy'
  'pagerduty:notifier-pagerduty'
  'pushover:notifier-pushover'
  'resend:notifier-resend'
  'serverchan:notifier-serverchan'
  'slack:notifier-slack'
  'smtp-notifier:notifier-smtp'
  'telegram:notifier-telegram'
  'wecom:notifier-wecom'
)
NEW_IDS=()
for pair in "${PAIRS[@]}"; do NEW_IDS+=("${pair#*:}"); done

version_of() { node -p "require('$ROOT/packages/$1/package.json').version"; }

need_otp() {
  if [[ -z "${NPM_OTP:-}" ]]; then
    echo "error: this phase needs NPM_OTP=<6-digit code>" >&2
    exit 2
  fi
}

on_npm() { # $1 = name@version or name
  npm view "$1" version --registry "$REGISTRY" >/dev/null 2>&1
}

phase="${1:-prepare}"

case "$phase" in
  prepare)
    bun "$FIRST_PUBLISH" --prepare "${NEW_IDS[@]}"
    ;;
  publish)
    need_otp
    NPM_OTP="$NPM_OTP" bun "$FIRST_PUBLISH" --publish "${NEW_IDS[@]}"
    echo "next: $0 pin   (then: $0 trust, and a workflow patch release per package within 2 days of trust)"
    ;;
  pin)
    bun "$FIRST_PUBLISH" --pin "${NEW_IDS[@]}"
    ;;
  trust)
    # npm trust takes no --otp flag, but honours the npm_config_otp env
    # var; one TOTP covered all 14 packages when this was run for real
    # (NPM_OTP=123456 ... trust). Without it npm falls back to a
    # per-package browser auth flow.
    [[ -n "${NPM_OTP:-}" ]] && export npm_config_otp="$NPM_OTP"
    failed=0
    for id in "${NEW_IDS[@]}"; do
      echo "trust @bangzi-dev/plugin-$id"
      npm trust github "@bangzi-dev/plugin-$id" \
        --repository bangzi-dev/plugins --file publish.yml --allow-publish \
        --yes --registry "$REGISTRY" || failed=1
    done
    if [[ $failed -ne 0 ]]; then
      echo "error: some trust configurations failed (see above); rerun this phase to retry" >&2
      exit 1
    fi
    echo "trust configured for ${#NEW_IDS[@]} packages; cut the next patch via the workflow within 2 days"
    ;;
  unpublish|deprecate)
    need_otp
    missing=()
    for pair in "${PAIRS[@]}"; do
      new="${pair#*:}"
      on_npm "@bangzi-dev/plugin-$new@$(version_of "$new")" || missing+=("$new@$(version_of "$new")")
    done
    if [[ ${#missing[@]} -ne 0 ]]; then
      echo "error: refusing to $phase old names; these new packages are not on npm yet:" >&2
      printf '  %s\n' "${missing[@]}" >&2
      exit 1
    fi
    for pair in "${PAIRS[@]}"; do
      old="${pair%%:*}"; new="${pair#*:}"
      if ! on_npm "@bangzi-dev/plugin-$old"; then
        echo "skip   @bangzi-dev/plugin-$old (already gone)"
        continue
      fi
      if [[ "$phase" == unpublish ]]; then
        echo "delete @bangzi-dev/plugin-$old"
        npm unpublish "@bangzi-dev/plugin-$old" --force --otp "$NPM_OTP" --registry "$REGISTRY" \
          || { echo "error: stopped at @bangzi-dev/plugin-$old — rerun with a fresh OTP; done ones are skipped" >&2; exit 1; }
      else
        echo "deprecate @bangzi-dev/plugin-$old"
        npm deprecate "@bangzi-dev/plugin-$old@*" \
          "renamed to @bangzi-dev/plugin-$new" --otp "$NPM_OTP" --registry "$REGISTRY" \
          || { echo "error: stopped at @bangzi-dev/plugin-$old — rerun with a fresh OTP" >&2; exit 1; }
      fi
    done
    echo "done: old names ${phase}ed (versions under an unpublished name can never be reused)"
    ;;
  *)
    echo "usage: $0 prepare|publish|pin|trust|unpublish|deprecate" >&2
    exit 2
    ;;
esac
