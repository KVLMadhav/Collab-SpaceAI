package com.collabspace;

import static com.collabspace.support.CollabClient.doc;
import static com.collabspace.support.CollabClient.text;
import static org.assertj.core.api.Assertions.assertThat;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.context.ConfigurableApplicationContext;

import com.collabspace.collab.Protocol;
import com.collabspace.support.Api;
import com.collabspace.support.CollabClient;
import com.collabspace.support.Containers;

/**
 * Day 6: stopping the API (SIGTERM from Docker, Compose or Cloud Run) while someone is typing and has the
 * notification stream open. Graceful shutdown is on, as in the container image.
 *
 * Expected: sockets get close code 1001 (the browser reconnects), the live edit reaches the REST copy (snapshots
 * are delayed for ten minutes here, so only the shutdown flush can put it there), the notification stream ends
 * instead of holding the shutdown, and the whole stop takes seconds, not the 30 s grace period.
 *
 * The application is started here, not through the shared test context, because the test stops it.
 */
class GracefulShutdownTest {
  private ConfigurableApplicationContext app;

  @AfterEach
  void stop() {
    if (app != null) app.close();
  }

  @Test
  void stoppingTheServerSavesLiveEditsAndEndsLiveConnectionsQuickly() throws Exception {
    // Command-line arguments: they take precedence over application.yml (default properties would not).
    app = new SpringApplicationBuilder(CollabSpaceApplication.class)
        .profiles("test")
        .run(
            "--server.port=0",
            "--server.shutdown=graceful",
            "--spring.lifecycle.timeout-per-shutdown-phase=30s",
            "--spring.datasource.url=" + Containers.JDBC_URL,
            "--spring.datasource.username=" + Containers.DB_USER,
            "--spring.datasource.password=" + Containers.DB_PASSWORD,
            "--spring.data.redis.url=" + Containers.REDIS_URL,
            "--csa.collab.snapshot-debounce-ms=600000",
            "--csa.collab.snapshot-max-wait-ms=600000");
    int port = Integer.parseInt(app.getEnvironment().getProperty("local.server.port"));
    String base = "http://localhost:" + port;

    Api owner = new Api(base);
    owner.email = "shutdown-" + UUID.randomUUID().toString().substring(0, 8) + "@example.com";
    assertThat(owner.post("/api/v1/auth/signup", Api.json("email", owner.email, "password", "correct horse battery", "displayName", "Owner")).status())
        .isEqualTo(201);
    String ws = owner.post("/api/v1/workspaces", Api.json("name", "Shutdown")).body().get("id").asText();
    String sheet = owner.post("/api/v1/workspaces/" + ws + "/sheets", Api.json("type", "RICH_TEXT", "title", "Typing at shutdown")).body().get("id").asText();
    String block = UUID.randomUUID().toString();
    String path = "/api/v1/workspaces/" + ws + "/sheets/" + sheet;
    assertThat(owner.put(path + "/content", Api.json("baseVersion", 1, "content", doc(block, "hello"))).status()).isEqualTo(200);

    // The notification stream: a request that never ends on its own.
    String cookie = String.join("; ", owner.cookies.entrySet().stream().map(e -> e.getKey() + "=" + e.getValue()).toList());
    HttpResponse<Stream<String>> sse = HttpClient.newHttpClient().send(
        HttpRequest.newBuilder(URI.create(base + "/api/v1/notifications/stream")).header("cookie", cookie).build(),
        HttpResponse.BodyHandlers.ofLines());
    assertThat(sse.statusCode()).isEqualTo(200);
    CompletableFuture<Long> sseEnded = CompletableFuture.supplyAsync(() -> sse.body().count());

    CollabClient client = new CollabClient(port, ws).open(owner, sheet, null);
    client.awaitType("welcome");
    client.awaitSynced();
    client.edit(doc(block, "typed just before the deploy"));
    // "saved" means the edit is in the durable update log; the REST copy still holds the old text.
    assertThat(client.awaitType("saved").get("n").asInt()).isEqualTo(1);
    assertThat(restCopy(sheet)).isEqualTo("hello|");

    long started = System.nanoTime();
    app.close();
    long tookMs = (System.nanoTime() - started) / 1_000_000;

    assertThat(client.awaitClose()).as("close code").isEqualTo(Protocol.GOING_AWAY);
    assertThat(sseEnded.get(5, TimeUnit.SECONDS)).as("lines received before the stream ended").isPositive();
    assertThat(restCopy(sheet)).isEqualTo("typed just before the deploy|");
    // Compose and Cloud Run kill the process when their grace period ends; this must finish well before that.
    assertThat(tookMs).as("shutdown time in ms").isLessThan(10_000);
  }

  /** Reads the REST copy straight from PostgreSQL (the application's pool is closed by then). */
  private static String restCopy(String sheetId) throws Exception {
    try (Connection c = DriverManager.getConnection(Containers.JDBC_URL, Containers.DB_USER, Containers.DB_PASSWORD);
        PreparedStatement st = c.prepareStatement("SELECT content::text FROM sheet_contents WHERE sheet_id = ?::uuid")) {
      st.setString(1, sheetId);
      try (ResultSet rs = st.executeQuery()) {
        assertThat(rs.next()).isTrue();
        return text(Api.MAPPER.readTree(rs.getString(1)));
      }
    }
  }
}
