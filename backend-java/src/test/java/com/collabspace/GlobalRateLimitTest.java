package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;
import org.springframework.test.context.TestPropertySource;

import com.collabspace.support.Api;
import com.collabspace.support.IntegrationTest;
import com.collabspace.support.Scrape;

/** Separate application context with a tiny general limit, to see the Redis-backed per-IP limiter trip. */
@TestPropertySource(properties = "csa.rate-limit-max=5")
class GlobalRateLimitTest extends IntegrationTest {

  @Test
  void theSixthRequestInAMinuteIs429AndHealthChecksAndMetricsAreExempt() {
    Api api = anon();
    // Without a configured proxy the header is ignored: a client cannot pick its own address.
    api.extraHeaders.put("x-forwarded-for", "203.0.113.7");
    for (int i = 0; i < 5; i++) {
      Api.Res r = api.get("/api/v1/auth/me");
      assertThat(r.status()).isEqualTo(401);
      assertThat(r.headers().firstValue("x-ratelimit-remaining")).hasValue(String.valueOf(4 - i));
    }
    Api.Res limited = api.get("/api/v1/auth/me");
    assertThat(limited.status()).isEqualTo(429);
    assertThat(limited.code()).isEqualTo("RATE_LIMITED");
    assertThat(Integer.parseInt(limited.headers().firstValue("retry-after").orElseThrow())).isBetween(1, 60);
    assertThat(api.get("/health/live").status()).isEqualTo(200);
    // Day 7: the metrics scrape is exempt too (it must keep working while clients are limited), and counts the 429.
    Scrape scrape = Scrape.get("http://localhost:" + port);
    assertThat(scrape.status).isEqualTo(200);
    assertThat(scrape.sum("csa_api_errors_total", "code=\"RATE_LIMITED\"")).isGreaterThanOrEqualTo(1);
    assertThat(redis.getExpire("rl:global:127.0.0.1")).isBetween(1L, 60L);
    assertThat(redis.hasKey("rl:global:203.0.113.7")).isFalse();
  }
}
