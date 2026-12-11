package com.collabspace.support;

import java.util.UUID;

import org.junit.jupiter.api.BeforeEach;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.ActiveProfiles;

import com.fasterxml.jackson.databind.JsonNode;

/** Boots the real application on a random port against real PostgreSQL and Redis. */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
public abstract class IntegrationTest {
  @LocalServerPort
  protected int port;
  @Autowired
  protected JdbcTemplate db;
  @Autowired
  protected StringRedisTemplate redis;

  @DynamicPropertySource
  static void props(DynamicPropertyRegistry r) {
    r.add("spring.datasource.url", () -> Containers.JDBC_URL);
    r.add("spring.datasource.username", () -> Containers.DB_USER);
    r.add("spring.datasource.password", () -> Containers.DB_PASSWORD);
    r.add("spring.data.redis.url", () -> Containers.REDIS_URL);
  }

  @BeforeEach
  void resetRateLimits() {
    redis.execute((org.springframework.data.redis.core.RedisCallback<Object>) c -> {
      c.serverCommands().flushDb();
      return null;
    });
  }

  protected Api anon() {
    return new Api("http://localhost:" + port);
  }

  protected static String uniqueEmail(String prefix) {
    return prefix + "-" + UUID.randomUUID().toString().substring(0, 8) + "@example.com";
  }

  /** Sign up a fresh user; the returned client carries their session cookies. */
  protected Api signup(String prefix) {
    Api api = anon();
    String email = uniqueEmail(prefix);
    Api.Res r = api.post("/api/v1/auth/signup", Api.json("email", email, "password", "correct horse battery", "displayName", prefix));
    if (r.status() != 201) throw new AssertionError("signup failed: " + r);
    api.email = email;
    api.userId = r.body().at("/user/id").asText();
    return api;
  }

  protected String createWorkspace(Api owner, String name) {
    Api.Res r = owner.post("/api/v1/workspaces", Api.json("name", name));
    if (r.status() != 201) throw new AssertionError("create workspace failed: " + r);
    return r.body().get("id").asText();
  }

  protected void addMember(Api owner, String workspaceId, Api member, String role) {
    Api.Res r = owner.post("/api/v1/workspaces/" + workspaceId + "/members", Api.json("email", member.email, "role", role));
    if (r.status() != 201) throw new AssertionError("add member failed: " + r);
  }

  protected JsonNode createSheet(Api api, String workspaceId, String type, String title) {
    Api.Res r = api.post("/api/v1/workspaces/" + workspaceId + "/sheets", Api.json("type", type, "title", title));
    if (r.status() != 201) throw new AssertionError("create sheet failed: " + r);
    return r.body();
  }
}
