package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;

import org.junit.jupiter.api.Test;

import com.collabspace.support.Api;
import com.collabspace.support.IntegrationTest;

class MigrationAndHealthTest extends IntegrationTest {

  @Test
  void flywayAppliesEveryMigration() {
    List<String> applied = db.queryForList(
        "SELECT script FROM flyway_schema_history WHERE success ORDER BY installed_rank", String.class);
    assertThat(applied).containsExactly("0001_foundation.sql", "0002_sheet_content_history.sql", "0003_collaboration.sql",
        "0004_discussion_notifications.sql", "0005_ai_index.sql", "0006_embedding_dimension.sql", "0007_account_deletion.sql");
    assertThat(db.queryForObject("SELECT count(*)::int FROM pg_proc WHERE proname = 'content_checksum'", Integer.class)).isEqualTo(1);
  }

  @Test
  void liveAndReadyAnswerAndAreNotRateLimited() {
    Api api = anon();
    Api.Res live = api.get("/health/live");
    assertThat(live.status()).isEqualTo(200);
    assertThat(live.body().get("status").asText()).isEqualTo("ok");
    Api.Res ready = api.get("/health/ready");
    assertThat(ready.status()).isEqualTo(200);
    assertThat(ready.body().at("/checks/database").asText()).isEqualTo("ok");
    assertThat(ready.body().at("/checks/redis").asText()).isEqualTo("ok");
    assertThat(live.headers().firstValue("x-ratelimit-limit")).isEmpty();
  }

  @Test
  void unknownRouteGetsTheStandardErrorShapeAndACorrelationId() {
    Api api = anon();
    api.extraHeaders.put("x-request-id", "trace-abc-12345");
    Api.Res r = api.get("/api/v1/nope");
    assertThat(r.status()).isEqualTo(404);
    assertThat(r.code()).isEqualTo("NOT_FOUND");
    assertThat(r.body().at("/error/message").asText()).isEqualTo("Route not found");
    assertThat(r.body().at("/error/requestId").asText()).isEqualTo("trace-abc-12345");
    assertThat(r.headers().firstValue("x-request-id")).hasValue("trace-abc-12345");

    api.extraHeaders.put("x-request-id", "bad id!");
    Api.Res minted = api.get("/api/v1/nope");
    assertThat(minted.headers().firstValue("x-request-id").orElseThrow()).isNotEqualTo("bad id!").hasSize(36);
    assertThat(minted.headers().firstValue("x-content-type-options")).hasValue("nosniff");
  }

  @Test
  void errorsAreJsonEvenWhenTheClientOnlyAcceptsAnEventStream() {
    Api api = anon();
    api.extraHeaders.put("accept", "text/event-stream");
    Api.Res missing = api.get("/api/v1/nope/stream");
    assertThat(missing.status()).isEqualTo(404);
    assertThat(missing.code()).isEqualTo("NOT_FOUND");
    // The live stream exists since Day 4; without a session it must refuse with a JSON 401, not an SSE frame.
    Api.Res r = api.get("/api/v1/notifications/stream");
    assertThat(r.status()).isEqualTo(401);
    assertThat(r.code()).isEqualTo("UNAUTHENTICATED");
    assertThat(r.headers().firstValue("content-type").orElse("")).startsWith("application/json");
  }

  @Test
  void oversizedBodiesAndWrongContentTypesAreRejected() {
    Api.Res big = anon().sendRaw("POST", "/api/v1/auth/login", "application/json", "{\"email\":\"" + "a".repeat(1_100_000) + "\"}");
    assertThat(big.status()).isEqualTo(413);
    Api.Res form = anon().sendRaw("POST", "/api/v1/auth/login", "text/plain", "hello");
    assertThat(form.status()).isEqualTo(415);
    assertThat(form.body().at("/error/requestId").asText()).isNotEmpty();
  }
}
