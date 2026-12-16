package com.collabspace;

import static com.collabspace.support.CollabClient.doc;
import static com.collabspace.support.CollabClient.text;
import static org.assertj.core.api.Assertions.assertThat;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.function.BooleanSupplier;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.context.ConfigurableApplicationContext;

import com.collabspace.support.Api;
import com.collabspace.support.CollabClient;
import com.collabspace.support.Containers;

/**
 * Day 7 scale-out: two API instances share PostgreSQL and Redis, as behind a load balancer. Two people edit the
 * same document, each connected to a different instance; edits relay through Redis pub/sub, both replicas
 * converge, and the stored document equals them.
 */
class MultiInstanceTest {
  private final List<ConfigurableApplicationContext> apps = new ArrayList<>();

  @AfterEach
  void stop() {
    for (ConfigurableApplicationContext a : apps) a.close();
  }

  private int start() {
    ConfigurableApplicationContext app = new SpringApplicationBuilder(CollabSpaceApplication.class)
        .profiles("test")
        .run(
            "--server.port=0",
            "--spring.datasource.url=" + Containers.JDBC_URL,
            "--spring.datasource.username=" + Containers.DB_USER,
            "--spring.datasource.password=" + Containers.DB_PASSWORD,
            "--spring.data.redis.url=" + Containers.REDIS_URL,
            "--csa.collab.snapshot-debounce-ms=200",
            "--csa.collab.snapshot-max-wait-ms=1000");
    apps.add(app);
    return Integer.parseInt(app.getEnvironment().getProperty("local.server.port"));
  }

  @Test
  void editsOnTwoInstancesRelayThroughRedisAndConverge() throws Exception {
    int p1 = start();
    int p2 = start();
    Api owner = new Api("http://localhost:" + p1);
    owner.email = "multi-" + UUID.randomUUID().toString().substring(0, 8) + "@example.com";
    assertThat(owner.post("/api/v1/auth/signup", Api.json("email", owner.email, "password", "correct horse battery", "displayName", "Ada")).status())
        .isEqualTo(201);
    // The same session works on the other instance (shared database, same signing secret).
    Api ownerOn2 = new Api("http://localhost:" + p2);
    ownerOn2.cookies.putAll(owner.cookies);
    Api editor = new Api("http://localhost:" + p2);
    editor.email = "multi-ed-" + UUID.randomUUID().toString().substring(0, 8) + "@example.com";
    assertThat(editor.post("/api/v1/auth/signup", Api.json("email", editor.email, "password", "correct horse battery", "displayName", "Bo")).status())
        .isEqualTo(201);
    String ws = owner.post("/api/v1/workspaces", Api.json("name", "Two instances")).body().get("id").asText();
    assertThat(ownerOn2.get("/api/v1/workspaces/" + ws).status()).isEqualTo(200);
    assertThat(owner.post("/api/v1/workspaces/" + ws + "/members", Api.json("email", editor.email, "role", "EDITOR")).status()).isEqualTo(201);
    String sheet = owner.post("/api/v1/workspaces/" + ws + "/sheets", Api.json("type", "RICH_TEXT", "title", "Shared")).body().get("id").asText();
    String block = UUID.randomUUID().toString();
    String path = "/api/v1/workspaces/" + ws + "/sheets/" + sheet;
    assertThat(owner.put(path + "/content", Api.json("baseVersion", 1, "content", doc(block, "start"))).status()).isEqualTo(200);

    CollabClient a = new CollabClient(p1, ws).open(owner, sheet, null);
    CollabClient b = new CollabClient(p2, ws).open(editor, sheet, null);
    for (CollabClient c : List.of(a, b)) {
      c.awaitType("welcome");
      c.awaitSynced();
    }
    for (int i = 1; i <= 10; i++) {
      String ma = "[a" + i + "]";
      String mb = "[b" + i + "]";
      a.editParagraph(block, s -> s + ma);
      b.editParagraph(block, s -> s + mb);
    }
    assertThat(waitUntil(() -> {
      String ta = text(a.content());
      String tb = text(b.content());
      return ta.equals(tb) && ta.contains("[a10]") && ta.contains("[b10]");
    })).as("both replicas converge: %s / %s", text(a.content()), text(b.content())).isTrue();
    String converged = text(a.content());
    for (int i = 1; i <= 10; i++) assertThat(converged).contains("[a" + i + "]", "[b" + i + "]");
    assertThat(waitUntil(() -> {
      Api.Res r = owner.get(path + "/content");
      return r.status() == 200 && text(r.body().get("content")).equals(converged);
    })).as("stored document equals the replicas").isTrue();
    a.socket.sendClose(1000, "done").join();
    b.socket.sendClose(1000, "done").join();
  }

  private static boolean waitUntil(BooleanSupplier ok) throws InterruptedException {
    long deadline = System.nanoTime() + 20_000_000_000L;
    while (System.nanoTime() < deadline) {
      if (ok.getAsBoolean()) return true;
      Thread.sleep(100);
    }
    return ok.getAsBoolean();
  }
}
