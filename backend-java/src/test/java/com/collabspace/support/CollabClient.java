package com.collabspace.support;

import static org.assertj.core.api.Assertions.assertThat;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.function.Predicate;

import com.collabspace.collab.Awareness;
import com.collabspace.collab.CollabDoc;
import com.collabspace.collab.Protocol;
import com.collabspace.collab.yjs.Lib0Decoder;
import com.collabspace.collab.yjs.Lib0Encoder;
import com.collabspace.collab.yjs.YDoc;
import com.collabspace.sheets.content.SheetType;
import com.fasterxml.jackson.databind.JsonNode;

/**
 * One browser tab in tests: a socket plus a local Yjs replica of the sheet, speaking the same protocol as the
 * browser (hello, Yjs sync steps 1 and 2, updates, control messages).
 */
public final class CollabClient implements WebSocket.Listener {
  private final int port;
  private final String ws;

  public CollabClient(int port, String workspaceId) {
    this.port = port;
    this.ws = workspaceId;
  }

  public final YDoc doc = new YDoc();
  public final BlockingQueue<JsonNode> control = new LinkedBlockingQueue<>();
  public final BlockingQueue<Integer> updates = new LinkedBlockingQueue<>();
  public final CompletableFuture<Integer> closed = new CompletableFuture<>();
  /** Cursors and names of the other people, as a browser would show them. */
  public final Awareness awareness = new Awareness(System::currentTimeMillis);
  private ByteBuffer partial = ByteBuffer.allocate(0);
  public WebSocket socket;
  /** Document updates sent (sync step 2 and updates): the server's "saved" n counts the same messages. */
  public final java.util.concurrent.atomic.AtomicInteger docUpdatesSent = new java.util.concurrent.atomic.AtomicInteger();

  public CollabClient open(Api api, String sheetId, Integer epoch) throws Exception {
    String cookie = String.join("; ", api.cookies.entrySet().stream().map(e -> e.getKey() + "=" + e.getValue()).toList());
    socket = HttpClient.newHttpClient().newWebSocketBuilder().header("cookie", cookie)
        .buildAsync(URI.create("ws://localhost:" + port + "/api/v1/collab/workspaces/" + ws + "/sheets/" + sheetId + "?protocol=" + Protocol.VERSION), this)
        .get(10, TimeUnit.SECONDS);
    try {
      sendControl(epoch == null ? "{\"t\":\"hello\",\"v\":1}" : "{\"t\":\"hello\",\"v\":1,\"epoch\":" + epoch + "}");
    } catch (java.util.concurrent.CompletionException e) {
      // The server may refuse right after the upgrade (not a member, protocol mismatch), before the hello is out;
      // the close code still arrives and awaitClose() reports it.
      if (!socket.isOutputClosed()) throw e;
    }
    return this;
  }

  public void sendControl(String json) {
    send(Protocol.controlFrame(json));
  }

  public synchronized void send(byte[] frame) {
    socket.sendBinary(ByteBuffer.wrap(frame), true).join();
  }

  /** Sends one raw awareness entry: any client id and any state, like a modified browser could. */
  public void sendAwareness(long clientId, long clock, String state) {
    Lib0Encoder e = new Lib0Encoder();
    e.writeVarUint(1);
    e.writeVarUint(clientId);
    e.writeVarUint(clock);
    e.writeVarString(state);
    send(Protocol.awarenessFrame(e.toByteArray()));
  }

  /** The state shown for a client id, or null. */
  public JsonNode awarenessOf(long clientId) {
    synchronized (awareness) {
      String s = awareness.states().get(clientId);
      try {
        return s == null ? null : Api.MAPPER.readTree(s);
      } catch (Exception e) {
        throw new AssertionError(e);
      }
    }
  }

  public JsonNode awaitAwareness(long clientId, Predicate<JsonNode> match) throws InterruptedException {
    long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
    while (System.nanoTime() < deadline) {
      JsonNode s = awarenessOf(clientId);
      if (s != null && match.test(s)) return s;
      Thread.sleep(50);
    }
    throw new AssertionError("no matching awareness state for " + clientId + ", last: " + awarenessOf(clientId));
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
    if (kind == Protocol.MSG_AWARENESS) {
      synchronized (awareness) {
        awareness.applyUpdate(d.readVarUint8Array(), "remote");
      }
      return;
    }
    if (kind != Protocol.MSG_SYNC) return;
    long type = d.readVarUint();
    byte[] payload = d.readVarUint8Array();
    synchronized (doc) {
      if (type == Protocol.SYNC_STEP1) {
        // Answer the server's state vector with what it lacks, then ask for what we lack.
        send(Protocol.syncFrame(Protocol.SYNC_STEP2, doc.encodeStateAsUpdate(payload)));
        docUpdatesSent.incrementAndGet();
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

  public JsonNode awaitControl(Predicate<JsonNode> match) throws InterruptedException {
    long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
    while (System.nanoTime() < deadline) {
      JsonNode m = control.poll(100, TimeUnit.MILLISECONDS);
      if (m != null && match.test(m)) return m;
    }
    throw new AssertionError("no matching control message");
  }

  public JsonNode awaitType(String t) throws InterruptedException {
    return awaitControl(m -> t.equals(m.path("t").asText()));
  }

  /** Waits until the replica holds a step-2 answer (initial state). */
  public void awaitSynced() throws InterruptedException {
    Integer t = updates.poll(10, TimeUnit.SECONDS);
    assertThat(t).as("initial sync").isEqualTo(Protocol.SYNC_STEP2);
  }

  public JsonNode content() {
    synchronized (doc) {
      return CollabDoc.materialize(doc, SheetType.RICH_TEXT, CollabDoc.Mode.DISPLAY);
    }
  }

  /** Edit the replica the way the web editor does and send the resulting Yjs update. */
  public void edit(JsonNode desired) {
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
    docUpdatesSent.incrementAndGet();
  }

  /** Edit a one-paragraph document based on what this replica holds right now (race-free). */
  public void editParagraph(String blockId, java.util.function.UnaryOperator<String> change) {
    synchronized (doc) {
      String current = text(content());
      edit(doc(blockId, change.apply(current.substring(0, current.length() - 1))));
    }
  }

  public int awaitClose() throws Exception {
    return closed.get(15, TimeUnit.SECONDS);
  }

  /** The document as "paragraph|paragraph|" text. */
  public static String text(JsonNode content) {
    StringBuilder sb = new StringBuilder();
    for (JsonNode b : content.path("blocks")) {
      for (JsonNode s : b.path("spans")) sb.append(s.path("text").asText());
      sb.append('|');
    }
    return sb.toString();
  }

  /** A one-paragraph rich text document. */
  public static JsonNode doc(String blockId, String text) {
    return Api.json("schemaVersion", 2, "blocks", List.of(Map.of("id", blockId, "type", "paragraph", "spans", List.of(Map.of("text", text)))));
  }
}
