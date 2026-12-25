package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.beans.factory.annotation.Autowired;

import com.collabspace.notification.OutboxWorker;
import com.collabspace.support.Api;
import com.collabspace.support.IntegrationTest;
import com.fasterxml.jackson.databind.JsonNode;

/** Day 4: invitations, ownership transfer, comments and mentions, the outbox, notifications and the live stream. */
class Day4Test extends IntegrationTest {
  @Autowired
  OutboxWorker worker;

  private Api owner;
  private String ws;

  @BeforeEach
  void setUp() {
    worker.drain(); // events left by other test classes
    owner = signup("owner");
    ws = createWorkspace(owner, "Day4");
  }

  private String wsPath() {
    return "/api/v1/workspaces/" + ws;
  }

  private static String uuid() {
    return UUID.randomUUID().toString();
  }

  private List<String> types(Api api) {
    List<String> out = new ArrayList<>();
    api.get("/api/v1/notifications").body().get("items").forEach(n -> out.add(n.get("type").asText()));
    return out;
  }

  private static List<String> threadIds(Api.Res r) {
    List<String> out = new ArrayList<>();
    r.body().get("items").forEach(t -> out.add(t.get("id").asText()));
    return out;
  }

  // ------------------------------------------------------------------------------- invitations

  @Test
  void invitationsAreSingleUseBoundToTheInvitedEmailAndExpire() {
    Api invitee = signup("invitee");
    Api.Res created = owner.post(wsPath() + "/invitations", Api.json("email", invitee.email.toUpperCase(), "role", "EDITOR"));
    assertThat(created.status()).isEqualTo(201);
    String token = created.body().get("token").asText();
    assertThat(token).hasSizeGreaterThanOrEqualTo(40);
    assertThat(created.body().get("status").asText()).isEqualTo("pending");

    JsonNode listed = owner.get(wsPath() + "/invitations").body().get("items");
    assertThat(listed).hasSize(1);
    assertThat(listed.get(0).has("token")).isFalse();
    // Only a 32-byte SHA-256 of the token is stored, never the token itself.
    byte[] stored = db.queryForObject("SELECT token_hash FROM workspace_invitations WHERE workspace_id = ?::uuid", byte[].class, ws);
    assertThat(stored).hasSize(32).isNotEqualTo(token.getBytes(StandardCharsets.UTF_8));

    // Another account cannot use it, and gets the same answer as for a wrong token.
    Api stranger = signup("stranger");
    assertThat(stranger.post("/api/v1/invitations/accept", Api.json("token", token)).status()).isEqualTo(404);
    assertThat(invitee.post("/api/v1/invitations/accept", Api.json("token", "x".repeat(43))).status()).isEqualTo(404);
    assertThat(invitee.post("/api/v1/invitations/accept", Api.json("token", token, "extra", 1)).code()).isEqualTo("VALIDATION_ERROR");

    Api.Res accepted = invitee.post("/api/v1/invitations/accept", Api.json("token", token));
    assertThat(accepted.status()).isEqualTo(200);
    assertThat(accepted.body().get("role").asText()).isEqualTo("EDITOR");
    assertThat(invitee.get(wsPath()).body().get("role").asText()).isEqualTo("EDITOR");
    assertThat(invitee.post("/api/v1/invitations/accept", Api.json("token", token)).code()).isEqualTo("INVITATION_USED");
    assertThat(owner.get(wsPath() + "/invitations").body().get("items").get(0).get("status").asText()).isEqualTo("accepted");

    // Expired.
    Api late = signup("late");
    String lateToken = owner.post(wsPath() + "/invitations", Api.json("email", late.email, "role", "VIEWER")).body().get("token").asText();
    db.update("UPDATE workspace_invitations SET expires_at = now() - interval '1 minute' WHERE email = ?::citext", late.email);
    Api.Res expired = late.post("/api/v1/invitations/accept", Api.json("token", lateToken));
    assertThat(expired.status()).isEqualTo(410);
    assertThat(expired.code()).isEqualTo("INVITATION_EXPIRED");

    // Revoked, and a new invite replaces an open one for the same email.
    Api third = signup("third");
    String first = owner.post(wsPath() + "/invitations", Api.json("email", third.email, "role", "VIEWER")).body().get("token").asText();
    JsonNode second = owner.post(wsPath() + "/invitations", Api.json("email", third.email, "role", "COMMENTER")).body();
    assertThat(third.post("/api/v1/invitations/accept", Api.json("token", first)).status()).isEqualTo(404);
    assertThat(owner.delete(wsPath() + "/invitations/" + second.get("id").asText()).status()).isEqualTo(204);
    assertThat(third.post("/api/v1/invitations/accept", Api.json("token", second.get("token").asText())).status()).isEqualTo(404);

    // Members cannot invite; inviting a member is a conflict.
    assertThat(invitee.post(wsPath() + "/invitations", Api.json("email", uniqueEmail("x"), "role", "VIEWER")).status()).isEqualTo(403);
    assertThat(owner.post(wsPath() + "/invitations", Api.json("email", invitee.email, "role", "VIEWER")).code()).isEqualTo("ALREADY_MEMBER");
    assertThat(owner.post(wsPath() + "/invitations", Api.json("email", uniqueEmail("x"), "role", "OWNER")).code())
        .isEqualTo("VALIDATION_ERROR");

    List<String> actions = owner.get(wsPath() + "/audit-events?limit=100").body().get("items").findValuesAsText("action");
    assertThat(actions).contains("invitation.created", "invitation.accepted", "invitation.revoked");
    assertThat(owner.get(wsPath() + "/audit-events?limit=100").raw()).doesNotContain(token);

    // The inviter hears that the invitation was accepted.
    worker.drain();
    JsonNode n = owner.get("/api/v1/notifications").body().get("items").get(0);
    assertThat(n.get("type").asText()).isEqualTo("permission_change");
    assertThat(n.at("/payload/change").asText()).isEqualTo("invitation_accepted");
  }

  // --------------------------------------------------------------------------- ownership

  @Test
  void ownershipTransfersToAMemberAndTheOldOwnerBecomesAdmin() {
    Api admin = signup("admin");
    addMember(owner, ws, admin, "ADMIN");
    Api outsider = signup("outsider");

    assertThat(admin.post(wsPath() + "/transfer-ownership", Api.json("userId", owner.userId)).status()).isEqualTo(403);
    assertThat(owner.post(wsPath() + "/transfer-ownership", Api.json("userId", owner.userId)).code()).isEqualTo("ALREADY_OWNER");
    assertThat(owner.post(wsPath() + "/transfer-ownership", Api.json("userId", outsider.userId)).status()).isEqualTo(404);

    Api.Res r = owner.post(wsPath() + "/transfer-ownership", Api.json("userId", admin.userId));
    assertThat(r.status()).isEqualTo(200);
    assertThat(r.body().get("ownerId").asText()).isEqualTo(admin.userId);
    assertThat(owner.get(wsPath()).body().get("role").asText()).isEqualTo("ADMIN");
    assertThat(admin.get(wsPath()).body().get("role").asText()).isEqualTo("OWNER");
    assertThat(db.queryForObject("SELECT count(*) FROM workspace_members WHERE workspace_id = ?::uuid AND role = 'OWNER'", Integer.class, ws))
        .isEqualTo(1);
    // The old owner can no longer transfer.
    assertThat(owner.post(wsPath() + "/transfer-ownership", Api.json("userId", admin.userId)).status()).isEqualTo(403);

    worker.drain();
    assertThat(admin.get("/api/v1/notifications").body().get("items").findValuesAsText("change")).contains("ownership_received");
  }

  // ----------------------------------------------------------------------- comments + notifications

  @Test
  void commentsMentionsRepliesAndNotificationsEndToEnd() {
    Api editor = signup("editor");
    Api viewer = signup("viewer");
    addMember(owner, ws, editor, "EDITOR");
    addMember(owner, ws, viewer, "VIEWER");
    worker.drain();
    assertThat(types(editor)).containsExactly("permission_change"); // "added"

    String block = uuid();
    String sheet = createSheet(owner, ws, "RICH_TEXT", "Plan").get("id").asText();
    owner.put(wsPath() + "/sheets/" + sheet + "/content", Api.json("baseVersion", 1, "content",
        Api.json("schemaVersion", 2, "blocks", List.of(Map.of("id", block, "type", "paragraph", "spans", List.of(Map.of("text", "Ship it")))))));
    String threads = wsPath() + "/sheets/" + sheet + "/threads";

    String req = uuid();
    Map<String, Object> anchor = Map.of("kind", "block", "id", block);
    Api.Res t = owner.post(threads, Api.json("anchor", anchor, "body", "  Can <@" + editor.userId + "> check this?  ", "clientRequestId", req));
    assertThat(t.status()).isEqualTo(201);
    String threadId = t.body().get("id").asText();
    assertThat(t.body().get("anchorQuote").asText()).isEqualTo("Ship it");
    assertThat(t.body().at("/comments/0/body").asText()).isEqualTo("Can <@" + editor.userId + "> check this?");
    assertThat(t.body().at("/comments/0/mentions/0/userId").asText()).isEqualTo(editor.userId);
    // Retrying with the same clientRequestId returns the same thread, not a duplicate.
    Api.Res retry = owner.post(threads, Api.json("anchor", anchor, "body", "Can <@" + editor.userId + "> check this?", "clientRequestId", req));
    assertThat(retry.status()).isEqualTo(200);
    assertThat(retry.body().get("id").asText()).isEqualTo(threadId);

    // Validation and permissions.
    assertThat(owner.post(threads, Api.json("anchor", Map.of("kind", "cell", "rowId", uuid(), "columnId", uuid()), "body", "x",
        "clientRequestId", uuid())).status()).isEqualTo(400);
    assertThat(owner.post(threads, Api.json("anchor", Map.of("kind", "sheet"), "body", "   ", "clientRequestId", uuid())).code())
        .isEqualTo("VALIDATION_ERROR");
    assertThat(owner.post(threads, Api.json("anchor", Map.of("kind", "sheet"), "body", "hi <@" + viewer.userId + "x>",
        "clientRequestId", uuid())).status()).isEqualTo(201); // not a well-formed mention: plain text
    assertThat(owner.post(threads, Api.json("anchor", Map.of("kind", "sheet"), "body", "hi <@" + uuid() + ">", "clientRequestId", uuid()))
        .code()).isEqualTo("INVALID_MENTION");
    // A real account outside this workspace gets the same answer as an id that does not exist, so ids cannot be tested.
    Api.Res unknown = owner.post(threads, Api.json("anchor", Map.of("kind", "sheet"), "body", "hi <@" + uuid() + ">", "clientRequestId", uuid()));
    Api.Res outside = owner.post(threads,
        Api.json("anchor", Map.of("kind", "sheet"), "body", "hi <@" + signup("elsewhere").userId + ">", "clientRequestId", uuid()));
    assertThat(outside.status()).isEqualTo(unknown.status()).isEqualTo(400);
    assertThat(outside.code()).isEqualTo(unknown.code());
    assertThat(outside.body().at("/error/message")).isEqualTo(unknown.body().at("/error/message"));
    assertThat(viewer.post(threads, Api.json("anchor", Map.of("kind", "sheet"), "body", "nope", "clientRequestId", uuid())).status())
        .isEqualTo(403);
    assertThat(viewer.get(threads + "/" + threadId).status()).isEqualTo(200);

    // Delivery: one mention for the editor, delivered once however often the worker runs.
    worker.drain();
    worker.drain();
    assertThat(types(editor)).containsExactly("mention", "permission_change");
    JsonNode mention = editor.get("/api/v1/notifications").body().get("items").get(0);
    assertThat(mention.at("/payload/sheetTitle").asText()).isEqualTo("Plan");
    assertThat(mention.at("/payload/excerpt").asText()).isEqualTo("Can @editor check this?");
    assertThat(mention.get("threadId").asText()).isEqualTo(threadId);
    assertThat(editor.get("/api/v1/notifications/unread-count").body().get("unreadCount").asInt()).isEqualTo(2);

    // A reply notifies the thread's other participants.
    Api.Res reply = editor.post(threads + "/" + threadId + "/comments", Api.json("body", "Looks good", "clientRequestId", uuid()));
    assertThat(reply.status()).isEqualTo(201);
    worker.drain();
    assertThat(types(owner)).first().isEqualTo("comment_reply");

    // Editing to add a mention notifies only the newly mentioned person.
    String replyId = reply.body().at("/comments/1/id").asText();
    Api.Res edited = editor.patch(threads + "/" + threadId + "/comments/" + replyId, Api.json("body", "Looks good, <@" + viewer.userId + ">"));
    assertThat(edited.status()).isEqualTo(200);
    assertThat(owner.patch(threads + "/" + threadId + "/comments/" + replyId, Api.json("body", "hijack")).status()).isEqualTo(403);
    worker.drain();
    assertThat(types(viewer)).first().isEqualTo("mention");

    // Muting a type stops it; permission changes cannot be muted.
    assertThat(editor.put("/api/v1/notifications/preferences", Api.json("items", List.of(Map.of("type", "permission_change", "inApp", false))))
        .code()).isEqualTo("MANDATORY_NOTIFICATION");
    assertThat(editor.put("/api/v1/notifications/preferences", Api.json("items", List.of(Map.of("type", "mention", "inApp", false))))
        .status()).isEqualTo(200);
    owner.post(threads + "/" + threadId + "/comments", Api.json("body", "ping <@" + editor.userId + ">", "clientRequestId", uuid()));
    worker.drain();
    assertThat(types(editor)).containsExactly("mention", "permission_change");

    // Read state.
    String mentionId = mention.get("id").asText();
    assertThat(editor.post("/api/v1/notifications/read", Api.json("ids", List.of(mentionId))).body().get("unreadCount").asInt()).isEqualTo(1);
    assertThat(editor.get("/api/v1/notifications?unread=true").body().get("items")).hasSize(1);
    assertThat(editor.post("/api/v1/notifications/read-all", Api.json()).body().get("unreadCount").asInt()).isZero();
    // Someone else's notification id is ignored: the viewer's own unread count does not move.
    int viewerUnread = viewer.get("/api/v1/notifications/unread-count").body().get("unreadCount").asInt();
    assertThat(viewer.post("/api/v1/notifications/read", Api.json("ids", List.of(mentionId))).body().get("unreadCount").asInt())
        .isEqualTo(viewerUnread);

    // Resolve, filter, reopen; delete a comment with a moderation audit entry.
    assertThat(viewer.post(threads + "/" + threadId + "/resolve").status()).isEqualTo(403);
    assertThat(editor.post(threads + "/" + threadId + "/resolve").body().get("resolvedAt").isNull()).isFalse();
    assertThat(threadIds(owner.get(threads + "?status=open"))).doesNotContain(threadId);
    assertThat(threadIds(owner.get(threads + "?status=resolved"))).containsExactly(threadId);
    assertThat(owner.post(threads + "/" + threadId + "/comments", Api.json("body", "late", "clientRequestId", uuid())).code())
        .isEqualTo("THREAD_RESOLVED");
    assertThat(owner.post(threads + "/" + threadId + "/reopen").body().get("resolvedAt").isNull()).isTrue();
    assertThat(owner.delete(threads + "/" + threadId + "/comments/" + replyId).status()).isEqualTo(204);
    JsonNode afterDelete = owner.get(threads + "/" + threadId).body().at("/comments/1");
    assertThat(afterDelete.get("deleted").asBoolean()).isTrue();
    assertThat(afterDelete.get("body").asText()).isEmpty();
    assertThat(owner.get(wsPath() + "/audit-events?limit=100").body().get("items").findValuesAsText("action"))
        .contains("comment.deleted_by_moderator");
  }

  @Test
  void assigningATaskNotifiesTheAssigneeAndIsRecordedInHistory() {
    Api editor = signup("assignee");
    addMember(owner, ws, editor, "EDITOR");
    String col = uuid();
    String task = uuid();
    String sheet = createSheet(owner, ws, "TASK_BOARD", "Board").get("id").asText();
    Api.Res saved = owner.put(wsPath() + "/sheets/" + sheet + "/content", Api.json("baseVersion", 1, "content", Api.json("schemaVersion", 2,
        "columns", List.of(Map.of("id", col, "name", "Todo", "category", "todo")), "labels", List.of(),
        "tasks", List.of(Map.of("id", task, "columnId", col, "title", "Write docs", "description", "", "assigneeIds", List.of(editor.userId),
            "dueDate", com.fasterxml.jackson.databind.node.NullNode.getInstance(), "labelIds", List.of())))));
    assertThat(saved.status()).isEqualTo(200);
    worker.drain();
    JsonNode n = editor.get("/api/v1/notifications").body().get("items").get(0);
    assertThat(n.get("type").asText()).isEqualTo("assignment");
    assertThat(n.at("/payload/taskTitle").asText()).isEqualTo("Write docs");

    JsonNode history = owner.get(wsPath() + "/sheets/" + sheet + "/assignment-history?taskId=" + task).body().get("items");
    assertThat(history.findValuesAsText("action")).containsExactly("assigned");
    assertThat(history.get(0).get("userId").asText()).isEqualTo(editor.userId);
  }

  // ----------------------------------------------------------------------------------- outbox

  @Test
  void failedDeliveriesBackOffAndGiveUpAfterMaxAttempts() {
    assertThat(OutboxWorker.backoffMs(1, 1000, 300_000, 1.0)).isEqualTo(1000);
    assertThat(OutboxWorker.backoffMs(4, 1000, 300_000, 1.0)).isEqualTo(8000);
    assertThat(OutboxWorker.backoffMs(4, 1000, 300_000, 0.0)).isEqualTo(4000);
    assertThat(OutboxWorker.backoffMs(30, 1000, 300_000, 1.0)).isEqualTo(300_000);

    String key = "test.broken:" + uuid();
    db.update("INSERT INTO outbox_events (event_type, workspace_id, payload, idempotency_key) VALUES ('nonsense.event', ?::uuid, '{}'::jsonb, ?)",
        ws, key);
    worker.runOnce();
    Map<String, Object> row = db.queryForMap("SELECT status::text AS status, attempts, last_error, next_attempt_at > now() AS later "
        + "FROM outbox_events WHERE idempotency_key = ?", key);
    assertThat(row.get("status")).isEqualTo("pending");
    assertThat(row.get("attempts")).isEqualTo(1);
    assertThat((String) row.get("last_error")).contains("nonsense.event");
    assertThat(row.get("later")).isEqualTo(true);

    db.update("UPDATE outbox_events SET next_attempt_at = now(), attempts = max_attempts - 1 WHERE idempotency_key = ?", key);
    worker.runOnce();
    assertThat(db.queryForObject("SELECT status::text FROM outbox_events WHERE idempotency_key = ?", String.class, key)).isEqualTo("failed");
  }

  // ------------------------------------------------------------------------------ live stream

  private record Sse(HttpResponse<java.io.InputStream> response, BlockingQueue<String> events) {}

  private Sse openStream(Api api, String after) throws Exception {
    HttpRequest.Builder b = HttpRequest.newBuilder(URI.create("http://localhost:" + port + "/api/v1/notifications/stream"
        + (after == null ? "" : "?after=" + after)))
        .header("accept", "text/event-stream");
    b.header("cookie", String.join("; ", api.cookies.entrySet().stream().map(e -> e.getKey() + "=" + e.getValue()).toList()));
    HttpResponse<java.io.InputStream> r = HttpClient.newHttpClient().send(b.GET().build(), HttpResponse.BodyHandlers.ofInputStream());
    BlockingQueue<String> q = new LinkedBlockingQueue<>();
    if (r.statusCode() == 200) {
      Thread reader = new Thread(() -> {
        try (BufferedReader br = new BufferedReader(new InputStreamReader(r.body(), StandardCharsets.UTF_8))) {
          StringBuilder ev = new StringBuilder();
          for (String line; (line = br.readLine()) != null;) {
            if (line.isEmpty()) {
              if (!ev.isEmpty()) q.add(ev.toString());
              ev.setLength(0);
            } else {
              ev.append(line).append('\n');
            }
          }
        } catch (Exception ignored) {
          // stream closed
        }
        q.add("<closed>");
      });
      reader.setDaemon(true);
      reader.start();
    }
    return new Sse(r, q);
  }

  private static String next(Sse s, String contains) throws InterruptedException {
    long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
    while (System.nanoTime() < deadline) {
      String e = s.events().poll(200, TimeUnit.MILLISECONDS);
      if (e != null && e.contains(contains)) return e;
    }
    throw new AssertionError("no SSE event containing " + contains);
  }

  @Test
  @ExtendWith(OutputCaptureExtension.class)
  void aBrowserThatDisappearsIsNotAServerError(CapturedOutput out) throws Exception {
    Api member = signup("vanishes");
    for (int i = 0; i < 5; i++) {
      Sse s = openStream(member, null);
      assertThat(s.response().statusCode()).isEqualTo(200);
      next(s, "event:ready");
      s.response().body().close(); // the tab is closed: the server notices at its next heartbeat
      Thread.sleep(700);
    }
    assertThat(out.getAll()).doesNotContain("unhandled error");
  }

  @Test
  void theLiveStreamReplaysPushesAndClosesOnLogout() throws Exception {
    Api member = signup("listener");
    addMember(owner, ws, member, "EDITOR"); // permission_change, delivered below before the stream opens
    worker.drain();
    String firstId = member.get("/api/v1/notifications").body().at("/items/0/id").asText();

    Sse s = openStream(member, "0");
    assertThat(s.response().statusCode()).isEqualTo(200);
    assertThat(s.response().headers().firstValue("content-type").orElse("")).startsWith("text/event-stream");
    String replayed = next(s, "event:notification");
    assertThat(replayed).contains("id:" + firstId);
    assertThat(next(s, "event:ready")).contains("\"lastId\":\"" + firstId + "\"");
    next(s, "keep-alive"); // heartbeat comment line

    // A new notification is pushed live.
    owner.patch(wsPath() + "/members/" + member.userId, Api.json("role", "VIEWER"));
    worker.drain();
    assertThat(next(s, "role_changed")).contains("event:notification");

    // At most two streams per user (test profile); a third gets a JSON 429.
    Sse second = openStream(member, null);
    Sse third = openStream(member, null);
    assertThat(second.response().statusCode()).isEqualTo(200);
    assertThat(third.response().statusCode()).isEqualTo(429);

    // Logging out ends the stream at the next recheck.
    member.post("/api/v1/auth/logout");
    assertThat(next(s, "UNAUTHENTICATED")).contains("event:error");
    next(s, "<closed>");
    next(second, "<closed>");
    assertThat(openStream(member, null).response().statusCode()).isEqualTo(401);
  }
}
