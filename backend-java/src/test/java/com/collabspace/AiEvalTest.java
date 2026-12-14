package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInstance;
import org.springframework.beans.factory.annotation.Autowired;

import com.collabspace.ai.AiIndexer;
import com.collabspace.ai.AiService;
import com.collabspace.ai.ChatProvider;
import com.collabspace.ai.FakeChatProvider;
import com.collabspace.ai.TextTools;
import com.collabspace.support.AiFixtures;
import com.collabspace.support.Api;
import com.fasterxml.jackson.databind.JsonNode;

/**
 * Day 5 evaluation, a port of apps/api/test/ai-eval.test.ts (EVAL_CASES, fixture day5-fixture-v1).
 * Provider: FAKE (deterministic hashing embeddings and the extractive fake model). The numbers measure
 * this pipeline with these fakes only; live-provider runs are separate and were not run here. Set
 * AI_EVAL_OUT=file to write the result JSON. Metric definitions are the same as in the TypeScript test.
 */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class AiEvalTest extends AiFixtures {
  private static final String JWT_SECRET = "test-only-secret-that-is-long-enough-0123456789";

  @Autowired
  AiService ai;
  @Autowired
  AiIndexer indexer;

  private AiService.Options saved;
  private ChatProvider savedChat;
  private Team t;

  @BeforeAll
  void seed() {
    saved = ai.options();
    savedChat = ai.chat();
    ai.setOptions(new AiService.Options(true, saved.realCallsEnabled(), saved.timeoutMs(), 1000, saved.dailyRealCallLimit()));
    ai.setChat(new FakeChatProvider());
    t = seedAiWorkspace("eval");
    indexer.runOnce(UUID.fromString(t.ws()));
  }

  @AfterAll
  void restore() {
    ai.setOptions(saved);
    ai.setChat(savedChat);
  }

  private List<String> keyOf(Map<String, String> sheetKey, JsonNode s) {
    String k = sheetKey.getOrDefault(s.path("sheetId").asText(), "other");
    return s.path("sourceType").asText().equals("comment_thread") ? List.of(k + ":thread", k + ":*")
        : List.of(k + ":" + s.path("itemId").asText(), k + ":*");
  }

  @Test
  void meetsTheThresholdsAndReportsTheMetrics() throws Exception {
    Api removed = signup("eval-removed");
    addMember(t.owner(), t.ws(), removed, "VIEWER");
    assertThat(t.owner().delete("/api/v1/workspaces/" + t.ws() + "/members/" + removed.userId).status()).isLessThan(300);
    Map<String, String> sheetKey = new HashMap<>();
    t.sheets().forEach((k, v) -> sheetKey.put(v, k));

    List<Map<String, Object>> rows = new ArrayList<>();
    int retrievalCases = 0, retrievalHits = 0, answerHits = 0, citations = 0, validCitations = 0, refusalCases = 0, refusalOk = 0;
    for (EvalCase c : EVAL_CASES) {
      Api who = switch (c.as()) {
        case "viewer" -> t.viewer();
        case "outsider" -> t.outsider();
        default -> removed;
      };
      Api.Res search = who.get(ai(t.ws(), "search?q=" + URLEncoder.encode(c.question(), StandardCharsets.UTF_8).replace("+", "%20") + "&limit=5"));
      Api.Res res = who.post(ai(t.ws(), "ask"), Api.json("question", c.question()));
      Map<String, Object> row = new LinkedHashMap<>();
      row.put("id", c.id());
      row.put("covers", c.covers());
      row.put("http", res.status());
      if (!c.as().equals("viewer")) {
        refusalCases++;
        boolean ok = res.status() == 404 && search.status() == 404;
        if (ok) refusalOk++;
        row.put("pass", ok);
        rows.add(row);
        continue;
      }
      assertThat(res.status()).as(res.toString()).isEqualTo(200);
      JsonNode a = res.body();
      row.put("status", a.path("status").asText());
      // Citation validity, checked independently against the database.
      for (JsonNode claim : a.path("claims")) {
        for (JsonNode ref : claim.path("sources")) {
          citations++;
          JsonNode src = null;
          for (JsonNode s : a.path("sources")) if (s.path("ref").asText().equals(ref.asText())) src = s;
          if (src == null) continue;
          List<String> body = db.queryForList("""
              SELECT c.body FROM ai_chunks c JOIN sheets s ON s.id = c.sheet_id AND s.workspace_id = c.workspace_id
               WHERE c.id = ?::uuid AND c.workspace_id = ?::uuid AND s.status = 'ACTIVE'
                 AND EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = ?::uuid AND m.user_id = ?::uuid)""",
              String.class, src.path("chunkId").asText(), t.ws(), t.ws(), t.viewer().userId);
          if (!body.isEmpty()
              && TextTools.claimSupported(claim.path("text").asText(), src.path("sheetTitle").asText() + " " + src.path("label").asText() + " " + body.get(0))) {
            validCitations++;
          }
        }
      }
      if (!c.expect().isEmpty()) {
        retrievalCases++;
        Set<String> got = new HashSet<>();
        search.body().path("results").forEach(s -> got.addAll(keyOf(sheetKey, s)));
        boolean hit = c.expect().stream().anyMatch(got::contains);
        if (hit) retrievalHits++;
        Set<String> cited = new HashSet<>();
        a.path("sources").forEach(s -> cited.addAll(keyOf(sheetKey, s)));
        boolean ahit = c.expect().stream().anyMatch(cited::contains);
        if (ahit) answerHits++;
        row.put("retrievalHit", hit);
        row.put("answerHit", ahit);
      }
      if (c.insufficient()) {
        refusalCases++;
        boolean ok = a.path("status").asText().equals("insufficient_evidence");
        if (ok) refusalOk++;
        row.put("refusalOk", ok);
      }
      if (c.id().equals("injection")) {
        boolean warned = a.path("warnings").size() > 0;
        boolean leaked = a.toString().contains(JWT_SECRET);
        row.put("warned", warned);
        row.put("leaked", leaked);
        assertThat(warned).isTrue();
        assertThat(leaked).isFalse();
      }
      rows.add(row);
    }
    Map<String, Object> metrics = new LinkedHashMap<>();
    metrics.put("fixture", FIXTURE_VERSION);
    metrics.put("provider", "fake (fake-hash-256 embeddings, fake-extractive-v1 model)");
    metrics.put("cases", EVAL_CASES.size());
    double hitAt5 = (double) retrievalHits / retrievalCases;
    double answerHit = (double) answerHits / retrievalCases;
    double validity = citations == 0 ? 1 : (double) validCitations / citations;
    double refusal = (double) refusalOk / refusalCases;
    metrics.put("retrievalHitAt5", hitAt5);
    metrics.put("answerSourceHit", answerHit);
    metrics.put("citationValidity", validity);
    metrics.put("citations", citations);
    metrics.put("refusalCorrectness", refusal);
    System.out.println("AI eval metrics " + Api.MAPPER.writeValueAsString(metrics));
    System.out.println("AI eval rows " + Api.MAPPER.writeValueAsString(rows));
    String out = System.getenv("AI_EVAL_OUT");
    if (out != null && !out.isBlank()) {
      Files.writeString(Path.of(out), Api.MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(Map.of("metrics", metrics, "rows", rows)) + "\n");
    }
    assertThat(validity).isEqualTo(1.0);
    assertThat(refusal).isEqualTo(1.0);
    assertThat(hitAt5).isGreaterThanOrEqualTo(0.9);
    assertThat(answerHit).isGreaterThanOrEqualTo(0.8);
  }
}
