package com.collabspace.health;

import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

/** Port of health/routes.ts. Both endpoints are exempt from the rate limiter (see EdgeFilter). */
@RestController
public class HealthController {
  private final JdbcTemplate db;
  private final StringRedisTemplate redis;

  public HealthController(JdbcTemplate db, StringRedisTemplate redis) {
    this.db = db;
    this.redis = redis;
  }

  /** Liveness: the process is up. Never touches dependencies. */
  @GetMapping("/health/live")
  public Map<String, String> live() {
    return Map.of("status", "ok");
  }

  /** Readiness: dependencies answer within 2 s, otherwise 503 so a load balancer stops sending traffic. */
  @GetMapping("/health/ready")
  public ResponseEntity<Map<String, Object>> ready() {
    String database = check(() -> db.queryForObject("SELECT 1", Integer.class));
    String cache = check(() -> redis.execute((org.springframework.data.redis.core.RedisCallback<String>) c -> c.ping()));
    boolean ok = database.equals("ok") && cache.equals("ok");
    return ResponseEntity.status(ok ? 200 : 503)
        .body(Map.of("status", ok ? "ok" : "degraded", "checks", Map.of("database", database, "redis", cache)));
  }

  private static String check(Supplier<?> fn) {
    try {
      CompletableFuture.supplyAsync(fn).get(2, TimeUnit.SECONDS);
      return "ok";
    } catch (Exception e) {
      return "unavailable";
    }
  }
}
