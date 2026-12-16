package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.net.http.WebSocketHandshakeException;
import java.nio.ByteBuffer;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.Test;

import com.collabspace.collab.Protocol;
import com.collabspace.support.Api;
import com.collabspace.support.CollabClient;
import com.collabspace.support.IntegrationTest;
import com.collabspace.support.Scrape;

/**
 * Day 7 security: abusive WebSocket clients. A cross-site page cannot open a socket with the victim's cookie,
 * an oversized frame is refused by the container, and a flood is cut off by the per-connection rate limit. Each
 * case is visible in the metrics.
 */
class CollabAbuseTest extends IntegrationTest {

  private record Room(Api owner, String ws, String sheet) {}

  private Room room() {
    Api owner = signup("abuse");
    String ws = createWorkspace(owner, "Abuse");
    String sheet = createSheet(owner, ws, "RICH_TEXT", "Target").get("id").asText();
    return new Room(owner, ws, sheet);
  }

  private String url(Room r) {
    return "ws://localhost:" + port + "/api/v1/collab/workspaces/" + r.ws() + "/sheets/" + r.sheet() + "?protocol=" + Protocol.VERSION;
  }

  @Test
  void aForeignOriginCannotOpenASocketEvenWithTheSessionCookie() throws Exception {
    Room r = room();
    String cookie = String.join("; ", r.owner().cookies.entrySet().stream().map(e -> e.getKey() + "=" + e.getValue()).toList());
    Throwable failure = null;
    try {
      HttpClient.newHttpClient().newWebSocketBuilder().header("cookie", cookie).header("origin", "https://evil.example")
          .buildAsync(URI.create(url(r)), new WebSocket.Listener() {}).get(10, TimeUnit.SECONDS);
    } catch (ExecutionException | CompletionException e) {
      failure = e.getCause();
    }
    assertThat(failure).isInstanceOf(WebSocketHandshakeException.class);
    assertThat(((WebSocketHandshakeException) failure).getResponse().statusCode()).isEqualTo(403);

    // The web app's own origin (WEB_ORIGIN) is accepted with the same cookie.
    WebSocket ok = HttpClient.newHttpClient().newWebSocketBuilder().header("cookie", cookie).header("origin", "http://localhost:5173")
        .buildAsync(URI.create(url(r)), new WebSocket.Listener() {}).get(10, TimeUnit.SECONDS);
    ok.sendClose(1000, "done").join();
  }

  @Test
  void aValidEditBiggerThanTheFrameBufferIsJoinedAndSaved() throws Exception {
    // The container hands over messages in 64 KB pieces (memory per socket); a 300 KB edit must still work.
    Room r = room();
    CollabClient c = new CollabClient(port, r.ws()).open(r.owner(), r.sheet(), null);
    c.awaitType("welcome");
    c.awaitSynced();
    String text = "big edit ".repeat(300 * 1024 / 9);
    c.edit(CollabClient.doc(java.util.UUID.randomUUID().toString(), text));
    int sent = c.docUpdatesSent.get();
    c.awaitControl(m -> "saved".equals(m.path("t").asText()) && m.path("n").asInt() >= sent);
    CollabClient other = new CollabClient(port, r.ws()).open(r.owner(), r.sheet(), null);
    other.awaitType("welcome");
    other.awaitSynced();
    assertThat(CollabClient.text(other.content())).isEqualTo(text + "|");
    other.socket.sendClose(1000, "done").join();
    c.socket.sendClose(1000, "done").join();
  }

  @Test
  void aFrameOverOneMegabyteIsRefusedWithCode1009() throws Exception {
    Room r = room();
    CollabClient c = new CollabClient(port, r.ws()).open(r.owner(), r.sheet(), null);
    c.awaitType("welcome");
    c.awaitSynced();
    byte[] big = new byte[Protocol.MAX_MESSAGE_BYTES + 1024];
    big[0] = Protocol.MSG_SYNC;
    try {
      c.socket.sendBinary(ByteBuffer.wrap(big), true).get(10, TimeUnit.SECONDS);
    } catch (ExecutionException ignored) {
      // the server may close before the whole frame is written
    }
    assertThat(c.awaitClose()).isEqualTo(1009);
    assertThat(waitForMetric("csa_collab_connection_closes_total", "code=\"too_large\"")).isGreaterThanOrEqualTo(1);
  }

  @Test
  void aMessageFloodIsCutOffByTheRateLimit() throws Exception {
    Room r = room();
    CollabClient c = new CollabClient(port, r.ws()).open(r.owner(), r.sheet(), null);
    c.awaitType("welcome");
    c.awaitSynced();
    // Harmless messages (state-vector requests), far over the burst allowance, as fast as possible.
    byte[] ask = Protocol.syncFrame(Protocol.SYNC_STEP1, new byte[] {0});
    int sent = 0;
    try {
      for (; sent < (int) Protocol.RATE_BURST * 3 && !c.closed.isDone(); sent++) c.send(ask);
    } catch (RuntimeException closedMidway) {
      // the server closed the socket while we were still sending
    }
    assertThat(c.awaitControl(m -> "error".equals(m.path("t").asText())).get("code").asText()).isEqualTo("RATE_LIMITED");
    assertThat(c.awaitClose()).isEqualTo(Protocol.RATE_LIMITED);
    assertThat(sent).isGreaterThan((int) Protocol.RATE_BURST);
    assertThat(waitForMetric("csa_collab_update_errors_total", "reason=\"rate_limited\"")).isGreaterThanOrEqualTo(1);
  }

  private double waitForMetric(String name, String label) throws InterruptedException {
    double v = 0;
    for (int i = 0; i < 50; i++) {
      v = Scrape.get("http://localhost:" + port).sum(name, label);
      if (v >= 1) break;
      Thread.sleep(100);
    }
    return v;
  }
}
