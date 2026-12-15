package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.function.Predicate;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import com.collabspace.collab.CollabDoc;
import com.collabspace.collab.Protocol;
import com.collabspace.collab.yjs.Lib0Decoder;
import com.collabspace.collab.yjs.YDoc;
import com.collabspace.sheets.content.SheetType;
import com.collabspace.support.Api;
import com.collabspace.support.IntegrationTest;
import com.fasterxml.jackson.databind.JsonNode;

/**
 * Day 3: live collaboration over WebSocket. A small Java client speaks the same protocol as the browser
 * (hello, Yjs sync steps 1 and 2, updates, control messages) against the real server.
 */
class Day3Test extends IntegrationTest {
  private Api owner;
  private String ws;

  @BeforeEach
  void setUp() {
    owner = signup("owner");
    ws = createWorkspace(owner, "Live");
  }

  /** One browser tab: a socket plus a local Yjs replica of the sheet. */
  final class Client implements WebSocket.Listener {
    final YDoc doc = new YDoc();
    final BlockingQueue<JsonNode> control = new LinkedBlockingQueue<>();
    final BlockingQueue<Integer> updates = new LinkedBlockingQueue<>();
    final CompletableFuture<Integer> closed = new CompletableFuture<>();
    private ByteBuffer partial = ByteBuffer.allocate(0);
    WebSocket socket;

    Client open(Api api, String sheetId, Integer epoch) throws Exception {
      String cookie = String.join("; ", api.cookies.entrySet().stream().map(e -> e.getKey() + "=" + e.getValue()).toList());
      socket = HttpClient.newHttpClient().newWebSocketBuilder().header("cookie", cookie)
          .buildAsync(URI.create("ws://localhost:" + port + "/api/v1/collab/workspaces/" + ws + "/sheets/" + sheetId + "?protocol=" + Protocol.VERSION), this)
          .get(10, TimeUnit.SECONDS);
      sendControl(epoch == null ? "{\"t\":\"hello\",\"v\":1}" : "{\"t\":\"hello\",\"v\":1,\"epoch\":" + epoch + "}");
      return this;
    }

    void sendControl(String json) {
      send(Protocol.controlFrame(json));
    }

    synchronized void send(byte[] frame) {
      socket.sendBinary(ByteBuffer.wrap(frame), true).join();
    }

    @Override
    public void onOpen(WebSocket webSocket) {
      webSocket.request(1);
    }

    @Override
    public CompletionStage<?> onBinary(WebSocket webSocket, ByteBuffer data, boolean last) {
      ByteBuffer joined = ByteBuffer.allocate(partial.remaining() + data.remaining());
      joined.put(partial).put(data).flip();
      partial = joined;
      if (last) {
        byte[] frame = new byte[partial.remaining()];
        partial.get(frame);
        partial = ByteBuffer.allocate(0);
        try {
          handle(frame);
        } catch (Exception e) {
          closed.completeExceptionally(e);
        }
      }
      webSocket.request(1);
      return null;
    }

    private void handle(byte[] frame) throws Exception {
      if (frame[0] == Protocol.MSG_CONTROL) {
        control.add(Api.MAPPER.readTree(new String(frame, 1, frame.length - 1, StandardCharsets.UTF_8)));
        return;
      }
      Lib0Decoder d = new Lib0Decoder(frame);
      long kind = d.readVarUint();
      if (kind != Protocol.MSG_SYNC) return; // awareness is not checked here
      long type = d.readVarUint();
      byte[] payload = d.readVarUint8Array();
      synchronized (doc) {
        if (type == Protocol.SYNC_STEP1) {
          // Answer the server's state vector with what it lacks, then ask for what we lack.
          send(Protocol.syncFrame(Protocol.SYNC_STEP2, doc.encodeStateAsUpdate(payload)));
          send(Protocol.syncFrame(Protocol.SYNC_STEP1, doc.encodeStateVector()));
        } else {
          doc.applyUpdate(payload, "remote");
          updates.add((int) type);
        }
      }
    }

    @Override
    public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
      closed.complete(statusCode);
      return null;
    }

    @Override
    public void onError(WebSocket webSocket, Throwable error) {
      closed.completeExceptionally(error);
    }

    JsonNode awaitControl(Predicate<JsonNode> match) throws InterruptedException {
      long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
      while (System.nanoTime() < deadline) {
        JsonNode m = control.poll(100, TimeUnit.MILLISECONDS);
        if (m != null && match.test(m)) return m;
      }
      throw new AssertionError("no matching control message");
    }

    JsonNode awaitType(String t) throws InterruptedException {
      return awaitControl(m -> t.equals(m.path("t").asText()));
    }

    /** Waits until the replica holds a step-2 answer (initial state). */
    void awaitSynced() throws InterruptedException {
      Integer t = updates.poll(10, TimeUnit.SECONDS);
      assertThat(t).as("initial sync").isEqualTo(Protocol.SYNC_STEP2);
    }

    JsonNode content() {
      synchronized (doc) {
        return CollabDoc.materialize(doc, SheetType.RICH_TEXT, CollabDoc.Mode.DISPLAY);
      }
    }

    /** Edit the replica the way the web editor does and send the resulting Yjs update. */
    void edit(JsonNode desired) {
      byte[][] captured = new byte[1][];
      synchronized (doc) {
        JsonNode base = content();
        doc.onUpdate((u, origin) -> {
          if ("local".equals(origin)) captured[0] = u;
        });
        doc.transactVoid(tr -> CollabDoc.reconcile(tr, doc, SheetType.RICH_TEXT, desired, base), "local");
      }
      assertThat(captured[0]).as("local edit produced an update").isNotNull();
      send(Protocol.syncFrame(Protocol.SYNC_UPDATE, captured[0]));
    }

    /** Edit a one-paragraph document based on what this replica holds right now (race-free). */
    void editParagraph(String blockId, java.util.function.UnaryOperator<String> change) {
      synchronized (doc) {
        String current = text(content());
        edit(doc(blockId, change.apply(current.substring(0, current.length() - 1))));
      }
    }

    int awaitClose() throws Exception {
      return closed.get(15, TimeUnit.SECONDS);
    }
  }

  private static String text(JsonNode content) {
    StringBuilder sb = new StringBuilder();
    for (JsonNode b : content.path("blocks")) {
      for (JsonNode s : b.path("spans")) sb.append(s.path("text").asText());
      sb.append('|');
    }
    return sb.toString();
  }

  private static JsonNode doc(String blockId, String text) {
    return Api.json("schemaVersion", 2, "blocks", List.of(Map.of("id", blockId, "type", "paragraph", "spans", List.of(Map.of("text", text)))));
  }

  @Test
  void twoEditorsSyncLiveAndACheckpointSavesTheLiveDocument() throws Exception {
    Api editor = signup("editor");
    addMember(owner, ws, editor, "EDITOR");
    String block = UUID.randomUUID().toString();
    String sheet = createSheet(owner, ws, "RICH_TEXT", "Live doc").get("id").asText();
    String path = "/api/v1/workspaces/" + ws + "/sheets/" + sheet;
    assertThat(owner.put(path + "/content", Api.json("baseVersion", 1, "content", doc(block, "hello"))).status()).isEqualTo(200);

    Client a = new Client().open(owner, sheet, null);
    JsonNode welcome = a.awaitType("welcome");
    assertThat(welcome.get("canEdit").asBoolean()).isTrue();
    assertThat(welcome.get("role").asText()).isEqualTo("OWNER");
    a.awaitSynced();
    assertThat(text(a.content())).isEqualTo("hello|");

    Client b = new Client().open(editor, sheet, welcome.get("epoch").asInt());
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

    Client again = new Client().open(owner, sheet, welcome.get("epoch").asInt());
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

    Client v = new Client().open(viewer, sheet, null);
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
      new Client().open(anon(), sheet, null);
    } catch (Exception e) {
      refused = e;
    }
    assertThat(refused).isNotNull();
    // A signed-in non-member is told the sheet does not exist and closed.
    Client s = new Client();
    s.open(stranger, sheet, null);
    assertThat(s.awaitClose()).isEqualTo(Protocol.NOT_FOUND);
  }
}
