#!/bin/bash
# Puts the reviewer's keys into GitHub, with your own GitHub sign-in. Asks for each value; shows and stores none.
# Then makes the reviewer's agent with your approval and asks whether to switch it on.
# Usage: bash setup.sh <the App's number> <the App's .pem file>
set -euo pipefail
R=Parcha-ai/agentrun; APP=${1:?the number of the App}; PEM=${2:?the .pem file of the App}
[[ $APP =~ ^[0-9]+$ ]] && grep -q 'PRIVATE KEY' "$PEM" || { echo "STOP: that is not a number and a .pem file. Nothing changed."; exit 1; }
gh api "repos/$R/contents/.github/workflows/rereview-setup.yml" --jq .name >/dev/null || { echo "STOP: the reviewer's files are not on main yet. Nothing changed."; exit 1; }
[ "$(gh api "repos/$R" --jq .permissions.admin)" = true ] || { echo "STOP: this GitHub sign-in is not an admin of $R. Nothing changed."; exit 1; }
ME=$(gh api user --jq .id)
ask() { local v; read -rsp "$1: " v; echo >&2; [ -n "$v" ] || { echo "STOP: empty" >&2; exit 1; }; printf %s "$v"; }
RUNS=$(ask "Key reviewer-runs"); CLEAN=$(ask "Key reviewer-cleanup"); SETUP=$(ask "Key reviewer-setup")
[ "$RUNS" != "$CLEAN" ] && [ "$RUNS" != "$SETUP" ] && [ "$CLEAN" != "$SETUP" ] || { echo "STOP: two of the keys are the same. Nothing changed."; exit 1; }
place() { # an environment that only the main branch may use, and with "$2" a person approves each use
  gh api -X PUT "repos/$R/environments/$1" --input - >/dev/null <<<"{\"reviewers\":$2,\"deployment_branch_policy\":{\"protected_branches\":false,\"custom_branch_policies\":true}}"
  [ "$(gh api "repos/$R/environments/$1/deployment-branch-policies" --jq '[.branch_policies[].name]|index("main")')" ] || gh api -X POST "repos/$R/environments/$1/deployment-branch-policies" -f name=main >/dev/null
  [ "$(gh api "repos/$R/environments/$1/deployment-branch-policies" --jq '[.branch_policies[].name]|join(",")')" = main ] || { echo "STOP: $1 is open to more than main"; exit 1; }
}
place rereview null; place rereview-cleanup null; place rereview-setup "[{\"type\":\"User\",\"id\":$ME}]"
gh secret set REREVIEW_APP_KEY -R $R --env rereview < "$PEM"
printf %s "$RUNS" | gh secret set REREVIEW_AGENTRUN_KEY -R $R --env rereview
printf %s "$CLEAN" | gh secret set REREVIEW_CLEANUP_KEY -R $R --env rereview-cleanup
unset_setup() { # whatever way this ends, the key that may change agents does not stay on GitHub
  trap - EXIT
  if gh secret delete REREVIEW_SETUP_KEY -R $R --env rereview-setup; then echo "The set-up key is deleted on GitHub. Delete the key reviewer-setup in the console too."
  else echo "ATTENTION: THE SET-UP KEY COULD NOT BE DELETED ON GITHUB. Delete the key reviewer-setup in the console now; then it opens nothing. The reviewer is off."; exit 1; fi
}
trap unset_setup EXIT; trap 'exit 1' INT TERM HUP
printf %s "$SETUP" | gh secret set REREVIEW_SETUP_KEY -R $R --env rereview-setup
gh variable set REREVIEW_APP_ID -R $R --body "$APP"
gh variable set REREVIEW_ON -R $R --body off
echo "The keys are in. The reviewer is still off."
W=rereview-setup.yml; api() { gh api "repos/$R/actions/$1" "${@:2}"; }
OLD=$(api "workflows/$W/runs?per_page=1" --jq '.workflow_runs[0].id // 0'); gh workflow run $W -R $R --ref main
for _ in $(seq 30); do RUN=$(api "workflows/$W/runs?per_page=1" --jq '.workflow_runs[0].id // 0'); [ "$RUN" != "$OLD" ] && break; sleep 2; done
[ "$RUN" != "$OLD" ] || { echo "STOP: the set-up job did not start."; exit 1; }
read -rp "The set-up job waits for you: it makes the reviewer's agent in the new workspace, once. Type yes to approve: " Y
[ "$Y" = yes ] || { echo "STOP: not approved. The reviewer is off."; exit 1; }
for _ in $(seq 30); do E=$(api "runs/$RUN/pending_deployments" --jq '.[0].environment.id // empty'); [ -n "$E" ] && break; sleep 2; done
[ -n "$E" ] || { echo "STOP: the job never asked for approval. The reviewer is off."; exit 1; }
api "runs/$RUN/pending_deployments" -X POST -F "environment_ids[]=$E" -f state=approved -f comment="set-up, once" >/dev/null
for _ in $(seq 90); do C=$(api "runs/$RUN" --jq '.conclusion // empty'); [ -n "$C" ] && break; sleep 2; done
unset_setup
[ "$C" = success ] || { echo "STOP: the set-up job ended with '$C': https://github.com/$R/actions/runs/$RUN . The reviewer is off."; exit 1; }
echo "The agent is made. You can delete the .pem file now."
read -rp "Type on to switch the reviewer on, at most 20 reviews and 10 dollars a day (anything else leaves it off): " Y
if [ "$Y" = on ]; then gh variable set REREVIEW_CLEANUP -R $R --body on; gh variable set REREVIEW_ON -R $R --body on; echo "DONE. It is ON. Off again: gh variable set REREVIEW_ON -R $R --body off"
else echo "DONE. It is OFF. On: gh variable set REREVIEW_CLEANUP -R $R --body on; gh variable set REREVIEW_ON -R $R --body on"; fi
