package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.context.ConfigurableApplicationContext;

import com.collabspace.support.Api;
import com.collabspace.support.CollabClient;
import com.collabspace.support.Containers;
import com.fasterxml.jackson.databind.JsonNode;

/**
 * A member with a modified browser tries to appear as somebody else, or to move or remove somebody else's cursor.
 * Two servers run, because the rule must hold when victim and attacker are connected to different ones.
 */
class AwarenessSpoofingTest {
  private static final long ANN = 1001;
  private static final long BEN = 2002;
  private static final long LAST = 3003;

  private final List<ConfigurableApplicationContext> apps = new ArrayList<>();

  @AfterEach
  void stop() {
    for (ConfigurableApplicationContext a : apps) a.close();
  }

  private int start() {
    ConfigurableApplicationContext app = new SpringApplicationBuilder(CollabSpaceApplication.class).profiles("test").run(
        "--server.port=0",
        "--spring.datasource.url=" + Containers.JDBC_URL,
        "--spring.datasource.username=" + Containers.DB_USER,
        "--spring.datasource.password=" + Containers.DB_PASSWORD,
        "--spring.data.redis.url=" + Containers.REDIS_URL);
    apps.add(app);
    return Integer.parseInt(app.getEnvironment().getProperty("local.server.port"));
  }

  private static Api signup(int port, String name) {
    Api api = new Api("http://localhost:" + port);
    api.email = name.toLowerCase() + "-" + UUID.randomUUID().toString().substring(0, 8) + "@example.com";
    Api.Res r = api.post("/api/v1/auth/signup", Api.json("email", api.email, "password", "correct horse battery", "displayName", name));
    assertThat(r.status()).isEqualTo(201);
    api.userId = r.body().at("/user/id").asText();
    return api;
  }

  private static String cursor(String field, String fakeUserId, String fakeName) {
    return Api.json("user", Api.json("id", fakeUserId, "name", fakeName, "color", "#000000"), "email", "leak@example.com",
        "cursor", Api.json("field", field)).toString();
  }

  private static CollabClient join(int port, String ws, Api who, String sheet) throws Exception {
    CollabClient c = new CollabClient(port, ws).open(who, sheet, null);
    c.awaitType("welcome");
    c.awaitSynced();
    return c;
  }

  @Test
  void aMemberCannotPretendToBeSomeoneElseOrTouchTheirCursor() throws Exception {
    int p1 = start();
    int p2 = start();
    Api ann = signup(p1, "Ann");
    Api ben = signup(p1, "Ben");
    String ws = ann.post("/api/v1/workspaces", Api.json("name", "Cursors")).body().get("id").asText();
    assertThat(ann.post("/api/v1/workspaces/" + ws + "/members", Api.json("email", ben.email, "role", "EDITOR")).status()).isEqualTo(201);
    String sheet = ann.post("/api/v1/workspaces/" + ws + "/sheets", Api.json("type", "RICH_TEXT", "title", "S")).body().get("id").asText();

    CollabClient annTab = join(p1, ws, ann, sheet);
    CollabClient benSameServer = join(p1, ws, ben, sheet);
    CollabClient benOtherServer = join(p2, ws, ben, sheet);

    // Ann's cursor is visible on both servers, under her own name.
    annTab.sendAwareness(ANN, 1, cursor("title", ann.userId, "Ann"));
    for (CollabClient c : List.of(benSameServer, benOtherServer)) {
      assertThat(c.awaitAwareness(ANN, s -> true).at("/user/name").asText()).isEqualTo("Ann");
    }

    // Ben sends Ann's id and name with his own client id: everyone sees Ben, and nothing extra he put in.
    benSameServer.sendAwareness(BEN, 1, cursor("title", ann.userId, "Ann"));
    JsonNode shown = annTab.awaitAwareness(BEN, s -> true);
    assertThat(shown.at("/user/name").asText()).isEqualTo("Ben");
    assertThat(shown.at("/user/id").asText()).isEqualTo(ben.userId);
    assertThat(shown.fieldNames()).toIterable().containsExactlyInAnyOrder("user", "cursor", "focus");
    assertThat(shown.toString()).doesNotContain("@example.com");

    // Ben speaks for Ann's client id, from her server and from the other one: move her cursor, then remove it.
    long clock = 10;
    for (CollabClient attacker : List.of(benSameServer, benOtherServer)) {
      attacker.sendAwareness(ANN, clock++, cursor("moved", ann.userId, "Ann"));
      attacker.sendAwareness(ANN, clock++, "null");
      // A legitimate message sent afterwards arrives, so the refused ones have been handled.
      long own = LAST + clock;
      attacker.sendAwareness(own, 1, cursor("title", ben.userId, "Ben"));
      for (CollabClient c : List.of(annTab, benSameServer, benOtherServer)) {
        if (c != attacker) c.awaitAwareness(own, s -> true);
      }
    }
    // What anybody sees, including someone who joins now, is still Ann at her own place.
    for (CollabClient c : List.of(benSameServer, benOtherServer, join(p1, ws, ben, sheet), join(p2, ws, ben, sheet))) {
      JsonNode s = c.awaitAwareness(ANN, x -> true);
      assertThat(s.at("/user/id").asText()).isEqualTo(ann.userId);
      assertThat(s.at("/cursor/field").asText()).isEqualTo("title");
    }
  }
}
