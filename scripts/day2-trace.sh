# Day 2 HTTP trace against a running API (pnpm dev:api) and the dev database. Needs curl, jq, psql.
# Usage: bash scripts/day2-trace.sh
set -e
B=http://127.0.0.1:4000/api/v1; J=$(mktemp); rm -f $J
H=(-H 'content-type: application/json' -b $J -c $J -s)
curl "${H[@]}" -o /dev/null -w "signup %{http_code}\n" $B/auth/signup -d "{\"email\":\"trace-$RANDOM@example.test\",\"password\":\"correct horse battery staple\",\"displayName\":\"Trace\"}"
WS=$(curl "${H[@]}" $B/workspaces -d '{"name":"Trace"}' | jq -r .id)
S=$(curl "${H[@]}" $B/workspaces/$WS/sheets -d '{"type":"RICH_TEXT","title":"Spec"}' | jq -r .id)
echo "--- 1. read head"; curl "${H[@]}" $B/workspaces/$WS/sheets/$S/content | jq -c '{version, schemaVersion, content, latestRevision: .latestRevision | {number, reason}}'
BLK=$(cat /proc/sys/kernel/random/uuid)
DOC="{\"schemaVersion\":2,\"blocks\":[{\"id\":\"$BLK\",\"type\":\"heading\",\"level\":1,\"spans\":[{\"text\":\"Spec \"},{\"text\":\"v1\",\"marks\":[\"bold\"]}]}]}"
echo "--- 2. invalid edit (javascript: link)"; curl "${H[@]}" -X PUT $B/workspaces/$WS/sheets/$S/content -d "{\"baseVersion\":1,\"content\":{\"schemaVersion\":2,\"blocks\":[{\"id\":\"$BLK\",\"type\":\"paragraph\",\"spans\":[{\"text\":\"x\",\"link\":{\"kind\":\"url\",\"href\":\"javascript:alert(1)\"}}]}]}}" | jq -c ".error | {code, details}" 
echo "--- 3. valid edit + checkpoint"; curl "${H[@]}" -X PUT $B/workspaces/$WS/sheets/$S/content -D /tmp/day2-trace-headers -d "{\"baseVersion\":1,\"content\":$DOC,\"checkpoint\":true,\"label\":\"First spec\"}" | jq -c '{version, headInHistory, revisionsCreated: [.revisionsCreated[] | {number, reason, label, contentVersion, checksum: .checksum[0:12]}]}'; grep -i etag /tmp/day2-trace-headers
echo "--- 4. stale save (baseVersion 1)"; curl "${H[@]}" -X PUT $B/workspaces/$WS/sheets/$S/content -d "{\"baseVersion\":1,\"content\":$DOC}" -w " %{http_code}\n"
psql -q postgres://collab:collab_local_dev@localhost:5432/collab_space -c "select version, reason, label, content_version, left(checksum,12) checksum, byte_size from sheet_versions where sheet_id='$S' order by version"
echo "--- 5. later edit (head only)"; curl "${H[@]}" -X PUT $B/workspaces/$WS/sheets/$S/content -d "{\"baseVersion\":2,\"content\":{\"schemaVersion\":2,\"blocks\":[]}}" | jq -c '{version, headInHistory, revisionsCreated}'
REV=$(curl "${H[@]}" "$B/workspaces/$WS/sheets/$S/revisions" | jq -r '.items[] | select(.label=="First spec") | .id')
echo "--- 6. compare First spec vs current"; curl "${H[@]}" "$B/workspaces/$WS/sheets/$S/revisions/$REV/compare?to=current" | jq -c '{identical, byteSizeDelta, collections}'
echo "--- 7. restore"; curl "${H[@]}" -X POST $B/workspaces/$WS/sheets/$S/revisions/$REV/restore -d '{"baseVersion":3}' | jq -c '{version, content, revisionsCreated: [.revisionsCreated[] | {number, reason, restoredFromRevisionId}]}'
psql -q postgres://collab:collab_local_dev@localhost:5432/collab_space -c "select version, reason, label, content_version, left(checksum,12) checksum, restored_from_id is not null restored from sheet_versions where sheet_id='$S' order by version" -c "select action, metadata from audit_events where target_id='$S' order by id"
