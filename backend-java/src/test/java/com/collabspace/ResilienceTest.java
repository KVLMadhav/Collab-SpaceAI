package com.collabspace;

import static com.collabspace.support.CollabClient.doc;
import static com.collabspace.support.CollabClient.text;
import static org.assertj.core.api.Assertions.assertThat;

import java.net.URI;
import java.time.Duration;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInstance;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.context.ConfigurableApplicationContext;

import com.collabspace.support.Api;
import com.collabspace.support.CollabClient;
import com.collabspace.support.Containers;
import com.collabspace.support.FaultProxy;
import com.collabspace.support.Scrape;
import com.fasterxml.jackson.databind.JsonNode;

/**
 * Day 7 fault injection. The application reaches PostgreSQL and Redis through {@link FaultProxy}, which can drop
 * every connection and refuse new ones (an outage), then accept again (recovery).
 *
 * Expected while a dependency is down: the process stays up (liveness 200), readiness is 503 and names the
 * dependency, REST answers a retryable 503 instead of a 500 or a hang, live edits are held and NOT acknowledged
 * as saved, and the metrics show it. After recovery, held edits are saved and acknowledged without any client
 * action, and REST works again.
 */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class ResilienceTest {
  private FaultProxy pg;
  private FaultProxy redis;
  private ConfigurableApplicationContext app;
  private int port;
  private String base;

  @BeforeAll
  void start() throws Exception {
    Matcher j = Pattern.compile("^jdbc:postgresql://([^:/]+):(\\d+)(/.*)$").matcher(Containers.JDBC_URL);
    assertThat(j.matches()).as("JDBC URL shape " + Containers.JDBC_URL).isTrue();
    URI r = URI.create(Containers.REDIS_URL);
    pg = new FaultProxy(j.group(1), Integer.parseInt(j.group(2)));
    redis = new FaultProxy(r.getHost(), r.getPort());
    String redisPath = r.getPath() == null ? "" : r.getPath();
    app = new SpringApplicationBuilder(CollabSpaceApplication.class)
        .profiles("test")
        .run(
            "--server.port=0",
            "--spring.datasource.url=jdbc:postgresql://127.0.0.1:" + pg.port() + j.group(3),
            "--spring.datasource.username=" + Containers.DB_USER,
            "--spring.datasource.password=" + Containers.DB_PASSWORD,
            "--spring.datasource.hikari.connection-timeout=1500",
            "--spring.data.redis.url=redis://127.0.0.1:" + redis.port() + redisPath,
            "--spring.data.redis.timeout=1s",
            // Session re-checks would close sockets during the database outage; this test is about the edits.
            "--csa.collab.auth-recheck-ms=600000",
            "--csa.collab.snapshot-debounce-ms=200",
            "--csa.collab.snapshot-max-wait-ms=1000");
    port = Integer.parseInt(app.getEnvironment().getProperty("local.server.port"));
    base = "http://localhost:" + port;
  }

  @AfterAll
  void stop() throws Exception {
    if (pg != null) pg.restore();
    if (redis != null) redis.restore();
    if (app != null) app.close();
    if (pg != null) pg.close();
    if (redis != null) redis.close();
  }

  private Api signup(String prefix) {
    Api api = new Api(base);
    api.email = prefix + "-" + UUID.randomUUID().toString().substring(0, 8) + "@example.com";
    Api.Res res = api.post("/api/v1/auth/signup", Api.json("email", api.email, "password", "correct horse battery", "displayName", prefix));
    assertThat(res.status()).as(res.toString()).isEqualTo(201);
    return api;
  }

  @Test
  void databaseOutageHoldsLiveEditsUnsavedThenSavesThemOnRecovery() throws Exception {
    Api owner = signup("pg-outage");
    String ws = owner.post("/api/v1/workspaces", Api.json("name", "Outage")).body().get("id").asText();
    String sheet = owner.post("/api/v1/workspaces/" + ws + "/sheets", Api.json("type", "RICH_TEXT", "title", "Kept")).body().get("id").asText();
    String path = "/api/v1/workspaces/" + ws + "/sheets/" + sheet;
    String block = UUID.randomUUID().toString();
    assertThat(owner.put(path + "/content", Api.json("baseVersion", 1, "content", doc(block, "before"))).status()).isEqualTo(200);

    CollabClient live = new CollabClient(port, ws).open(owner, sheet, null);
    live.awaitType("welcome");
    live.awaitSynced();
    live.edit(doc(block, "first edit"));
    assertThat(live.awaitType("saved").get("n").asInt()).isEqualTo(1);
    double failuresBefore = Scrape.get(base).sum("csa_collab_persist_failures_total");

    pg.cut();
    try {
      assertThat(new Api(base).get("/health/live").status()).isEqualTo(200);
      Api.Res ready = new Api(base).get("/health/ready");
      assertThat(ready.status()).isEqualTo(503);
      assertThat(ready.body().at("/checks/database").asText()).isEqualTo("unavailable");
      assertThat(ready.body().at("/checks/redis").asText()).isEqualTo("ok");

      Api.Res read = owner.get(path + "/content");
      assertThat(read.status()).as(read.toString()).isEqualTo(503);
      assertThat(read.code()).isEqualTo("SERVICE_UNAVAILABLE");
      assertThat(read.raw()).doesNotContain("postgres", "jdbc", "Exception");

      // The live edit reaches the other side of the socket but is not acknowledged as saved: the browser keeps it.
      live.edit(doc(block, "typed during the outage"));
      JsonNode early = live.control.poll(3, TimeUnit.SECONDS);
      assertThat(early == null ? "" : early.path("t").asText()).isNotEqualTo("saved");
      assertThat(waitUntil(Duration.ofSeconds(20), () -> Scrape.get(base).sum("csa_collab_persist_failures_total") > failuresBefore))
          .as("persist failures counted").isTrue();
      Scrape during = Scrape.get(base);
      assertThat(during.sum("csa_collab_persist_lag_seconds")).isGreaterThan(0);
      assertThat(during.sum("csa_api_errors_total", "code=\"SERVICE_UNAVAILABLE\"")).isGreaterThanOrEqualTo(1);
    } finally {
      pg.restore();
    }

    // Recovery: the held edit is written and acknowledged with no client action.
    JsonNode saved = live.awaitControl(m -> "saved".equals(m.path("t").asText()) && m.path("n").asInt() >= 2);
    assertThat(saved.get("n").asInt()).isGreaterThanOrEqualTo(2);
    assertThat(waitUntil(Duration.ofSeconds(30), () -> {
      Api.Res r = owner.get(path + "/content");
      return r.status() == 200 && text(r.body().get("content")).equals("typed during the outage|");
    })).as("REST copy catches up").isTrue();
    assertThat(waitUntil(Duration.ofSeconds(15), () -> new Api(base).get("/health/ready").status() == 200)).isTrue();
    assertThat(waitUntil(Duration.ofSeconds(15), () -> Scrape.get(base).sum("csa_collab_persist_lag_seconds") == 0)).isTrue();
    live.socket.sendClose(1000, "done").join();
  }

  @Test
  void redisOutageGivesRetryable503sKeepsTheProcessAndMetricsUpThenRecovers() throws Exception {
    Api owner = signup("redis-outage");
    assertThat(owner.get("/api/v1/auth/me").status()).isEqualTo(200);

    redis.cut();
    try {
      Api.Res me = owner.get("/api/v1/auth/me");
      assertThat(me.status()).as(me.toString()).isEqualTo(503);
      assertThat(me.code()).isEqualTo("SERVICE_UNAVAILABLE");
      assertThat(me.raw()).doesNotContain("redis", "Lettuce", "Exception");
      assertThat(new Api(base).get("/health/live").status()).isEqualTo(200);
      Api.Res ready = new Api(base).get("/health/ready");
      assertThat(ready.status()).isEqualTo(503);
      assertThat(ready.body().at("/checks/redis").asText()).isEqualTo("unavailable");
      assertThat(ready.body().at("/checks/database").asText()).isEqualTo("ok");
      // Metrics skip the rate limiter, so operators can still see what is happening.
      Scrape during = Scrape.get(base);
      assertThat(during.status).isEqualTo(200);
      assertThat(during.sum("csa_api_errors_total", "code=\"SERVICE_UNAVAILABLE\"")).isGreaterThanOrEqualTo(1);
    } finally {
      redis.restore();
    }

    assertThat(waitUntil(Duration.ofSeconds(60), () -> owner.get("/api/v1/auth/me").status() == 200)).as("REST recovers").isTrue();
    assertThat(waitUntil(Duration.ofSeconds(15), () -> new Api(base).get("/health/ready").status() == 200)).isTrue();
  }

  private static boolean waitUntil(Duration max, BooleanSupplier ok) throws InterruptedException {
    long deadline = System.nanoTime() + max.toNanos();
    while (System.nanoTime() < deadline) {
      if (ok.getAsBoolean()) return true;
      Thread.sleep(200);
    }
    return ok.getAsBoolean();
  }
}
