#!/usr/bin/env bash
# Connect the lmcmic.ca lead server to Google Cloud Fraud Defense.
#   sudo lmcmic-fraud-key
# Asks for the Google Cloud project ID that owns the site key and an API key
# (typed hidden, never on the command line), checks the pair with a test
# assessment, then saves it to /etc/lmcmic/leads.env and restarts lmcmic-leads.
set -euo pipefail
ENV=/etc/lmcmic/leads.env
[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }

SITE_KEY=$(systemctl show lmcmic-leads -p Environment --value | tr ' ' '\n' | sed -n 's/^FRAUD_DEFENSE_SITE_KEY=//p')
[ -n "$SITE_KEY" ] || { echo "FRAUD_DEFENSE_SITE_KEY is not set on lmcmic-leads; deploy the site first" >&2; exit 1; }

echo "Fraud Defense site key: $SITE_KEY"
read -rp "Google Cloud project ID that owns this key: " PROJECT
read -rsp "API key (restricted to the reCAPTCHA Enterprise API; input hidden): " APIKEY; echo
[[ "$PROJECT" =~ ^[a-z][a-z0-9-]{4,61}[a-z0-9]$ ]] || { echo "\"$PROJECT\" is not a project ID (lowercase letters, digits and hyphens, e.g. lendmax-123456)" >&2; exit 1; }
[[ "$APIKEY" =~ ^[A-Za-z0-9_-]{20,}$ ]] || { echo "that does not look like a Google API key" >&2; exit 1; }

# A deliberately fake token: Google answers 200 with tokenProperties.valid=false
# when the project, key and API access are all right, and an error otherwise.
OUT=$(mktemp); trap 'rm -f "$OUT"' EXIT
CODE=$(curl -sS -o "$OUT" -w '%{http_code}' -K - <<EOF
url = "https://recaptchaenterprise.googleapis.com/v1/projects/$PROJECT/assessments?key=$APIKEY"
header = "Content-Type: application/json"
data = "{\"event\":{\"token\":\"lmcmic-setup-check\",\"siteKey\":\"$SITE_KEY\",\"expectedAction\":\"contact_form\"}}"
EOF
)
if [ "$CODE" != 200 ]; then
  echo "Google refused the test assessment (HTTP $CODE):" >&2
  python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print("  " + d.get("error", {}).get("message", str(d)))' "$OUT" >&2 || cat "$OUT" >&2
  echo "Check the project ID, that the reCAPTCHA Enterprise API is enabled in it, and that the API key is allowed to call it. Nothing was saved." >&2
  exit 1
fi
echo "Google accepted the credentials ($(python3 -c 'import json,sys; t=json.load(open(sys.argv[1])).get("tokenProperties", {}); print("test token:", t.get("invalidReason", "checked"))' "$OUT"))."

touch "$ENV"
sed -i '/^FRAUD_DEFENSE_PROJECT_ID=/d; /^FRAUD_DEFENSE_API_KEY=/d' "$ENV"
printf 'FRAUD_DEFENSE_PROJECT_ID=%s\nFRAUD_DEFENSE_API_KEY=%s\n' "$PROJECT" "$APIKEY" >> "$ENV"
chown root:lmcmic "$ENV"; chmod 640 "$ENV"
systemctl restart lmcmic-leads
sleep 1
curl -s http://127.0.0.1:3310/api/health | python3 -c 'import json,sys; f=json.load(sys.stdin)["fraudDefense"]; print("lmcmic-leads restarted; Fraud Defense check:", f["method"], "| review below", f["reviewBelow"], "| hold below", f["holdBelow"])'
