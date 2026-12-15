package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;
import org.springframework.test.context.TestPropertySource;

import com.collabspace.support.Api;
import com.collabspace.support.IntegrationTest;

/**
 * Day 6: the API behind a reverse proxy (nginx in docker-compose, Google's load balancer on GCP). Only the
 * configured proxy address is trusted. Here the test client connects from 127.0.0.1, which plays the proxy,
 * and sends the X-Forwarded-For header the proxy would add.
 *
 * Without this, every person behind the proxy shares one rate limit (the proxy's address), and with a
 * too-wide trust list anyone can pick their own address by sending the header themselves.
 */
@TestPropertySource(properties = {
    "csa.rate-limit-max=3",
    "server.forward-headers-strategy=native",
    // Same setting as docker-compose.yml and deploy/gcp: an exact list, not Tomcat's default of every private range.
    "server.tomcat.remoteip.internal-proxies=127\\.0\\.0\\.1"})
class ForwardedClientTest extends IntegrationTest {

  private Api from(String forwardedFor) {
    Api api = anon();
    api.extraHeaders.put("x-forwarded-for", forwardedFor);
    return api;
  }

  @Test
  void eachForwardedClientHasItsOwnLimit() {
    Api alice = from("203.0.113.7");
    Api bob = from("198.51.100.9");
    for (int i = 0; i < 3; i++) {
      assertThat(alice.get("/api/v1/auth/me").status()).isEqualTo(401);
    }
    assertThat(alice.get("/api/v1/auth/me").status()).isEqualTo(429);
    // Bob is behind the same proxy but is not affected by Alice's requests.
    Api.Res b = bob.get("/api/v1/auth/me");
    assertThat(b.status()).isEqualTo(401);
    assertThat(b.headers().firstValue("x-ratelimit-remaining")).hasValue("2");
    assertThat(redis.hasKey("rl:global:203.0.113.7")).isTrue();
    assertThat(redis.hasKey("rl:global:198.51.100.9")).isTrue();
    assertThat(redis.hasKey("rl:global:127.0.0.1")).isFalse();
  }

  @Test
  void anAddressTheClientPrependsIsIgnored() {
    // The client sent "X-Forwarded-For: 192.0.2.66"; the proxy appended the address it really saw.
    Api forger = from("192.0.2.66, 203.0.113.50");
    assertThat(forger.get("/api/v1/auth/me").status()).isEqualTo(401);
    assertThat(redis.hasKey("rl:global:203.0.113.50")).isTrue();
    assertThat(redis.hasKey("rl:global:192.0.2.66")).isFalse();

    // A private address that is not the configured proxy is not trusted either (Tomcat's default would trust it).
    Api viaPrivate = from("192.0.2.67, 10.1.2.3");
    assertThat(viaPrivate.get("/api/v1/auth/me").status()).isEqualTo(401);
    assertThat(redis.hasKey("rl:global:10.1.2.3")).isTrue();
    assertThat(redis.hasKey("rl:global:192.0.2.67")).isFalse();
  }

  @Test
  void sessionsAndAuditRecordTheRealClientAddress() {
    Api person = from("192.0.2.99, 203.0.113.80");
    String email = uniqueEmail("proxied");
    Api.Res r = person.post("/api/v1/auth/signup", Api.json("email", email, "password", "correct horse battery", "displayName", "Proxied"));
    assertThat(r.status()).isEqualTo(201);
    String userId = r.body().at("/user/id").asText();
    assertThat(db.queryForObject("SELECT host(ip) FROM sessions WHERE user_id = ?::uuid", String.class, userId)).isEqualTo("203.0.113.80");
    assertThat(db.queryForList("SELECT DISTINCT host(ip) FROM audit_events WHERE actor_user_id = ?::uuid AND ip IS NOT NULL", String.class, userId))
        .containsExactly("203.0.113.80");
  }
}
