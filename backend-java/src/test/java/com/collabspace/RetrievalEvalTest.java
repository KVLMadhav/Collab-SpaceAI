package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;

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

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.transaction.PlatformTransactionManager;

import com.collabspace.ai.AiIndexer;
import com.collabspace.ai.EmbeddingProvider;
import com.collabspace.ai.FakeEmbeddingProvider;
import com.collabspace.ai.OllamaEmbeddingProvider;
import com.collabspace.ai.Retrieval;
import com.collabspace.support.AiFixtures;
import com.collabspace.support.Api;
import com.fasterxml.jackson.databind.JsonNode;

/**
 * Compares retrieval with the old (hashing) and the new (Ollama) embeddings on the same questions, corpus
 * and code: recall@5 and MRR@10. Without RETRIEVAL_EVAL_OLLAMA_URL only the hashing model runs, which
 * keeps this test free of external services in CI and still checks the question file.
 *
 * <p>RETRIEVAL_EVAL_QUESTIONS = question file (default: the pilot set), RETRIEVAL_EVAL_OUT = result JSON.
 * See docs/evaluation/README.md. No quality threshold is asserted: the result is a measurement.
 */
class RetrievalEvalTest extends AiFixtures {
  private static final int DEPTH = 10;

  @Autowired
  Retrieval retrieval;
  @Autowired
  PlatformTransactionManager txm;

  @Test
  void reportsRecallAndMrrPerEmbeddingModel() throws Exception {
    JsonNode corpus = resource("retrieval/corpus-v1.json");
    String file = System.getenv("RETRIEVAL_EVAL_QUESTIONS");
    JsonNode set = file == null || file.isBlank() ? resource("retrieval/questions-pilot.json") : Api.MAPPER.readTree(Files.readString(Path.of(file)));
    assertThat(set.path("corpus").asText()).isEqualTo(corpus.path("version").asText());

    Api owner = signup("retrieval-owner");
    String ws = createWorkspace(owner, "Retrieval evaluation");
    Map<String, String> keyBySource = seed(owner, ws, corpus);
    checkQuestions(set, new HashSet<>(keyBySource.values()));

    List<EmbeddingProvider> models = new ArrayList<>();
    models.add(new FakeEmbeddingProvider(256));
    String ollama = System.getenv("RETRIEVAL_EVAL_OLLAMA_URL");
    if (ollama != null && !ollama.isBlank()) models.add(new OllamaEmbeddingProvider(ollama, "nomic-embed-text", 768, 60_000, Api.MAPPER));

    List<Map<String, Object>> results = new ArrayList<>();
    for (EmbeddingProvider model : models) results.add(evaluate(model, UUID.fromString(ws), UUID.fromString(owner.userId), set, keyBySource));

    Map<String, Object> report = new LinkedHashMap<>();
    report.put("corpus", corpus.path("version").asText());
    report.put("corpusItems", keyBySource.size());
    report.put("questionSet", file == null || file.isBlank() ? "questions-pilot.json" : Path.of(file).getFileName().toString());
    report.put("author", set.path("author").asText());
    report.put("questions", set.path("questions").size());
    report.put("results", results);
    String json = Api.MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(report);
    System.out.println(json);
    String out = System.getenv("RETRIEVAL_EVAL_OUT");
    if (out != null && !out.isBlank()) Files.writeString(Path.of(out), json + "\n");
  }

  private Map<String, Object> evaluate(EmbeddingProvider model, UUID ws, UUID user, JsonNode set, Map<String, String> keyBySource) {
    AiIndexer indexer = new AiIndexer(db, txm, model, Api.MAPPER, 50);
    try {
      assertThat(indexer.runOnce(ws).failed()).isZero();
      assertThat(indexer.staleSheets(1, ws)).isEmpty();
    } finally {
      indexer.stop();
    }
    int hits = 0;
    double reciprocal = 0;
    List<Map<String, Object>> failures = new ArrayList<>();
    for (JsonNode q : set.path("questions")) {
      Set<String> expected = new HashSet<>(texts(q.path("expect"), ""));
      List<String> got = retrieval.hybridSearch(model, ws, user, q.path("question").asText(), DEPTH, null).stream()
          .map(c -> keyBySource.getOrDefault(c.sheetId() + "#" + c.itemId(), "unknown")).toList();
      int rank = 0;
      for (int i = 0; i < got.size() && rank == 0; i++) if (expected.contains(got.get(i))) rank = i + 1;
      if (rank > 0) reciprocal += 1.0 / rank;
      // One right source is enough for a question, so recall@5 is the share of questions with a hit in the top 5.
      if (rank > 0 && rank <= 5) {
        hits++;
      } else {
        Map<String, Object> f = new LinkedHashMap<>();
        f.put("id", q.path("id").asText());
        f.put("question", q.path("question").asText());
        f.put("expected", texts(q.path("expect"), ""));
        f.put("rank", rank == 0 ? null : rank);
        f.put("top5", got.subList(0, Math.min(5, got.size())));
        failures.add(f);
      }
    }
    int n = set.path("questions").size();
    Map<String, Object> r = new LinkedHashMap<>();
    r.put("embeddingModel", model.model());
    r.put("minSimilarity", model.minSimilarity());
    r.put("recallAt5", Math.round(1000.0 * hits / n) / 1000.0);
    r.put("mrrAt10", Math.round(1000.0 * reciprocal / n) / 1000.0);
    r.put("hitsAt5", hits);
    r.put("failures", failures);
    return r;
  }

  private static void checkQuestions(JsonNode set, Set<String> known) {
    Set<String> ids = new HashSet<>();
    assertThat(set.path("questions").size()).as("questions in the file").isPositive();
    for (JsonNode q : set.path("questions")) {
      String id = q.path("id").asText();
      assertThat(ids.add(id)).as("id '%s' is missing or used twice", id).isTrue();
      assertThat(q.path("question").asText()).as("question of " + id).isNotBlank();
      assertThat(texts(q.path("expect"), "")).as("expect of " + id).isNotEmpty().allSatisfy(k -> assertThat(known).contains(k));
    }
  }

  /** Creates the corpus through the public API; returns "sheetId#itemId" to the readable "sheet#item" key. */
  private Map<String, String> seed(Api owner, String ws, JsonNode corpus) {
    Map<String, String> keys = new HashMap<>();
    for (JsonNode s : corpus.path("sheets")) {
      String sheet = newSheet(owner, ws, s.path("type").asText(), s.path("title").asText());
      Object content = switch (s.path("type").asText()) {
        case "RICH_TEXT" -> richText(s, sheet, keys);
        case "TABLE" -> table(s, sheet, keys);
        case "TASK_BOARD" -> board(s, sheet, keys);
        default -> throw new IllegalArgumentException(s.path("type").asText());
      };
      Api.Res res = save(owner, ws, sheet, content);
      assertThat(res.status()).as(res.toString()).isEqualTo(200);
    }
    return keys;
  }

  private static String itemId(JsonNode sheet, JsonNode item, String sheetId, Map<String, String> keys) {
    String id = UUID.randomUUID().toString();
    keys.put(sheetId + "#" + id, sheet.path("key").asText() + "#" + item.path("key").asText());
    return id;
  }

  private static Object richText(JsonNode s, String sheetId, Map<String, String> keys) {
    List<Object> blocks = new ArrayList<>();
    for (JsonNode i : s.path("items")) {
      blocks.add(obj("id", itemId(s, i, sheetId, keys), "type", "heading", "level", 2, "spans", List.of(obj("text", i.path("heading").asText()))));
      blocks.add(obj("id", UUID.randomUUID().toString(), "type", "paragraph", "spans", List.of(obj("text", i.path("text").asText()))));
    }
    return obj("schemaVersion", 2, "blocks", blocks);
  }

  private static Object table(JsonNode s, String sheetId, Map<String, String> keys) {
    List<String> columnIds = new ArrayList<>();
    List<Object> columns = new ArrayList<>();
    for (int c = 0; c < s.path("columns").size(); c++) {
      columnIds.add(UUID.randomUUID().toString());
      boolean number = s.path("items").get(0).path("cells").get(c).isNumber();
      columns.add(obj("id", columnIds.get(c), "name", s.path("columns").get(c).asText(), "type", number ? "number" : "text"));
    }
    List<Object> rows = new ArrayList<>();
    for (JsonNode i : s.path("items")) {
      Map<String, Object> cells = new LinkedHashMap<>();
      for (int c = 0; c < columnIds.size(); c++) {
        JsonNode v = i.path("cells").get(c);
        cells.put(columnIds.get(c), v.isNumber() ? (Object) v.asInt() : v.asText());
      }
      rows.add(obj("id", itemId(s, i, sheetId, keys), "cells", cells));
    }
    return obj("schemaVersion", 2, "columns", columns, "rows", rows, "sort", null);
  }

  private static Object board(JsonNode s, String sheetId, Map<String, String> keys) {
    String column = UUID.randomUUID().toString();
    List<Object> tasks = new ArrayList<>();
    for (JsonNode i : s.path("items")) {
      tasks.add(obj("id", itemId(s, i, sheetId, keys), "columnId", column, "title", i.path("title").asText(), "description", i.path("text").asText(),
          "assigneeIds", List.of(), "dueDate", null, "labelIds", List.of()));
    }
    return obj("schemaVersion", 2, "columns", List.of(obj("id", column, "name", "To do", "category", "todo")), "labels", List.of(), "tasks", tasks);
  }

  private static JsonNode resource(String path) throws Exception {
    try (var in = RetrievalEvalTest.class.getClassLoader().getResourceAsStream(path)) {
      return Api.MAPPER.readTree(new String(in.readAllBytes(), StandardCharsets.UTF_8));
    }
  }
}
