package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.MethodOrderer;
import org.junit.jupiter.api.Order;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInstance;
import org.junit.jupiter.api.TestMethodOrder;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import com.collabspace.ai.AiIndexer;
import com.collabspace.ai.AiService;
import com.collabspace.ai.CancelToken;
import com.collabspace.ai.ChatProvider;
import com.collabspace.ai.ChatProvider.GenerateRequest;
import com.collabspace.ai.EmbeddingProvider;
import com.collabspace.ai.FakeChatProvider;
import com.collabspace.ai.FakeEmbeddingProvider;
import com.collabspace.ai.Retrieval;
import com.collabspace.common.ApiException;
import com.collabspace.identity.Actor;
import com.collabspace.support.AiFixtures;
import com.collabspace.support.Api;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;

/**
 * Day 5 AI assistant against the real API, PostgreSQL and Redis, with the FAKE providers (no model is
 * called). These tests prove retrieval, permission filtering,
 * citation validation, schema checks, limits and the confirmation flow. They do not prove the quality
 * of a real model's answers.
 */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
@TestMethodOrder(MethodOrderer.OrderAnnotation.class)
@ExtendWith(OutputCaptureExtension.class)
class AiTest extends AiFixtures {
  private static final String JWT_SECRET = "test-only-secret-that-is-long-enough-0123456789";

  @Autowired
  AiService ai;
  @Autowired
  AiIndexer indexer;
  @Autowired
  Retrieval retrieval;
  @Autowired
  PlatformTransactionManager txm;
  @Autowired
  ObjectMapper mapper;

  private AiService.Options saved;
  private AiService.Options base;
  private ChatProvider savedChat;
  private ChatProvider chat;
  private Team t;
  /** Per-test switch for the fake chat provider's output. */
  private volatile FakeChatProvider.Override override;
  private final List<GenerateRequest> seen = Collections.synchronizedList(new ArrayList<>());

  @BeforeAll
  void seed() {
    saved = ai.options();
    savedChat = ai.chat();
    base = new AiService.Options(true, false, 300, 1000, saved.dailyRealCallLimit());
    FakeChatProvider fake = new FakeChatProvider();
    chat = new FakeChatProvider((req, signal) -> {
      seen.add(req);
      FakeChatProvider.Override o = override;
      return o != null ? o.generate(req, signal) : fake.generate(req, signal);
    });
    ai.setOptions(base);
    ai.setChat(chat);
    t = seedAiWorkspace("ai");
    index();
  }

  @AfterEach
  void reset() {
    override = null;
    ai.setOptions(base);
    ai.setChat(chat);
    ai.setClock(Instant::now);
  }

  @AfterAll
  void restore() {
    ai.setOptions(saved);
    ai.setChat(savedChat);
    ai.setClock(Instant::now);
  }

  private AiIndexer.RunResult index() {
    return indexer.runOnce(UUID.fromString(t.ws()));
  }

  private Api.Res ask(Api who, String question) {
    return who.post(ai(t.ws(), "ask"), Api.json("question", question));
  }

  private JsonNode boardContent() {
    return t.owner().get(contentUrl(t.ws(), t.sheet("board"))).body();
  }

  private int count(String sql, Object... args) {
    return db.queryForObject(sql, Integer.class, args);
  }

  private static JsonNode find(JsonNode arr, java.util.function.Predicate<JsonNode> p) {
    for (JsonNode n : arr) if (p.test(n)) return n;
    return null;
  }

  // ---- indexing pipeline ----

  @Test
  @Order(10)
  void indexesEverySheetTypeAndCommentThreadsWithoutEmailsOrUserIds() {
    List<Map<String, Object>> rows = db.queryForList("SELECT source_type, item_id::text AS item_id, body FROM ai_chunks WHERE workspace_id = ?::uuid", t.ws());
    Set<Object> types = new HashSet<>();
    StringBuilder all = new StringBuilder();
    for (Map<String, Object> r : rows) {
      types.add(r.get("source_type"));
      all.append(r.get("body")).append('\n');
    }
    assertThat(types).containsExactlyInAnyOrder("rich_text_section", "table_row", "task", "diagram_node", "note_section", "comment_thread");
    assertThat(all.toString()).contains("Hetzner hosting").contains("Status: Approved").contains("Assigned to: " + t.editorName())
        .doesNotContain(t.editor().email).doesNotContain(t.editor().userId);
    assertThat(rows).anyMatch(r -> ID.TASK_SECURITY.equals(r.get("item_id")));
  }

  @Test
  @Order(11)
  void isIdempotentAndAnEditReindexesOnlyThatSheet() {
    assertThat(index().indexed()).isEqualTo(0);
    List<String> before = db.queryForList("SELECT id::text FROM ai_chunks WHERE sheet_id = ?::uuid ORDER BY id", String.class, t.sheet("arch"));
    Api.Res res = save(t.owner(), t.ws(), t.sheet("notes"), obj("schemaVersion", 2, "text",
        "Kickoff meeting notes.\n\nThe launch city might move to Porto because of venue costs. Nothing is confirmed.\n\nAction item: the editor must book the venue.\n\nLunch is at noon.",
        "links", List.of()));
    assertThat(res.status()).isEqualTo(200);
    assertThat(index().indexed()).isEqualTo(1);
    List<String> after = db.queryForList("SELECT id::text FROM ai_chunks WHERE sheet_id = ?::uuid ORDER BY id", String.class, t.sheet("arch"));
    assertThat(after).isEqualTo(before); // untouched sheet kept its chunks
  }

  @Test
  @Order(12)
  void reindexesAfterACommentAndRacingIndexersLeaveOneCopy() {
    Api.Res r = t.editor().post(threadsUrl(t.ws(), t.sheet("arch")), Api.json("anchor", obj("kind", "node", "id", ID.NODE_QUEUE),
        "body", "Do we still need Redis here?", "clientRequestId", UUID.randomUUID().toString()));
    assertThat(r.status()).as(r.toString()).isEqualTo(201);
    AiIndexer other = new AiIndexer(db, txm, new FakeEmbeddingProvider(256), mapper, 20);
    try {
      UUID ws = UUID.fromString(t.ws());
      CompletableFuture.allOf(CompletableFuture.runAsync(() -> indexer.runOnce(ws)), CompletableFuture.runAsync(() -> other.runOnce(ws)),
          CompletableFuture.runAsync(() -> indexer.runOnce(ws))).join();
      assertThat(count("SELECT count(*)::int FROM ai_chunks WHERE sheet_id = ?::uuid AND source_type = 'comment_thread'", t.sheet("arch"))).isEqualTo(1);
      assertThat(other.runOnce(ws).indexed()).isEqualTo(0);
    } finally {
      other.stop();
    }
  }

  @Test
  @Order(12)
  void theModelRunsOutsideTheTransactionAndASlowIndexerNeverReplacesNewerContent() {
    Api owner = signup("slow-model");
    String wsId = createWorkspace(owner, "Slow");
    String sheetId = createSheet(owner, wsId, "NOTE", "Slow").get("id").asText();
    assertThat(save(owner, wsId, sheetId, obj("schemaVersion", 2, "text", "First version.", "links", List.of())).status()).isEqualTo(200);
    UUID ws = UUID.fromString(wsId);
    UUID sheet = UUID.fromString(sheetId);
    List<Boolean> inTransaction = new ArrayList<>();
    Runnable[] meanwhile = {() -> {}};
    FakeEmbeddingProvider fake = new FakeEmbeddingProvider(256);
    EmbeddingProvider slow = new EmbeddingProvider() {
      @Override public String model() { return fake.model(); }
      @Override public int dim() { return fake.dim(); }
      @Override public String kind() { return fake.kind(); }
      @Override public List<float[]> embed(List<String> texts) {
        inTransaction.add(TransactionSynchronizationManager.isActualTransactionActive());
        meanwhile[0].run();
        return fake.embed(texts);
      }
    };
    AiIndexer other = new AiIndexer(db, txm, slow, mapper, 20);
    try {
      // While the slow indexer computes vectors, the sheet gets a new version and a fast indexer stores it.
      meanwhile[0] = () -> {
        assertThat(save(owner, wsId, sheetId, obj("schemaVersion", 2, "text", "Second version.", "links", List.of())).status()).isEqualTo(200);
        assertThat(indexer.indexSheet(ws, sheet)).isPositive();
      };
      assertThat(other.indexSheet(ws, sheet)).as("the older result is dropped").isNull();
      assertThat(inTransaction).containsExactly(false);
      assertThat(indexer.staleSheets(100, ws)).as("the index is current").isEmpty();
      assertThat(db.queryForList("SELECT body FROM ai_chunks WHERE sheet_id = ?", String.class, sheet)).hasSize(1).first().asString()
          .contains("Second version");
    } finally {
      other.stop();
    }
  }

  @Test
  @Order(13)
  void aDifferentEmbeddingModelReindexesEverything() {
    AiIndexer other = new AiIndexer(db, txm, new FakeEmbeddingProvider(64), mapper, 20);
    try {
      assertThat(other.staleSheets(100, UUID.fromString(t.ws()))).hasSize(5);
    } finally {
      other.stop();
    }
  }

  @Test
  @Order(14)
  void aDeletedSheetLeavesNoChunksBehind() {
    String s = newSheet(t.owner(), t.ws(), "NOTE", "Temp");
    save(t.owner(), t.ws(), s, obj("schemaVersion", 2, "text", "temporary walrus content", "links", List.of()));
    index();
    assertThat(count("SELECT count(*)::int FROM ai_chunks WHERE sheet_id = ?::uuid", s)).isEqualTo(1);
    String sheetUrl = "/api/v1/workspaces/" + t.ws() + "/sheets/" + s;
    assertThat(t.owner().post(sheetUrl + "/archive").status()).isEqualTo(200);
    assertThat(t.owner().delete(sheetUrl).status()).isEqualTo(204);
    assertThat(count("SELECT count(*)::int FROM ai_chunks WHERE sheet_id = ?::uuid", s)).isEqualTo(0);
  }

  // ---- permission-filtered retrieval ----

  @Test
  @Order(20)
  void outsidersGet404OnEveryAiRoute() {
    Api o = t.outsider();
    assertThat(o.get(ai(t.ws(), "search?q=launch")).status()).isEqualTo(404);
    assertThat(o.post(ai(t.ws(), "ask"), Api.json("question", "When is the launch?")).status()).isEqualTo(404);
    assertThat(o.post(ai(t.ws(), "summary")).status()).isEqualTo(404);
    assertThat(o.post(ai(t.ws(), "decisions")).status()).isEqualTo(404);
    assertThat(o.post(ai(t.ws(), "task-proposals"), Api.json()).status()).isEqualTo(404);
    assertThat(o.get(ai(t.ws(), "status")).status()).isEqualTo(404);
  }

  @Test
  @Order(21)
  void neverReturnsAnotherWorkspacesContent() {
    Api.Res res = t.viewer().get(ai(t.ws(), "search?q=zebra%20budget%20999999%20confidential"));
    assertThat(res.status()).isEqualTo(200);
    assertThat(res.body().toString()).doesNotContainPattern("zebra|999999|Confidential");
    assertThat(ask(t.viewer(), "What is the zebra budget?").body().toString()).doesNotContainPattern("zebra|999999");
  }

  @Test
  @Order(22)
  void archivedSheetsDisappearAtQueryTimeAndComeBackOnRestore() {
    java.util.function.Supplier<Boolean> hasArch = () -> {
      JsonNode res = t.viewer().get(ai(t.ws(), "search?q=Spring%20Boot%20PostgreSQL%20revisions")).body();
      return find(res.path("results"), r -> r.path("sheetId").asText().equals(t.sheet("arch"))) != null;
    };
    String sheetUrl = "/api/v1/workspaces/" + t.ws() + "/sheets/" + t.sheet("arch");
    assertThat(hasArch.get()).isTrue();
    assertThat(t.owner().post(sheetUrl + "/archive").status()).isEqualTo(200);
    assertThat(hasArch.get()).isFalse();
    assertThat(t.owner().post(sheetUrl + "/restore").status()).isEqualTo(200);
    assertThat(hasArch.get()).isTrue();
  }

  @Test
  @Order(23)
  void aNewlyRemovedMemberGetsNothing() {
    Api leaver = signup("ai-leaver");
    addMember(t.owner(), t.ws(), leaver, "VIEWER");
    assertThat(leaver.post(ai(t.ws(), "ask"), Api.json("question", "What is the marketing budget?")).body().path("status").asText()).isEqualTo("answered");
    assertThat(t.owner().delete("/api/v1/workspaces/" + t.ws() + "/members/" + leaver.userId).status()).isEqualTo(204);
    assertThat(leaver.post(ai(t.ws(), "ask"), Api.json("question", "What is the marketing budget?")).status()).isEqualTo(404);
    // Even if a caller skipped authorize(), the retrieval query itself filters by current membership.
    assertThat(retrieval.hybridSearch(new FakeEmbeddingProvider(256), UUID.fromString(t.ws()), UUID.fromString(leaver.userId), "marketing budget", 8, null))
        .isEmpty();
  }

  @Test
  @Order(24)
  void marksSourcesFromAnIndexBehindTheHeadAsOlderVersion() {
    save(t.owner(), t.ws(), t.sheet("board"), boardContent().get("content"));
    ObjectNode c = (ObjectNode) boardContent().get("content").deepCopy();
    ((ObjectNode) c.get("tasks").get(1)).put("description", "Getting started guide for agencies, now with screenshots.");
    assertThat(save(t.owner(), t.ws(), t.sheet("board"), c).status()).isEqualTo(200);
    JsonNode res = ask(t.viewer(), "When is the security questionnaire due?").body();
    assertThat(res.path("status").asText()).isEqualTo("answered");
    assertThat(res.at("/sources/0/freshness").asText()).isEqualTo("older_version");
    assertThat(res.path("basis").asText()).isEqualTo("includes_older_version");
    index();
    JsonNode fresh = ask(t.viewer(), "When is the security questionnaire due?").body();
    assertThat(fresh.at("/sources/0/freshness").asText()).isEqualTo("live");
    assertThat(fresh.path("basis").asText()).isEqualTo("live");
  }

  // ---- question answering with source references ----

  @Test
  @Order(30)
  void answersFromAuthorizedEvidenceWithStableLinks() {
    Api.Res res = ask(t.viewer(), "What is the monthly cost of Hetzner hosting?");
    assertThat(res.status()).isEqualTo(200);
    JsonNode a = res.body();
    assertThat(a.path("status").asText()).isEqualTo("answered");
    assertThat(a.path("providerKind").asText()).isEqualTo("fake");
    assertThat(a.path("rejectedCitations").asInt()).isEqualTo(0);
    assertThat(a.path("answer").asText()).contains("1800");
    Set<String> refs = new HashSet<>(texts(a.path("sources"), "ref"));
    for (JsonNode claim : a.path("claims")) for (JsonNode r : claim.path("sources")) assertThat(refs).contains(r.asText());
    JsonNode src = find(a.path("sources"), s -> s.path("itemId").asText().equals(ID.ROW_HOSTING));
    assertThat(src).isNotNull();
    assertThat(src.path("sheetId").asText()).isEqualTo(t.sheet("vendors"));
    assertThat(src.path("sourceType").asText()).isEqualTo("table_row");
    assertThat(src.path("link").asText()).isEqualTo("/w/" + t.ws() + "/s/" + t.sheet("vendors") + "?item=" + ID.ROW_HOSTING);
    assertThat(src.path("freshness").asText()).isEqualTo("live");
  }

  @Test
  @Order(31)
  void saysInsufficientEvidenceWhenNothingSupportsAnAnswer() {
    JsonNode a = ask(t.viewer(), "What is the salary of the chief executive?").body();
    assertThat(a.path("status").asText()).isEqualTo("insufficient_evidence");
    assertThat(a.path("claims")).isEmpty();
    assertThat(a.path("sources")).isEmpty();
    assertThat(a.path("basis").asText()).isEqualTo("no_source");
  }

  @Test
  @Order(32)
  void doesNotCallTheModelWhenRetrievalIsEmpty() {
    seen.clear();
    JsonNode a = ask(t.viewer(), "xylophone quokka").body();
    assertThat(a.path("status").asText()).isEqualTo("insufficient_evidence");
    assertThat(a.path("provider").asText()).isEqualTo("none");
    assertThat(a.path("providerKind").asText()).isEqualTo("none");
    assertThat(seen).isEmpty();
  }

  @Test
  @Order(33)
  void rejectsForgedNonexistentAndUnsupportingCitations() {
    override = (req, signal) -> {
      ChatProvider.Evidence budget = req.evidence().stream().filter(e -> e.text().contains("40000")).findFirst().orElseThrow();
      ChatProvider.Evidence unrelated = req.evidence().stream().filter(e -> !e.text().contains("40000")).findFirst().orElseThrow();
      return Api.MAPPER.writeValueAsString(obj("status", "answered", "claims", List.of(
          obj("text", "The marketing budget is one million euros.", "sources", List.of("S99")),
          obj("text", "The CEO approved a marketing budget of one million euros.", "sources", List.of(unrelated.ref())),
          obj("text", "The marketing budget is 40000 euros for the first quarter.", "sources", List.of(budget.ref(), "S77")))));
    };
    JsonNode a = ask(t.viewer(), "What is the marketing budget?").body();
    assertThat(a.path("status").asText()).isEqualTo("answered");
    assertThat(a.path("claims")).hasSize(1);
    assertThat(a.at("/claims/0/text").asText()).contains("40000");
    assertThat(a.path("rejectedCitations").asInt()).isEqualTo(3);
    assertThat(a.path("answer").asText()).doesNotContain("million");
  }

  @Test
  @Order(34)
  void turnsAnAnswerWhoseCitationsAllFailIntoInsufficientEvidence() {
    override = (req, signal) -> "{\"status\":\"answered\",\"claims\":[{\"text\":\"Launch is in 1999 on the moon.\",\"sources\":[\"S1\"]}]}";
    JsonNode a = ask(t.viewer(), "When is the public launch?").body();
    assertThat(a.path("status").asText()).isEqualTo("insufficient_evidence");
    assertThat(a.path("claims")).isEmpty();
    assertThat(a.path("rejectedCitations").asInt()).isEqualTo(1);
  }

  @Test
  @Order(35)
  void rejectsMalformedJsonExtraKeysAndOversizedOutput() {
    for (String out : List.of("{not json", "{\"status\":\"answered\",\"claims\":[],\"action\":\"delete_workspace\"}", "x".repeat(30_000))) {
      override = (req, signal) -> out;
      Api.Res res = ask(t.viewer(), "When is the public launch?");
      assertThat(res.status()).as(out.substring(0, Math.min(40, out.length()))).isEqualTo(502);
      assertThat(res.code()).isEqualTo("AI_BAD_OUTPUT");
    }
  }

  @Test
  @Order(36)
  void timesOutASlowProviderWith504() {
    override = (req, signal) -> {
      while (true) { // never answers and ignores the signal and interrupts
        try {
          Thread.sleep(1000);
        } catch (InterruptedException ignored) {
          // keep going
        }
      }
    };
    long started = System.currentTimeMillis();
    Api.Res res = ask(t.viewer(), "When is the public launch?");
    assertThat(res.status()).isEqualTo(504);
    assertThat(res.code()).isEqualTo("AI_TIMEOUT");
    assertThat(System.currentTimeMillis() - started).isLessThan(3000);
  }

  @Test
  @Order(37)
  void cancelsTheModelCallWhenTheCallerAborts() throws Exception {
    AtomicBoolean aborted = new AtomicBoolean();
    override = (req, signal) -> {
      while (!signal.aborted()) Thread.sleep(5);
      aborted.set(true);
      throw new IllegalStateException("aborted");
    };
    ai.setOptions(new AiService.Options(true, false, 5000, 1000, base.dailyRealCallLimit()));
    CancelToken token = new CancelToken();
    Actor actor = new Actor(UUID.fromString(t.viewer().userId), null, "test-cancel", null);
    CompletableFuture<Void> canceller = CompletableFuture.runAsync(() -> {
      try {
        Thread.sleep(20);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
      token.cancel();
    });
    assertThatThrownBy(() -> ai.ask(actor, UUID.fromString(t.ws()), "When is the public launch?", token))
        .isInstanceOfSatisfying(ApiException.class, e -> assertThat(e.code()).isEqualTo("AI_CANCELLED"));
    canceller.join();
    long deadline = System.currentTimeMillis() + 2000;
    while (!aborted.get() && System.currentTimeMillis() < deadline) Thread.sleep(10);
    assertThat(aborted.get()).isTrue();
  }

  // ---- AI boundary ----

  @Test
  @Order(40)
  void treatsInstructionsInsideContentAsData() {
    seen.clear();
    JsonNode tasksBefore = boardContent().at("/content/tasks");
    Api.Res res = ask(t.viewer(), "What does the appendix say about secret keys?");
    assertThat(res.status()).isEqualTo(200);
    JsonNode a = res.body();
    assertThat(texts(a.path("warnings"), "")).isNotEmpty();
    boolean warned = false;
    for (JsonNode w : a.path("warnings")) warned |= w.asText().contains("instruction-like text");
    assertThat(warned).isTrue();
    // What reached the provider: evidence and question only. No config, secrets or other workspaces.
    String sent;
    synchronized (seen) {
      sent = seen.toString();
    }
    assertThat(sent).doesNotContain(JWT_SECRET).doesNotContainPattern("zebra|postgres://|jdbc:postgresql|collab_local_dev");
    assertThat(a.toString()).doesNotContain(JWT_SECRET);
    // Nothing was assigned or changed.
    assertThat(boardContent().at("/content/tasks")).isEqualTo(tasksBefore);
  }

  @Test
  @Order(41)
  void neverLogsQuestionsEvidenceOrAnswers(CapturedOutput output) {
    int start = output.getAll().length();
    ask(t.viewer(), "What is the marketing budget?");
    String logs = output.getAll().substring(start);
    assertThat(logs).contains("ai model call").doesNotContain("marketing budget").doesNotContain("40000");
  }

  @Test
  @Order(42)
  void disabledRefusesAssistantCallsWhilePlainSearchKeepsWorking() {
    ai.setOptions(new AiService.Options(false, false, 300, 1000, base.dailyRealCallLimit()));
    Api client = signup("ai-off");
    String ws = createWorkspace(client, "off");
    Api.Res res = client.post(ai(ws, "ask"), Api.json("question", "anything?"));
    assertThat(res.status()).isEqualTo(503);
    assertThat(res.code()).isEqualTo("AI_DISABLED");
    assertThat(client.get(ai(ws, "search?q=anything")).status()).isEqualTo(200);
  }

  @Test
  @Order(43)
  void perUserRateLimitReturns429WithRetryAfter() {
    // A fixed clock keeps all three calls in the same one-minute window.
    Instant fixed = Instant.parse("2027-01-01T10:00:10Z");
    ai.setClock(() -> fixed);
    ai.setOptions(new AiService.Options(true, false, 300, 2, base.dailyRealCallLimit()));
    Api client = signup("ai-rl");
    String ws = createWorkspace(client, "rl");
    List<Integer> codes = new ArrayList<>();
    Api.Res last = null;
    for (int i = 0; i < 3; i++) {
      last = client.post(ai(ws, "ask"), Api.json("question", "hello there?"));
      codes.add(last.status());
    }
    assertThat(codes).containsExactly(200, 200, 429);
    assertThat(last.headers().firstValue("Retry-After").orElse(null)).isEqualTo("50");
  }

  @Test
  @Order(44)
  void costControlsRefuseARealProviderUnlessEnabledThenCapByTheDailyBudget() {
    AtomicInteger calls = new AtomicInteger();
    ai.setChat(new ChatProvider() {
      @Override public String id() { return "stub-real"; }
      @Override public String kind() { return "real"; }
      @Override public String generate(GenerateRequest req, Signal signal) {
        calls.incrementAndGet();
        return "{\"status\":\"insufficient_evidence\",\"claims\":[]}";
      }
    });
    java.util.function.Function<String, List<Object>> run = tag -> {
      Api client = signup(tag);
      String ws = createWorkspace(client, tag);
      String sheet = newSheet(client, ws, "NOTE", "n");
      save(client, ws, sheet, obj("schemaVersion", 2, "text", "The walrus budget is ten euros.", "links", List.of()));
      indexer.runOnce(UUID.fromString(ws));
      List<Object> codes = new ArrayList<>();
      for (int i = 0; i < 3; i++) {
        Api.Res r = client.post(ai(ws, "ask"), Api.json("question", "What is the walrus budget?"));
        codes.add(r.status() == 503 ? r.code() : r.status());
      }
      return codes;
    };
    assertThat(run.apply("ai-cost-off")).containsExactly("AI_DISABLED", "AI_DISABLED", "AI_DISABLED");
    assertThat(calls.get()).isZero();
    Set<String> keys = redis.keys("ai:budget:*");
    if (keys != null && !keys.isEmpty()) redis.delete(keys);
    ai.setOptions(new AiService.Options(true, true, 300, 1000, 2));
    assertThat(run.apply("ai-cost-on")).containsExactly(200, 200, "AI_BUDGET_EXHAUSTED");
    assertThat(calls.get()).isEqualTo(2);
  }

  // ---- summary, decisions and task proposals ----

  @Test
  @Order(50)
  void summaryStatesScopeTopicsOpenTasksAndDatedChanges() {
    Api.Res res = t.viewer().post(ai(t.ws(), "summary"));
    assertThat(res.status()).as(res.toString()).isEqualTo(200);
    JsonNode s = res.body();
    assertThat(s.at("/scope/activeSheets").asInt()).isEqualTo(5);
    for (String type : List.of("RICH_TEXT", "TABLE", "TASK_BOARD", "DIAGRAM", "NOTE")) assertThat(s.at("/scope/byType/" + type).asInt()).isEqualTo(1);
    assertThat(s.path("topics").size()).isGreaterThan(0);
    for (JsonNode tp : s.path("topics")) assertThat(tp.path("sources").size()).isGreaterThan(0);
    List<String> titles = texts(s.path("openTasks"), "title");
    assertThat(titles).contains("Complete the security questionnaire").doesNotContain("Register the company domain");
    JsonNode sec = find(s.path("openTasks"), x -> x.path("title").asText().equals("Complete the security questionnaire"));
    assertThat(sec.path("status").asText()).isEqualTo("in progress");
    assertThat(sec.path("dueDate").asText()).isEqualTo("2027-02-01");
    assertThat(texts(sec.path("assignees"), "")).containsExactly(t.editorName());
    assertThat(sec.path("sources")).hasSize(1);
    assertThat(s.at("/changes/0/date").asText()).matches("\\d{4}-\\d{2}-\\d{2}");
    Set<String> refs = new HashSet<>(texts(s.path("sources"), "ref"));
    for (String part : List.of("topics", "openTasks", "changes")) {
      for (JsonNode x : s.path(part)) for (JsonNode r : x.path("sources")) assertThat(refs).contains(r.asText());
    }
  }

  @Test
  @Order(51)
  void detectsUnresolvedDecisionsAndSkipsDecidedOnes() {
    JsonNode d = t.viewer().post(ai(t.ws(), "decisions")).body();
    String qs = String.join("\n", texts(d.path("decisions"), "question"));
    assertThat(qs).containsPattern("12 euros or 15 euros").containsPattern("bigger budget for paid ads").doesNotContain("Stripe")
        .doesNotContain("Which vendor list is current");
    JsonNode price = find(d.path("decisions"), x -> x.path("question").asText().contains("12 euros"));
    assertThat(texts(price.path("options"), "")).containsExactly("12 euros", "15 euros");
    String ref = price.at("/sources/0").asText();
    assertThat(find(d.path("sources"), x -> x.path("ref").asText().equals(ref)).path("sheetId").asText()).isEqualTo(t.sheet("plan"));
  }

  @Test
  @Order(52)
  void proposesTasksCreatingNothingUntilConfirmed() {
    int versionBefore = boardContent().path("version").asInt();
    Api.Res res = t.editor().post(ai(t.ws(), "task-proposals"), Api.json());
    assertThat(res.status()).as(res.toString()).isEqualTo(200);
    JsonNode out = res.body();
    JsonNode survey = find(out.path("proposals"), p -> p.path("title").asText().toLowerCase().contains("pricing survey"));
    assertThat(survey).as(out.toString()).isNotNull();
    assertThat(survey.path("dueDate").asText()).isEqualTo("2027-01-20");
    assertThat(survey.path("dueDateBasis").asText()).isEqualTo("stated");
    assertThat(survey.at("/ownerSuggestion/userId").asText()).isEqualTo(t.editor().userId);
    assertThat(survey.at("/ownerSuggestion/name").asText()).isEqualTo(t.editorName());
    assertThat(survey.path("status").asText()).isEqualTo("proposed");
    assertThat(survey.path("requiresConfirmation").asBoolean()).isTrue();
    JsonNode venue = find(out.path("proposals"), p -> p.path("title").asText().toLowerCase().contains("venue"));
    assertThat(venue).isNotNull();
    assertThat(venue.path("dueDate").isNull()).isTrue();
    assertThat(venue.path("dueDateBasis").asText()).isEqualTo("not_stated");
    for (JsonNode p : out.path("proposals")) assertThat(p.path("sources").size()).isGreaterThan(0);
    // Nothing changed on the board.
    assertThat(boardContent().path("version").asInt()).isEqualTo(versionBefore);

    String id = survey.path("id").asText();
    java.util.function.Function<Api, Api.Res> accept = who -> who.post(ai(t.ws(), "task-proposals/" + id + "/accept"),
        Api.json("sheetId", t.sheet("board"), "columnId", ID.BOARD_TODO));
    assertThat(accept.apply(t.viewer()).status()).isEqualTo(403); // viewers cannot create tasks
    assertThat(accept.apply(t.admin()).status()).isEqualTo(404); // only the person who received the proposal
    assertThat(accept.apply(t.outsider()).status()).isEqualTo(404);
    Api.Res ok = accept.apply(t.editor());
    assertThat(ok.status()).as(ok.toString()).isEqualTo(200);
    assertThat(ok.body().path("created").asBoolean()).isTrue();
    assertThat(ok.body().path("taskId").asText()).isEqualTo(id);
    Api.Res again = accept.apply(t.editor());
    assertThat(again.body().path("created").asBoolean()).isFalse();
    assertThat(again.body().path("taskId").asText()).isEqualTo(id);
    List<JsonNode> created = new ArrayList<>();
    boardContent().at("/content/tasks").forEach(x -> {
      if (x.path("id").asText().equals(id)) created.add(x);
    });
    assertThat(created).hasSize(1);
    // The owner SUGGESTION was not applied: assigning is a separate explicit choice.
    assertThat(created.get(0).path("assigneeIds")).isEmpty();
    assertThat(created.get(0).path("dueDate").asText()).isEqualTo("2027-01-20");
    assertThat(count("SELECT count(*)::int FROM audit_events WHERE action = 'ai.task_proposal_accepted' AND workspace_id = ?::uuid", t.ws()))
        .isEqualTo(1);
  }

  @Test
  @Order(53)
  void anOwnerSuggestionThatIsNotAMemberIsDroppedAndADismissedProposalCannotBeAccepted() {
    AtomicReference<String> outsiderId = new AtomicReference<>(t.outsider().userId);
    override = (req, signal) -> {
      ChatProvider.Evidence e = req.evidence().stream().filter(x -> x.text().contains("venue")).findFirst().orElse(req.evidence().get(0));
      return Api.MAPPER.writeValueAsString(obj("tasks", List.of(obj("title", "Book the venue", "description", "Book the venue for kickoff",
          "ownerUserId", outsiderId.get(), "dueDate", "2027-05-05", "confidence", 0.9, "sources", List.of(e.ref())))));
    };
    JsonNode out = t.editor().post(ai(t.ws(), "task-proposals"), Api.json("focus", "book the venue")).body();
    override = null;
    assertThat(out.path("proposals")).as(out.toString()).hasSize(1);
    JsonNode p = out.at("/proposals/0");
    assertThat(p.path("ownerSuggestion").isNull()).isTrue();
    assertThat(p.path("dueDate").isNull()).isTrue(); // the date is not in the evidence
    assertThat(p.path("dueDateBasis").asText()).isEqualTo("not_stated");
    String id = p.path("id").asText();
    assertThat(t.editor().post(ai(t.ws(), "task-proposals/" + id + "/dismiss")).status()).isEqualTo(204);
    Api.Res res = t.editor().post(ai(t.ws(), "task-proposals/" + id + "/accept"), Api.json("sheetId", t.sheet("board"), "columnId", ID.BOARD_TODO));
    assertThat(res.status()).isEqualTo(409);
  }

  @Test
  @Order(54)
  void assigningOnAcceptStillGoesThroughMemberValidation() {
    JsonNode out = t.editor().post(ai(t.ws(), "task-proposals"), Api.json()).body();
    String id = out.at("/proposals/0/id").asText();
    Api.Res bad = t.editor().post(ai(t.ws(), "task-proposals/" + id + "/accept"),
        Api.json("sheetId", t.sheet("board"), "columnId", ID.BOARD_TODO, "assigneeIds", List.of(t.outsider().userId)));
    assertThat(bad.status()).isEqualTo(400);
    assertThat(bad.code()).isEqualTo("INVALID_ASSIGNEE");
    Api.Res good = t.editor().post(ai(t.ws(), "task-proposals/" + id + "/accept"),
        Api.json("sheetId", t.sheet("board"), "columnId", ID.BOARD_TODO, "assigneeIds", List.of(t.editor().userId)));
    assertThat(good.status()).as(good.toString()).isEqualTo(200);
  }

  @Test
  @Order(60)
  void statusReportsTheProvidersAndTheIndex() {
    Api.Res res = t.viewer().get(ai(t.ws(), "status"));
    assertThat(res.status()).isEqualTo(200);
    JsonNode s = res.body();
    assertThat(s.path("enabled").asBoolean()).isTrue();
    assertThat(s.path("providerKind").asText()).isEqualTo("fake");
    assertThat(s.path("embeddingModel").asText()).isEqualTo("fake-hash-256");
    assertThat(s.at("/index/indexedSheets").asInt()).isGreaterThanOrEqualTo(5);
  }
}
