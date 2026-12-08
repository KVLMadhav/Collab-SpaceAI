# Day 4 trace against a running API started with OUTBOX_WORKER_ENABLED=false (so the worker steps are
# visible) and the dev database. Needs curl, jq, psql. Usage: bash scripts/day4-trace.sh
set -e
B=http://127.0.0.1:4000/api/v1; DB=postgres://collab:collab_local_dev@localhost:5432/collab_space
A=$(mktemp); V=$(mktemp); rm -f $A $V
HA=(-H 'content-type: application/json' -b $A -c $A -s); HV=(-H 'content-type: application/json' -b $V -c $V -s)
VE="viewer-$RANDOM@example.test"
curl "${HA[@]}" -o /dev/null $B/auth/signup -d "{\"email\":\"author-$RANDOM@example.test\",\"password\":\"correct horse battery staple\",\"displayName\":\"Author\"}"
VID=$(curl "${HV[@]}" $B/auth/signup -d "{\"email\":\"$VE\",\"password\":\"correct horse battery staple\",\"displayName\":\"Vera\"}" | jq -r .user.id)
WS=$(curl "${HA[@]}" $B/workspaces -d '{"name":"Trace"}' | jq -r .id)
curl "${HA[@]}" -o /dev/null $B/workspaces/$WS/members -d "{\"email\":\"$VE\",\"role\":\"VIEWER\"}"
S=$(curl "${HA[@]}" $B/workspaces/$WS/sheets -d '{"type":"NOTE","title":"Retro"}' | jq -r .id)
RID=$(cat /proc/sys/kernel/random/uuid)
echo "--- 1. comment with a mention (business change + outbox event, one transaction)"
TH=$(curl "${HA[@]}" $B/workspaces/$WS/sheets/$S/threads -d "{\"anchor\":{\"kind\":\"sheet\"},\"body\":\"Please review <@$VID>\",\"clientRequestId\":\"$RID\"}")
echo "$TH" | jq -c '{id, comment: .comments[0] | {body, mentions}}'
T=$(echo "$TH" | jq -r .id)
psql -q $DB -c "select c.xmin as comment_tx, o.xmin as outbox_tx, o.id as event, o.event_type, o.status, o.attempts from comments c, outbox_events o where c.thread_id='$T' and o.payload->>'threadId'='$T'"
echo "--- 2. retry of the same request (same clientRequestId)"
curl "${HA[@]}" -o /dev/null -w "HTTP %{http_code}\n" $B/workspaces/$WS/sheets/$S/threads -d "{\"anchor\":{\"kind\":\"sheet\"},\"body\":\"Please review <@$VID>\",\"clientRequestId\":\"$RID\"}"
psql -q $DB -c "select count(*) as comments from comments where client_request_id='$RID'" -c "select count(*) as events from outbox_events where payload->>'threadId'='$T'"
echo "--- 3. worker run (pnpm worker for 3 s)"
(cd apps/api && OUTBOX_POLL_MS=200 LOG_LEVEL=warn timeout 3 node --import tsx src/worker.ts || true)
psql -q $DB -c "select status, attempts, processed_at is not null as processed from outbox_events where payload->>'threadId'='$T'" -c "select id, type, idempotency_key, payload->>'excerpt' as excerpt, read_at from notifications where thread_id='$T'"
echo "--- 4. the viewer reads it"
curl "${HV[@]}" "$B/notifications?limit=5" | jq -c '{unreadCount, items: [.items[] | {id, type, actorName, excerpt: .payload.excerpt}]}'
echo "--- 5. duplicate delivery: force the event back to pending and run the worker again"
psql -q $DB -c "update outbox_events set status='pending', next_attempt_at=now() where payload->>'threadId'='$T'"
(cd apps/api && OUTBOX_POLL_MS=200 LOG_LEVEL=warn timeout 3 node --import tsx src/worker.ts || true)
psql -q $DB -c "select status, attempts from outbox_events where payload->>'threadId'='$T'" -c "select count(*) as notifications_for_thread from notifications where thread_id='$T'"
