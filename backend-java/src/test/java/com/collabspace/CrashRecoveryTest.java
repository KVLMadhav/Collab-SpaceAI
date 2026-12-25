package com.collabspace;

import static com.collabspace.support.CollabClient.doc;
import static com.collabspace.support.CollabClient.text;
import static org.assertj.core.api.Assertions.assertThat;

import java.net.ServerSocket;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import com.collabspace.support.Api;
import com.collabspace.support.CollabClient;
import com.collabspace.support.Containers;
import com.fasterxml.jackson.databind.JsonNode;

/**
 * Day 7 crash recovery: the API runs as a separate JVM and is killed with SIGKILL (no shutdown hooks, no flush)
 * while two people are typing in the same document. After a restart, every edit the server had acknowledged as
 * "saved" must be in the document. Edits sent after the last acknowledgement may be lost; the browser still holds
 * them and resends them when it reconnects (that part is the web client's job and is not exercised here).
 */
class CrashRecoveryTest {
  private static final int ROUNDS = 10;
  private static final int EDITS_PER_ROUND = 12;
  private Process api;

  @AfterEach
  void stop() throws Exception {
    if (api != null && api.isAlive()) {
      api.destroyForcibly();
      api.waitFor(20, TimeUnit.SECONDS);
    }
  }

  @Test
  void everyAcknowledgedEditSurvivesSigkillAcrossRepeatedCrashes() throws Exception {
    int port = freePort();
    String base = "http://localhost:" + port;
    api = launch(port, 0);

    Api owner = new Api(base);
    owner.email = "crash-" + UUID.randomUUID().toString().substring(0, 8) + "@example.com";
    assertThat(owner.post("/api/v1/auth/signup", Api.json("email", owner.email, "password", "correct horse battery", "displayName", "Ada")).status())
        .isEqualTo(201);
    Api editor = new Api(base);
    editor.email = "crash-ed-" + UUID.randomUUID().toString().substring(0, 8) + "@example.com";
    assertThat(editor.post("/api/v1/auth/signup", Api.json("email", editor.email, "password", "correct horse battery", "displayName", "Bo")).status())
        .isEqualTo(201);
    String ws = owner.post("/api/v1/workspaces", Api.json("name", "Crash")).body().get("id").asText();
    assertThat(owner.post("/api/v1/workspaces/" + ws + "/members", Api.json("email", editor.email, "role", "EDITOR")).status()).isEqualTo(201);
    String sheet = owner.post("/api/v1/workspaces/" + ws + "/sheets", Api.json("type", "RICH_TEXT", "title", "Crash notes")).body().get("id").asText();
    String block = UUID.randomUUID().toString();
    assertThat(owner.put("/api/v1/workspaces/" + ws + "/sheets/" + sheet + "/content", Api.json("baseVersion", 1, "content", doc(block, "start")))
        .status()).isEqualTo(200);

    List<String> acknowledged = new ArrayList<>();
    for (int round = 1; round <= ROUNDS; round++) {
      final int roundNo = round;
      CollabClient a = new CollabClient(port, ws).open(owner, sheet, null);
      CollabClient b = new CollabClient(port, ws).open(editor, sheet, null);
      for (CollabClient c : List.of(a, b)) {
        c.awaitType("welcome");
        c.awaitSynced();
      }
      // "saved" n counts every update a connection sent, the sync handshake included: edit i is n = base + i.
      int baseA = a.docUpdatesSent.get();
      int baseB = b.docUpdatesSent.get();
      // Both type at the end of the paragraph, interleaved, a few ms apart, while the API is killed partway
      // through; each edit appends a marker unique to its author. Edits sent after the kill fail and are ignored.
      Thread typist = new Thread(() -> {
        try {
          for (int i = 1; i <= EDITS_PER_ROUND; i++) {
            String ma = "[r" + roundNo + "a" + i + "]";
            String mb = "[r" + roundNo + "b" + i + "]";
            a.editParagraph(block, x -> x + ma);
            b.editParagraph(block, x -> x + mb);
            Thread.sleep(15);
          }
        } catch (Throwable ignored) {
          // the socket died with the API
        }
      }, "crash-typist");
      typist.start();
      // Kill once each side has a few edits acknowledged, while later ones are still being typed.
      int ackA = awaitSavedAtLeast(a, baseA + 3);
      int ackB = awaitSavedAtLeast(b, baseB + 3);
      long pid = api.pid();
      api.destroyForcibly(); // SIGKILL on Linux and macOS
      assertThat(api.waitFor(20, TimeUnit.SECONDS)).as("killed API exited").isTrue();
      typist.join(10_000);
      ackA = Math.max(ackA, drainSaved(a));
      ackB = Math.max(ackB, drainSaved(b));
      ackA -= baseA;
      ackB -= baseB;
      for (int i = 1; i <= ackA; i++) acknowledged.add("[r" + round + "a" + i + "]");
      for (int i = 1; i <= ackB; i++) acknowledged.add("[r" + round + "b" + i + "]");
      System.out.printf("round %d: killed pid %d after acks a=%d b=%d (of %d each)%n", round, pid, ackA, ackB, EDITS_PER_ROUND);

      api = launch(port, round);
      CollabClient check = new CollabClient(port, ws).open(owner, sheet, null);
      check.awaitType("welcome");
      check.awaitSynced();
      String after = text(check.content());
      for (String marker : acknowledged) assertThat(after).as("acknowledged edit %s after crash %d", marker, round).contains(marker);
      check.socket.sendClose(1000, "checked").join();
    }
    assertThat(acknowledged).hasSizeGreaterThanOrEqualTo(2 * ROUNDS);
  }

  /** The highest "saved" n seen, waiting until it is at least {@code min}. */
  private static int awaitSavedAtLeast(CollabClient c, int min) throws InterruptedException {
    JsonNode m = c.awaitControl(x -> "saved".equals(x.path("t").asText()) && x.path("n").asInt() >= min);
    return Math.max(m.get("n").asInt(), drainSaved(c));
  }

  /** The highest "saved" n already received (no waiting). */
  private static int drainSaved(CollabClient c) {
    int best = 0;
    JsonNode m;
    while ((m = c.control.poll()) != null) {
      if ("saved".equals(m.path("t").asText())) best = Math.max(best, m.path("n").asInt());
    }
    return best;
  }

  private static int freePort() throws Exception {
    try (ServerSocket s = new ServerSocket(0)) {
      s.setReuseAddress(true);
      return s.getLocalPort();
    }
  }

  /** Starts the API in its own JVM, the way the container does, and waits until it is ready. */
  private static Process launch(int port, int round) throws Exception {
    String java = ProcessHandle.current().info().command().orElse(System.getProperty("java.home") + "/bin/java");
    String cp = System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"));
    Path log = Files.createDirectories(Path.of("target", "crash-recovery")).resolve("api-" + round + ".log");
    ProcessBuilder pb = new ProcessBuilder(java, "-Xmx512m", "-cp", cp, CollabSpaceApplication.class.getName(),
        "--spring.profiles.active=test",
        "--server.port=" + port,
        "--spring.datasource.url=" + Containers.JDBC_URL,
        "--spring.datasource.username=" + Containers.DB_USER,
        "--spring.datasource.password=" + Containers.DB_PASSWORD,
        "--spring.data.redis.url=" + Containers.REDIS_URL,
        // No head snapshots during the test: after the crash, only the durable update log can hold the edits.
        "--csa.collab.snapshot-debounce-ms=600000",
        "--csa.collab.snapshot-max-wait-ms=600000")
        .redirectErrorStream(true)
        .redirectOutput(log.toFile());
    Process p = pb.start();
    Api probe = new Api("http://localhost:" + port);
    long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(120);
    while (System.nanoTime() < deadline) {
      if (!p.isAlive()) throw new AssertionError("API exited during startup, see " + log);
      try {
        if (probe.get("/health/ready").status() == 200) return p;
      } catch (RuntimeException | AssertionError notYet) {
        // not listening yet
      }
      Thread.sleep(250);
    }
    p.destroyForcibly();
    throw new AssertionError("API not ready in 120 s, see " + log);
  }
}
