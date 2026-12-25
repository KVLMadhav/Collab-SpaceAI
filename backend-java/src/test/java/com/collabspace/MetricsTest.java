package com.collabspace;

import static com.collabspace.support.CollabClient.doc;
import static org.assertj.core.api.Assertions.assertThat;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Set;
import java.util.TreeSet;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import org.junit.jupiter.api.Test;

import com.collabspace.support.Api;
import com.collabspace.support.CollabClient;
import com.collabspace.support.IntegrationTest;
import com.collabspace.support.Scrape;

/**
 * Day 7: GET /metrics after real traffic (REST, an error, live editing, the assistant). The scrape must hold the
 * series the alert rules read, label routes by template, and never carry an id, an e-mail address or a secret.
 */
class MetricsTest extends IntegrationTest {
  private static final Pattern UUID_RE = Pattern.compile("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}");

  private String base() {
    return "http://localhost:" + port;
  }

  @Test
  void scrapeAfterRealTrafficHasEveryAlertedSeriesAndNoIdsOrSecrets() throws Exception {
    Api owner = signup("metrics");
    String ws = createWorkspace(owner, "Metrics");
    String sheet = createSheet(owner, ws, "RICH_TEXT", "Metered").get("id").asText();
    String block = UUID.randomUUID().toString();
    String path = "/api/v1/workspaces/" + ws + "/sheets/" + sheet;
    assertThat(owner.put(path + "/content", Api.json("baseVersion", 1, "content", doc(block, "hello"))).status()).isEqualTo(200);
    String missing = "/api/v1/workspaces/" + UUID.randomUUID() + "/sheets";
    assertThat(owner.get(missing).status()).isEqualTo(404);
    assertThat(anon().get("/no/such/route/" + UUID.randomUUID()).status()).isEqualTo(404);
    assertThat(owner.post("/api/v1/workspaces/" + ws + "/ai/ask", Api.json("question", "What did we decide?")).status()).isEqualTo(200);

    CollabClient live = new CollabClient(port, ws).open(owner, sheet, null);
    live.awaitType("welcome");
    live.awaitSynced();
    live.edit(doc(block, "typed live"));
    live.awaitType("saved");
    live.socket.sendClose(1000, "done").join();
    live.awaitClose();

    Scrape s = waitFor(x -> x.sum("csa_collab_connection_closes_total", "code=\"normal\"") >= 1);
    assertThat(s.status).isEqualTo(200);
    assertThat(s.contentType).startsWith("text/plain");

    // Every csa_* series an alert rule or the dashboard reads is present (zero is fine; "no data" would silence the rule).
    String rules = Files.readString(Path.of("../deploy/observability/alerts.yml"))
        + Files.readString(Path.of("../deploy/observability/grafana/dashboards/collab.json"));
    Set<String> used = new TreeSet<>();
    Matcher m = Pattern.compile("\\b(csa_[a-z_]+)").matcher(rules);
    while (m.find()) used.add(m.group(1));
    assertThat(used).contains("csa_http_requests_total", "csa_collab_persist_lag_seconds", "csa_outbox_dead_letters");
    for (String name : used) assertThat(s.has(name)).as("series %s in the scrape", name).isTrue();
    // So are the JVM and connection pool meters the other rules read.
    assertThat(s.has("hikaricp_connections_pending")).isTrue();
    assertThat(s.has("jvm_gc_pause_seconds_sum") || s.has("jvm_gc_pause_seconds_count") || s.raw.contains("jvm_gc_")).isTrue();

    // Routes are templates, unknown paths share one label, and the counters moved.
    assertThat(s.sum("csa_http_requests_total", "route=\"/api/v1/workspaces/{workspaceId}/sheets/{sheetId}/content\"", "method=\"PUT\""))
        .isGreaterThanOrEqualTo(1);
    assertThat(s.sum("csa_http_requests_total", "route=\"unmatched\"", "status=\"4xx\"")).isGreaterThanOrEqualTo(1);
    assertThat(s.sum("csa_api_errors_total", "code=\"NOT_FOUND\"")).isGreaterThanOrEqualTo(2);
    assertThat(s.sum("csa_collab_connections_opened_total")).isGreaterThanOrEqualTo(1);
    assertThat(s.sum("csa_collab_updates_total")).isGreaterThanOrEqualTo(1);
    assertThat(s.sum("csa_ai_requests_total", "kind=\"ask\"")).isGreaterThanOrEqualTo(1);
    assertThat(s.has("csa_collab_connections_active")).isTrue();

    // No identifiers, addresses or secrets in any sample line.
    for (Scrape.Sample x : s.samples) {
      assertThat(UUID_RE.matcher(x.labels()).find()).as("id in %s{%s}", x.name(), x.labels()).isFalse();
    }
    assertThat(s.raw).doesNotContain(owner.email, ws, sheet, block, owner.userId, "What did we decide", "typed live");
    for (String cookie : owner.cookies.values()) assertThat(s.raw).doesNotContain(cookie);
    // The scrape itself is not counted, so it cannot drown the request metrics.
    assertThat(s.raw).doesNotContain("route=\"/metrics\"");
  }

  private Scrape waitFor(java.util.function.Predicate<Scrape> ok) throws InterruptedException {
    Scrape s = Scrape.get(base());
    for (int i = 0; i < 50 && !ok.test(s); i++) {
      Thread.sleep(100);
      s = Scrape.get(base());
    }
    assertThat(ok.test(s)).as("scrape reached the expected state; closes seen: %s",
        s.raw.lines().filter(l -> l.startsWith("csa_collab_connection_closes_total")).toList()).isTrue();
    return s;
  }
}
