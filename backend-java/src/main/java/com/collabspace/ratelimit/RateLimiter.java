package com.collabspace.ratelimit;

import java.util.List;

import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.stereotype.Component;

/**
 * Fixed-window counter in Redis, shared by every API instance (port of hitRateLimit in
 * apps/api/src/lib/redis.ts: INCR + EXPIRE NX + TTL). Done in one Lua script so it is atomic.
 */
@Component
public class RateLimiter {
  @SuppressWarnings({"rawtypes", "unchecked"})
  private static final DefaultRedisScript<List> SCRIPT = new DefaultRedisScript<>(
      """
      local c = redis.call('INCR', KEYS[1])
      local t = redis.call('TTL', KEYS[1])
      if t < 0 then
        redis.call('EXPIRE', KEYS[1], ARGV[1])
        t = tonumber(ARGV[1])
      end
      return {c, t}
      """, List.class);

  private final StringRedisTemplate redis;

  public RateLimiter(StringRedisTemplate redis) {
    this.redis = redis;
  }

  public record Result(boolean allowed, long count, long retryAfterSeconds) {}

  @SuppressWarnings("unchecked")
  public Result hit(String key, int max, int windowSeconds) {
    List<Long> r = redis.execute(SCRIPT, List.of(key), String.valueOf(windowSeconds));
    long count = r.get(0);
    long ttl = r.get(1);
    return new Result(count <= max, count, ttl > 0 ? ttl : windowSeconds);
  }
}
