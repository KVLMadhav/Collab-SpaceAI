package com.collabspace.observability;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;

import com.collabspace.common.ApiException;

import io.micrometer.prometheusmetrics.PrometheusConfig;
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry;

/** Day 7: who may read /metrics. Everyone else gets the same 404 as an unknown route. */
class MetricsControllerTest {
  private final PrometheusMeterRegistry registry = new PrometheusMeterRegistry(PrometheusConfig.DEFAULT);

  private static MockHttpServletRequest from(String address, String authorization) {
    MockHttpServletRequest r = new MockHttpServletRequest("GET", "/metrics");
    r.setRemoteAddr(address);
    if (authorization != null) r.addHeader("Authorization", authorization);
    return r;
  }

  private static void assertHidden(Runnable call) {
    assertThatThrownBy(call::run).isInstanceOfSatisfying(ApiException.class, e -> {
      assertThat(e.status()).isEqualTo(404);
      assertThat(e.code()).isEqualTo("NOT_FOUND");
    });
  }

  @Test
  void withATokenOnlyTheExactBearerTokenGetsTheScrape() {
    MetricsController c = new MetricsController(registry, "s3cret-token-for-prometheus");
    assertThat(c.scrape(from("10.0.0.5", "Bearer s3cret-token-for-prometheus")).getStatusCode().value()).isEqualTo(200);
    assertHidden(() -> c.scrape(from("10.0.0.5", "Bearer wrong")));
    assertHidden(() -> c.scrape(from("10.0.0.5", "s3cret-token-for-prometheus")));
    assertHidden(() -> c.scrape(from("10.0.0.5", null)));
    // A token turns the loopback shortcut off: a local process needs the token too.
    assertHidden(() -> c.scrape(from("127.0.0.1", null)));
  }

  @Test
  void withoutATokenOnlyLoopbackClientsGetTheScrape() {
    MetricsController c = new MetricsController(registry, "");
    assertThat(c.scrape(from("127.0.0.1", null)).getStatusCode().value()).isEqualTo(200);
    assertThat(c.scrape(from("::1", null)).getStatusCode().value()).isEqualTo(200);
    assertHidden(() -> c.scrape(from("172.30.57.10", null)));
    assertHidden(() -> c.scrape(from("203.0.113.9", "Bearer anything")));
  }

  @Test
  void closeCodesMapToAFixedSetOfLabels() {
    assertThat(Metrics.closeReason(1000)).isEqualTo("normal");
    assertThat(Metrics.closeReason(1006)).isEqualTo("abnormal");
    assertThat(Metrics.closeReason(4430)).isEqualTo("too_many_connections");
    assertThat(Metrics.closeReason(3999)).isEqualTo("other");
  }
}
