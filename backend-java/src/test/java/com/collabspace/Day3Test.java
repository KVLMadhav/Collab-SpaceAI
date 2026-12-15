package com.collabspace;

import static com.collabspace.support.CollabClient.doc;
import static com.collabspace.support.CollabClient.text;
import static org.assertj.core.api.Assertions.assertThat;

import java.net.http.WebSocket;
import java.time.Duration;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import com.collabspace.collab.Protocol;
import com.collabspace.support.Api;
import com.collabspace.support.CollabClient;
import com.collabspace.support.IntegrationTest;
import com.fasterxml.jackson.databind.JsonNode;

/**
 * Day 3: live collaboration over WebSocket. A small Java client ({@link CollabClient}) speaks the same protocol
 * as the browser (hello, Yjs sync steps 1 and 2, updates, control messages) against the real server.
 */
class Day3Test extends IntegrationTest {
  private Api owner;
  private String ws;

  @BeforeEach
  void setUp() {
    owner = signup("owner");
    ws = createWorkspace(owner, "Live");
  }

  @Test
  void twoEditorsSyncLiveAndACheckpointSavesTheLiveDocument() throws Exception {
    Api editor = signup("editor");
    addMember(owner, ws, editor, "EDITOR");
    String block = UUID.randomUUID().toString();
    String sheet = createSheet(owner, ws, "RICH_TEXT", "Live doc").get("id").asText();
    String path = "/api/v1/workspaces/" + ws + "/sheets/" + sheet;
    assertThat(owner.put(path + "/content", Api.json("baseVersion", 1, "content", doc(block, "hello"))).status()).isEqualTo(200);

    CollabClient a = new CollabClient(port, ws).open(owner, sheet, null);
    JsonNode welcome = a.awaitType("welcome");
    assertThat(welcome.get("canEdit").asBoolean()).isTrue();
    assertThat(welcome.get("role").asText()).isEqualTo("OWNER");
    a.awaitSynced();
    assertThat(text(a.content())).isEqualTo("hello|");

    CollabClient b = new CollabClient(port, ws).open(editor, sheet, welcome.get("epoch").asInt());
    assertThat(b.awaitType("welcome").get("canEdit").asBoolean()).isTrue();
    b.awaitSynced();

    // Presence shows both people on the sheet.
    long deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
    JsonNode presence;
    do {
      presence = owner.get("/api/v1/workspaces/" + ws + "/presence").body().get("items");
      if (presence.size() == 2) break;
      Thread.sleep(100);
    } while (System.nanoTime() < deadline);
    assertThat(presence.findValuesAsText("userId")).containsExactlyInAnyOrder(owner.userId, editor.userId);

    a.edit(doc(block, "hello world"));
    assertThat(a.awaitType("saved").get("n").asInt()).isEqualTo(1);
    assertThat(b.updates.poll(10, TimeUnit.SECONDS)).isEqualTo(Protocol.SYNC_UPDATE);
    assertThat(text(b.content())).isEqualTo("hello world|");

    // Concurrent edits from both sides converge.
    // B edits whatever it holds right now: before or after A's "!" arrives, both must converge.
    a.edit(doc(block, "hello world!"));
    b.editParagraph(block, t -> ">> " + t);
    long until = System.nanoTime() + Duration.ofSeconds(10).toNanos();
    while (System.nanoTime() < until && !text(a.content()).equals(text(b.content()))) Thread.sleep(50);
    assertThat(text(a.content())).isEqualTo(text(b.content())).isEqualTo(">> hello world!|");

    // A checkpoint writes the live document as a named revision.
    Api.Res cp = owner.post(path + "/checkpoint", Api.json("label", "Live"));
    assertThat(cp.status()).isEqualTo(200);
    JsonNode stored = owner.get(path + "/content").body();
    assertThat(text(stored.get("content"))).isEqualTo(">> hello world!|");
    assertThat(owner.get(path + "/revisions").body().get("items").findValuesAsText("label")).contains("Live");

    // Removing the editor closes their socket at once.
    assertThat(owner.delete("/api/v1/workspaces/" + ws + "/members/" + editor.userId).status()).isEqualTo(204);
    assertThat(b.awaitControl(m -> "ACCESS_REVOKED".equals(m.path("code").asText()))).isNotNull();
    assertThat(b.awaitClose()).isEqualTo(Protocol.ACCESS_REVOKED);

    // Restoring an older revision resets the live room: clients are told and reconnect on the new epoch.
    JsonNode revisions = owner.get(path + "/revisions").body().get("items");
    String oldest = revisions.get(revisions.size() - 1).get("id").asText();
    int version = stored.get("version").asInt();
    assertThat(owner.post(path + "/revisions/" + oldest + "/restore", Api.json("baseVersion", version)).status()).isEqualTo(200);
    JsonNode reset = a.awaitType("reset");
    assertThat(reset.get("reason").asText()).isEqualTo("restored");
    assertThat(a.awaitClose()).isEqualTo(Protocol.EPOCH_CHANGED);

    CollabClient again = new CollabClient(port, ws).open(owner, sheet, welcome.get("epoch").asInt());
    JsonNode stale = again.awaitType("reset");
    assertThat(stale.get("epoch").asInt()).isGreaterThan(welcome.get("epoch").asInt());
    again.awaitType("welcome");
    again.awaitSynced();
    assertThat(text(again.content())).isEqualTo(text(owner.get(path + "/content").body().get("content")));
    again.socket.sendClose(WebSocket.NORMAL_CLOSURE, "bye").join();
  }

  @Test
  void viewersCannotEditAndStrangersCannotConnect() throws Exception {
    Api viewer = signup("viewer");
    addMember(owner, ws, viewer, "VIEWER");
    String block = UUID.randomUUID().toString();
    String sheet = createSheet(owner, ws, "RICH_TEXT", "Read only").get("id").asText();
    owner.put("/api/v1/workspaces/" + ws + "/sheets/" + sheet + "/content", Api.json("baseVersion", 1, "content", doc(block, "fixed")));

    CollabClient v = new CollabClient(port, ws).open(viewer, sheet, null);
    assertThat(v.awaitType("welcome").get("canEdit").asBoolean()).isFalse();
    v.awaitSynced();
    assertThat(text(v.content())).isEqualTo("fixed|");
    v.edit(doc(block, "vandalised"));
    assertThat(v.awaitControl(m -> "READ_ONLY".equals(m.path("code").asText()))).isNotNull();
    assertThat(v.awaitClose()).isEqualTo(Protocol.EPOCH_CHANGED);
    assertThat(text(owner.get("/api/v1/workspaces/" + ws + "/sheets/" + sheet + "/content").body().get("content"))).isEqualTo("fixed|");

    // No session: the upgrade is refused before a socket exists.
    Api stranger = signup("stranger");
    Throwable refused = null;
    try {
      new CollabClient(port, ws).open(anon(), sheet, null);
    } catch (Exception e) {
      refused = e;
    }
    assertThat(refused).isNotNull();
    // A signed-in non-member is told the sheet does not exist and closed.
    CollabClient s = new CollabClient(port, ws);
    s.open(stranger, sheet, null);
    assertThat(s.awaitClose()).isEqualTo(Protocol.NOT_FOUND);
  }
}
