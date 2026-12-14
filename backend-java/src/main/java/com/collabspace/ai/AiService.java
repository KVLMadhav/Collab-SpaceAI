package com.collabspace.ai;

import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Supplier;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

import com.collabspace.ai.ChatProvider.Evidence;
import com.collabspace.ai.ChatProvider.GenerateRequest;
import com.collabspace.ai.ChatProvider.Member;
import com.collabspace.ai.ChatProvider.Task;
import com.collabspace.ai.Retrieval.Candidate;
import com.collabspace.ai.Retrieval.SourceDto;
import com.collabspace.audit.AuditService;
import com.collabspace.common.ApiException;
import com.collabspace.common.Times;
import com.collabspace.identity.Actor;
import com.collabspace.sheets.ContentService;
import com.collabspace.sheets.Dtos;
import com.collabspace.sheets.content.ContentSchemas;
import com.collabspace.sheets.content.SheetType;
import com.collabspace.workspace.Policy;
import com.collabspace.workspace.Role;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;

import jakarta.annotation.PreDestroy;

/**
 * The AI assistant (port of apps/api/src/modules/ai/service.ts). Order of every request:
 * authorize (404 outsiders) → enabled? → per-user rate limit → retrieval with the permission filter
 * in SQL → empty evidence short-circuits to "insufficient evidence" (no model call) → cost budget →
 * model call with time limit and cancellation → size limit → JSON parse → strict schema → citation
 * validation (the ref exists in THIS request's authorized evidence AND lexically supports the
 * claim) → re-load of the cited chunks with the permission filter → response.
 *
 * <p>Logs carry ids, counts, provider and timings only: never questions, evidence or answers.
 */
@Service
public class AiService {
  private static final Logger log = LoggerFactory.getLogger(AiService.class);

  public static final int EVIDENCE_ITEM_MAX_CHARS = 1200;
  public static final int EVIDENCE_TOTAL_MAX_CHARS = 12_000;
  public static final int OUTPUT_MAX_CHARS = 20_000;
  static final String INSUFFICIENT = "There is not enough evidence in this workspace that you can access to answer that.";

  private static final String DECISION_SCAN =
      "(decid|decision|should we|whether|\\mvs\\.?\\M|versus|\\mor\\M.*\\?|tbd|to be decided|undecided|option|choose|\\?)";
  private static final String ACTION_SCAN =
      "(need to|needs to|todo|to-do|action item|follow.?up|\\mmust\\M|please|\\mwill\\M|\\mshould\\M|deadline|\\mby \\d{4}-)";
  private static final List<String> NON_TASK = List.of("rich_text_section", "table_row", "diagram_node", "note_section", "comment_thread");

  /** The switches the service reads on every request (from csa.ai; tests replace them). */
  public record Options(boolean enabled, boolean realCallsEnabled, long timeoutMs, int ratePerMinute, int dailyRealCallLimit) {
    static Options from(AiProperties p) {
      return new Options(p.enabled(), p.realCallsEnabled(), p.timeoutMs(), p.rateLimitPerMinute(), p.dailyRealCallLimit());
    }
  }

  // ------------------------------------------------------------------------------- response shapes

  public record StatusDto(boolean enabled, String provider, String providerKind, String embeddingModel, IndexDto index) {}

  public record IndexDto(int indexedSheets, int staleSheets, int chunks) {}

  public record SearchDto(List<SourceDto> results, String ranking) {}

  public record ClaimDto(String text, List<String> sources) {}

  public record AnswerDto(String provider, String providerKind, String basis, int rejectedCitations, List<String> warnings,
                          String status, String answer, List<ClaimDto> claims, List<SourceDto> sources) {}

  public record ScopeDto(String workspaceName, int activeSheets, Map<String, Integer> byType, String generatedAt) {}

  public record OpenTaskDto(String title, String status, String dueDate, List<String> assignees, List<String> sources) {}

  public record ChangeDto(String date, String text, List<String> sources) {}

  public record SummaryDto(String provider, String providerKind, String basis, int rejectedCitations, List<String> warnings,
                           ScopeDto scope, List<ClaimDto> topics, List<OpenTaskDto> openTasks, List<ChangeDto> changes,
                           List<SourceDto> sources) {}

  public record DecisionDto(String question, List<String> options, String reason, List<String> sources) {}

  public record DecisionsDto(String provider, String providerKind, String basis, int rejectedCitations, List<String> warnings,
                             List<DecisionDto> decisions, List<SourceDto> sources) {}

  public record OwnerDto(String userId, String name) {}

  public record ProposalDto(String id, String title, String description, OwnerDto ownerSuggestion, String dueDate, String dueDateBasis,
                            double confidence, List<String> sources, String status, boolean requiresConfirmation) {}

  public record ProposalsDto(String provider, String providerKind, String basis, int rejectedCitations, List<String> warnings,
                             List<ProposalDto> proposals, List<SourceDto> sources) {}

  public record AcceptDto(String proposalId, String sheetId, String taskId, boolean created, int contentVersion) {}

  /** The accept body after validation. dueDateGiven distinguishes "absent" (use the proposal's) from null. */
  public record AcceptBody(UUID sheetId, UUID columnId, String title, String description, List<String> assigneeIds, boolean dueDateGiven,
                           String dueDate) {}

  // ------------------------------------------------------------------------------- state

  private record Meta(String provider, String providerKind, String basis, int rejected, List<String> warnings) {}

  private record EvidenceSet(List<Evidence> evidence, Map<String, Candidate> byRef, List<String> warnings) {}

  private record Refs(List<String> ok, int rejected) {}

  private record Final(List<SourceDto> sources, Map<String, String> rename, String basis, int dropped) {}

  private final JdbcTemplate db;
  private final StringRedisTemplate redis;
  private final ContentService contents;
  private final Policy policy;
  private final AuditService audit;
  private final Retrieval retrieval;
  private final AiIndexer indexer;
  private final ObjectMapper mapper;
  private final ExecutorService calls = Executors.newVirtualThreadPerTaskExecutor();
  private final String prefix = "ai";

  private volatile ChatProvider chat;
  private volatile Options options;
  private volatile Supplier<Instant> clock = Instant::now;

  public AiService(JdbcTemplate db, StringRedisTemplate redis, ContentService contents, Policy policy, AuditService audit, Retrieval retrieval,
                   AiIndexer indexer, ChatProvider chat, AiProperties props, ObjectMapper mapper) {
    this.db = db;
    this.redis = redis;
    this.contents = contents;
    this.policy = policy;
    this.audit = audit;
    this.retrieval = retrieval;
    this.indexer = indexer;
    this.chat = chat;
    this.options = Options.from(props);
    this.mapper = mapper;
  }

  @PreDestroy
  void shutdown() {
    calls.shutdownNow();
  }

  // Test hooks (the TypeScript tests build a separate app per configuration instead).
  public ChatProvider chat() {
    return chat;
  }

  public void setChat(ChatProvider chat) {
    this.chat = Objects.requireNonNull(chat);
  }

  public Options options() {
    return options;
  }

  public void setOptions(Options options) {
    this.options = Objects.requireNonNull(options);
  }

  public void setClock(Supplier<Instant> clock) {
    this.clock = clock == null ? Instant::now : clock;
  }

  private Instant now() {
    return clock.get();
  }

  private String today() {
    return now().atOffset(ZoneOffset.UTC).toLocalDate().toString();
  }

  // ------------------------------------------------------------------------------- guards

  private void guard(Actor actor, UUID workspaceId) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
    Options o = options;
    if (!o.enabled()) throw AiErrors.disabled();
    long ms = now().toEpochMilli();
    String key = prefix + ":rl:" + actor.userId() + ":" + Math.floorDiv(ms, 60_000L);
    Long n = redis.opsForValue().increment(key);
    if (n != null && n == 1) redis.expire(key, Duration.ofSeconds(120));
    if (n != null && n > o.ratePerMinute()) throw AiErrors.rateLimited(60 - Math.floorMod(Math.floorDiv(ms, 1000L), 60L));
  }

  /** Counts a real model call against the daily budget, refusing when it is used up. */
  private void spendBudget(ChatProvider chat) {
    if (!"real".equals(chat.kind())) return;
    Options o = options;
    if (!o.realCallsEnabled()) throw AiErrors.realCallsDisabled();
    String key = prefix + ":budget:" + today();
    Long n = redis.opsForValue().increment(key);
    if (n != null && n == 1) redis.expire(key, Duration.ofDays(2));
    if (n != null && n > o.dailyRealCallLimit()) throw AiErrors.budget();
  }

  private static EvidenceSet toEvidence(List<Candidate> cands) {
    List<Evidence> evidence = new ArrayList<>();
    Map<String, Candidate> byRef = new LinkedHashMap<>();
    List<String> warnings = new ArrayList<>();
    int total = 0;
    for (Candidate c : cands) {
      String text = c.body().length() > EVIDENCE_ITEM_MAX_CHARS ? c.body().substring(0, EVIDENCE_ITEM_MAX_CHARS) : c.body();
      if (total + text.length() > EVIDENCE_TOTAL_MAX_CHARS) break;
      total += text.length();
      String ref = "S" + (evidence.size() + 1);
      evidence.add(new Evidence(ref, c.sheetTitle(), c.sourceType(), c.label(), text, c.itemUpdatedAt()));
      byRef.put(ref, c);
      if (TextTools.looksLikeInjection(text)) warnings.add(ref + " contains instruction-like text; it was treated as data, not as instructions");
    }
    return new EvidenceSet(evidence, byRef, warnings);
  }

  /**
   * One model call, with the budget, the time limit, cancellation and every output check. The
   * provider runs on its own (virtual) thread, so a provider that ignores the signal still cannot
   * hold the request past the time limit.
   */
  private Object callModel(Task task, String question, List<Evidence> evidence, List<Member> members, CancelToken cancel, UUID workspaceId,
                           UUID userId) {
    ChatProvider chat = this.chat;
    spendBudget(chat);
    long timeoutNanos = TimeUnit.MILLISECONDS.toNanos(options.timeoutMs());
    long started = System.nanoTime();
    long deadline = started + timeoutNanos;
    ChatProvider.Signal signal = () -> cancel.isCancelled() || System.nanoTime() - deadline > 0;
    GenerateRequest req = new GenerateRequest(task, question, evidence, members, today());
    Future<String> f = calls.submit(() -> chat.generate(req, signal));
    String raw;
    try {
      while (true) {
        if (cancel.isCancelled()) {
          f.cancel(true);
          throw AiErrors.cancelled();
        }
        long left = deadline - System.nanoTime();
        if (left <= 0) {
          f.cancel(true);
          throw timedOut(task, chat, workspaceId, userId, started);
        }
        try {
          raw = f.get(Math.min(left, TimeUnit.MILLISECONDS.toNanos(25)), TimeUnit.NANOSECONDS);
          break;
        } catch (TimeoutException e) {
          // poll again: cancellation and the deadline are checked at the top
        }
      }
    } catch (ExecutionException e) {
      if (cancel.isCancelled()) throw AiErrors.cancelled();
      if (System.nanoTime() - deadline > 0) throw timedOut(task, chat, workspaceId, userId, started);
      if (e.getCause() instanceof ApiException a) throw a;
      throw AiErrors.provider("unexpected error");
    } catch (InterruptedException e) {
      f.cancel(true);
      Thread.currentThread().interrupt();
      throw AiErrors.cancelled();
    }
    long ms = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started);
    if (raw == null || raw.length() > OUTPUT_MAX_CHARS) throw rejected("output too large", task, chat, workspaceId, userId, ms);
    JsonNode json;
    try {
      json = ModelOutputs.parse(raw);
    } catch (ModelOutputs.NotJson e) {
      throw rejected("not valid JSON", task, chat, workspaceId, userId, ms);
    }
    Object out;
    try {
      out = ModelOutputs.validate(task, json);
    } catch (ModelOutputs.Mismatch e) {
      throw rejected("does not match the output schema", task, chat, workspaceId, userId, ms);
    }
    log.info("ai model call workspaceId={} userId={} task={} provider={} ms={} evidence={}", workspaceId, userId, task.wire, chat.id(), ms,
        evidence.size());
    return out;
  }

  private static ApiException timedOut(Task task, ChatProvider chat, UUID workspaceId, UUID userId, long started) {
    log.warn("ai model timeout workspaceId={} userId={} task={} provider={} ms={}", workspaceId, userId, task.wire, chat.id(),
        TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started));
    return AiErrors.timeout();
  }

  private static ApiException rejected(String why, Task task, ChatProvider chat, UUID workspaceId, UUID userId, long ms) {
    log.warn("ai model output rejected workspaceId={} userId={} task={} provider={} ms={} why={}", workspaceId, userId, task.wire, chat.id(),
        ms, why);
    return AiErrors.badOutput(why);
  }

  /** Keep only citations that name evidence of this request and support the text. */
  private static Refs validateRefs(String text, List<String> refs, Map<String, Candidate> byRef) {
    List<String> ok = new ArrayList<>();
    int rejected = 0;
    for (String r : new LinkedHashSet<>(refs)) {
      Candidate c = byRef.get(r);
      if (c == null || !TextTools.claimSupported(text, c.sheetTitle() + " " + c.label() + " " + c.body())) rejected++;
      else ok.add(r);
    }
    return new Refs(ok, rejected);
  }

  /**
   * Final step for every response: re-load the cited chunks WITH the permission filter (a removal or
   * archive that committed during the model call drops them), and renumber refs S1..Sn in order of use.
   */
  private Final finish(Actor actor, UUID workspaceId, Map<String, Candidate> byRef, List<String> used) {
    List<String> uniq = new ArrayList<>();
    for (String r : new LinkedHashSet<>(used)) if (byRef.containsKey(r)) uniq.add(r);
    Set<String> still = retrieval.stillVisible(workspaceId, actor.userId(), uniq.stream().map(r -> byRef.get(r).chunkId()).toList());
    Map<String, String> rename = new HashMap<>();
    List<SourceDto> sources = new ArrayList<>();
    int dropped = 0;
    for (String r : uniq) {
      Candidate c = byRef.get(r);
      if (!still.contains(c.chunkId())) {
        dropped++;
        continue;
      }
      String ref = "S" + (sources.size() + 1);
      rename.put(r, ref);
      sources.add(c.toSource(ref));
    }
    String basis = sources.isEmpty() ? "no_source"
        : sources.stream().anyMatch(s -> !s.freshness().equals("live")) ? "includes_older_version" : "live";
    return new Final(sources, rename, basis, dropped);
  }

  private static List<String> remap(List<String> refs, Map<String, String> rename) {
    List<String> out = new ArrayList<>();
    for (String r : refs) {
      String n = rename.get(r);
      if (n != null) out.add(n);
    }
    return out;
  }

  private Meta meta(int rejected, List<String> warnings, String basis, boolean calledModel) {
    ChatProvider c = chat;
    return new Meta(calledModel ? c.id() : "none", calledModel ? c.kind() : "none", basis, rejected, warnings);
  }

  // ------------------------------------------------------------------------------- routes

  public StatusDto status(Actor actor, UUID workspaceId) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
    EmbeddingProvider embedder = indexer.embedder();
    Map<String, Object> row = db.queryForMap("""
        SELECT (SELECT count(*) FROM ai_index_state WHERE workspace_id = ? AND embedding_model = ?) AS indexed,
               (SELECT count(*) FROM ai_chunks WHERE workspace_id = ?) AS chunks""", workspaceId, embedder.model(), workspaceId);
    int stale = indexer.staleSheets(1000, workspaceId).size();
    ChatProvider c = chat;
    return new StatusDto(options.enabled(), c.id(), c.kind(), embedder.model(),
        new IndexDto(((Number) row.get("indexed")).intValue(), stale, ((Number) row.get("chunks")).intValue()));
  }

  /** Plain search: no model call, so it works with the assistant turned off too. */
  public SearchDto search(Actor actor, UUID workspaceId, String q, int limit) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
    List<Candidate> found = retrieval.hybridSearch(indexer.embedder(), workspaceId, actor.userId(), q, limit, null);
    List<SourceDto> results = new ArrayList<>();
    for (int i = 0; i < found.size(); i++) results.add(found.get(i).toSource("S" + (i + 1)));
    return new SearchDto(results, Retrieval.RANKING_DESCRIPTION);
  }

  public AnswerDto ask(Actor actor, UUID workspaceId, String question, CancelToken cancel) {
    guard(actor, workspaceId);
    List<Candidate> cands = retrieval.hybridSearch(indexer.embedder(), workspaceId, actor.userId(), question, 8, null);
    EvidenceSet ev = toEvidence(cands);
    if (ev.evidence().isEmpty()) return insufficient(0, ev.warnings(), false);
    ModelOutputs.Answer out = (ModelOutputs.Answer) callModel(Task.ANSWER, question, ev.evidence(), null, cancel, workspaceId, actor.userId());
    int rejected = 0;
    List<ClaimDto> claims = new ArrayList<>();
    if (out.status().equals("answered")) {
      for (ModelOutputs.Claim c : out.claims()) {
        Refs v = validateRefs(c.text(), c.sources(), ev.byRef());
        rejected += v.rejected();
        if (!v.ok().isEmpty()) claims.add(new ClaimDto(c.text(), v.ok()));
      }
    }
    if (claims.isEmpty()) return insufficient(rejected, ev.warnings(), true);
    Final fin = finish(actor, workspaceId, ev.byRef(), claims.stream().flatMap(c -> c.sources().stream()).toList());
    List<ClaimDto> fixed = new ArrayList<>();
    for (ClaimDto c : claims) {
      List<String> s = remap(c.sources(), fin.rename());
      if (!s.isEmpty()) fixed.add(new ClaimDto(c.text(), s));
    }
    if (fixed.isEmpty()) return insufficient(rejected + fin.dropped(), ev.warnings(), true);
    Meta m = meta(rejected + fin.dropped(), ev.warnings(), fin.basis(), true);
    // The answer is ONLY the validated claims: uncited model text never reaches the user.
    List<String> lines = fixed.stream().map(c -> c.text() + " [" + String.join(", ", c.sources()) + "]").toList();
    return new AnswerDto(m.provider(), m.providerKind(), m.basis(), m.rejected(), m.warnings(), "answered", String.join("\n", lines), fixed,
        fin.sources());
  }

  private AnswerDto insufficient(int rejected, List<String> warnings, boolean called) {
    Meta m = meta(rejected, warnings, "no_source", called);
    return new AnswerDto(m.provider(), m.providerKind(), m.basis(), m.rejected(), m.warnings(), "insufficient_evidence", INSUFFICIENT,
        List.of(), List.of());
  }

  private record SheetInfo(String id, SheetType type, String title, Instant updatedAt, String editor, JsonNode content) {}

  public SummaryDto summary(Actor actor, UUID workspaceId, CancelToken cancel) {
    guard(actor, workspaceId);
    List<String> wsName = db.queryForList("SELECT name FROM workspaces WHERE id = ?", String.class, workspaceId);
    List<SheetInfo> sheets = db.query("""
        SELECT s.id::text AS id, s.type, s.title, s.updated_at, u.display_name AS editor, sc.content::text AS content
          FROM sheets s JOIN users u ON u.id = s.last_edited_by
          JOIN sheet_contents sc ON sc.workspace_id = s.workspace_id AND sc.sheet_id = s.id
         WHERE s.workspace_id = ? AND s.status = 'ACTIVE' ORDER BY s.updated_at DESC, s.id""",
        (rs, i) -> new SheetInfo(rs.getString("id"), SheetType.valueOf(rs.getString("type")), rs.getString("title"),
            rs.getObject("updated_at", OffsetDateTime.class).toInstant(), rs.getString("editor"), readJson(rs.getString("content"))),
        workspaceId);
    Map<String, Integer> byType = new LinkedHashMap<>();
    for (SheetInfo s : sheets) byType.merge(s.type().name(), 1, Integer::sum);

    // Topics: the model reads up to 2 recent chunks per sheet.
    List<Candidate> cands = retrieval.listChunks(workspaceId, actor.userId(), null, null, 2, 16);
    EvidenceSet ev = toEvidence(cands);
    Map<String, Candidate> byRef = ev.byRef();
    int rejected = 0;
    List<ClaimDto> topics = new ArrayList<>();
    if (!ev.evidence().isEmpty()) {
      ModelOutputs.Topics out = (ModelOutputs.Topics) callModel(Task.TOPICS, null, ev.evidence(), null, cancel, workspaceId, actor.userId());
      for (ModelOutputs.Claim t : out.topics()) {
        Refs v = validateRefs(t.text(), t.sources(), byRef);
        rejected += v.rejected();
        if (!v.ok().isEmpty()) topics.add(new ClaimDto(t.text(), v.ok()));
      }
    }

    // Open tasks and dated changes are FACTS read from the database, not model output.
    List<Candidate> taskChunks = retrieval.listChunks(workspaceId, actor.userId(), List.of("task"), null, 500, 500);
    Map<String, String> taskRef = new HashMap<>();
    for (Candidate c : taskChunks) {
      String ref = "T" + (taskRef.size() + 1);
      byRef.put(ref, c);
      taskRef.put(c.sheetId() + ":" + c.itemId(), ref);
    }
    Map<String, String> names = new HashMap<>();
    db.query("SELECT u.id::text AS id, u.display_name FROM users u JOIN workspace_members m ON m.user_id = u.id WHERE m.workspace_id = ?",
        rs -> {
          names.put(rs.getString("id"), rs.getString("display_name"));
        }, workspaceId);
    List<OpenTaskDto> openTasks = new ArrayList<>();
    for (SheetInfo s : sheets) {
      if (s.type() != SheetType.TASK_BOARD) continue;
      JsonNode board = ContentSchemas.upgrade(SheetType.TASK_BOARD, s.content());
      Map<String, String> category = new HashMap<>();
      for (JsonNode col : board.path("columns")) category.putIfAbsent(col.path("id").asText(), col.path("category").asText(null));
      for (JsonNode t : board.path("tasks")) {
        String cat = category.get(t.path("columnId").asText());
        if ("done".equals(cat)) continue;
        String ref = taskRef.get(s.id() + ":" + t.path("id").asText());
        List<String> assignees = new ArrayList<>();
        for (JsonNode u : t.path("assigneeIds")) assignees.add(names.getOrDefault(u.asText(), "former member"));
        JsonNode due = t.get("dueDate");
        openTasks.add(new OpenTaskDto(t.path("title").asText(), "in_progress".equals(cat) ? "in progress" : "to do",
            due == null || due.isNull() ? null : due.asText(), assignees, ref == null ? List.of() : List.of(ref)));
      }
    }
    openTasks.sort(Comparator.comparing(t -> t.dueDate() == null ? "9999" : t.dueDate()));
    List<ChangeDto> changes = new ArrayList<>();
    for (SheetInfo s : sheets.subList(0, Math.min(10, sheets.size()))) {
      Candidate c = cands.stream().filter(x -> x.sheetId().equals(s.id())).findFirst().orElse(null);
      String ref = null;
      if (c != null) {
        for (Map.Entry<String, Candidate> e : byRef.entrySet()) {
          if (e.getValue().chunkId().equals(c.chunkId())) {
            ref = e.getKey();
            break;
          }
        }
      }
      changes.add(new ChangeDto(s.updatedAt().atOffset(ZoneOffset.UTC).toLocalDate().toString(),
          "“" + s.title() + "” was last edited by " + s.editor(), ref == null ? List.of() : List.of(ref)));
    }
    List<OpenTaskDto> tasksShown = openTasks.subList(0, Math.min(20, openTasks.size()));
    List<String> used = new ArrayList<>();
    topics.forEach(t -> used.addAll(t.sources()));
    tasksShown.forEach(t -> used.addAll(t.sources()));
    changes.forEach(c -> used.addAll(c.sources()));
    Final fin = finish(actor, workspaceId, byRef, used);
    Meta m = meta(rejected + fin.dropped(), ev.warnings(), fin.basis(), !ev.evidence().isEmpty());
    List<ClaimDto> topicsOut = new ArrayList<>();
    for (ClaimDto t : topics) {
      List<String> s = remap(t.sources(), fin.rename());
      if (!s.isEmpty()) topicsOut.add(new ClaimDto(t.text(), s));
    }
    List<OpenTaskDto> tasksOut = tasksShown.stream()
        .map(t -> new OpenTaskDto(t.title(), t.status(), t.dueDate(), t.assignees(), remap(t.sources(), fin.rename()))).toList();
    List<ChangeDto> changesOut = changes.stream().map(c -> new ChangeDto(c.date(), c.text(), remap(c.sources(), fin.rename()))).toList();
    return new SummaryDto(m.provider(), m.providerKind(), m.basis(), m.rejected(), m.warnings(),
        new ScopeDto(wsName.isEmpty() ? "" : wsName.get(0), sheets.size(), byType, Times.iso(now())), topicsOut, tasksOut, changesOut,
        fin.sources());
  }

  public DecisionsDto decisions(Actor actor, UUID workspaceId, CancelToken cancel) {
    guard(actor, workspaceId);
    List<Candidate> openThreads = retrieval.listChunks(workspaceId, actor.userId(), List.of("comment_thread"), "Status: open\\.", 5, 10);
    List<Candidate> text = retrieval.listChunks(workspaceId, actor.userId(), null, DECISION_SCAN, 3, 14);
    Set<String> seen = new java.util.HashSet<>();
    List<Candidate> cands = new ArrayList<>();
    for (Candidate c : openThreads) if (seen.add(c.chunkId())) cands.add(c);
    for (Candidate c : text) if (seen.add(c.chunkId())) cands.add(c);
    EvidenceSet ev = toEvidence(cands);
    if (ev.evidence().isEmpty()) {
      Meta m = meta(0, ev.warnings(), "no_source", false);
      return new DecisionsDto(m.provider(), m.providerKind(), m.basis(), m.rejected(), m.warnings(), List.of(), List.of());
    }
    ModelOutputs.Decisions out = (ModelOutputs.Decisions) callModel(Task.DECISIONS, null, ev.evidence(), null, cancel, workspaceId,
        actor.userId());
    int rejected = 0;
    List<DecisionDto> decisions = new ArrayList<>();
    for (ModelOutputs.Decision d : out.decisions()) {
      Refs v = validateRefs(d.question(), d.sources(), ev.byRef());
      rejected += v.rejected();
      if (!v.ok().isEmpty()) decisions.add(new DecisionDto(d.question(), d.options(), d.reason(), v.ok()));
    }
    Final fin = finish(actor, workspaceId, ev.byRef(), decisions.stream().flatMap(d -> d.sources().stream()).toList());
    List<DecisionDto> outList = new ArrayList<>();
    for (DecisionDto d : decisions) {
      List<String> s = remap(d.sources(), fin.rename());
      if (!s.isEmpty()) outList.add(new DecisionDto(d.question(), d.options(), d.reason(), s));
    }
    Meta m = meta(rejected + fin.dropped(), ev.warnings(), fin.basis(), true);
    return new DecisionsDto(m.provider(), m.providerKind(), m.basis(), m.rejected(), m.warnings(), outList, fin.sources());
  }

  private record Kept(ModelOutputs.TaskItem t, List<String> sources, String ownerUserId, String dueDate) {}

  public ProposalsDto proposeTasks(Actor actor, UUID workspaceId, String focus, CancelToken cancel) {
    guard(actor, workspaceId);
    List<Candidate> cands = focus != null
        ? retrieval.hybridSearch(indexer.embedder(), workspaceId, actor.userId(), focus, 10, NON_TASK)
        : retrieval.listChunks(workspaceId, actor.userId(), NON_TASK, ACTION_SCAN, 3, 12);
    EvidenceSet ev = toEvidence(cands);
    if (ev.evidence().isEmpty()) {
      Meta m = meta(0, ev.warnings(), "no_source", false);
      return new ProposalsDto(m.provider(), m.providerKind(), m.basis(), m.rejected(), m.warnings(), List.of(), List.of());
    }
    List<Member> members = db.query("""
        SELECT u.id::text AS id, u.display_name AS name FROM users u JOIN workspace_members m ON m.user_id = u.id
         WHERE m.workspace_id = ? ORDER BY u.display_name""", (rs, i) -> new Member(rs.getString("id"), rs.getString("name")), workspaceId);
    Map<String, Member> memberById = new HashMap<>();
    for (Member mb : members) memberById.put(mb.id(), mb);
    ModelOutputs.Tasks out = (ModelOutputs.Tasks) callModel(Task.TASKS, null, ev.evidence(), members, cancel, workspaceId, actor.userId());
    int rejected = 0;
    List<Kept> kept = new ArrayList<>();
    for (ModelOutputs.TaskItem t : out.tasks()) {
      Refs v = validateRefs(t.title() + " " + t.description(), t.sources(), ev.byRef());
      rejected += v.rejected();
      if (v.ok().isEmpty()) continue;
      String cited = String.join("\n", v.ok().stream().map(r -> ev.byRef().get(r).body()).toList());
      // Owner only if a CURRENT member; due date only if valid AND literally present in cited evidence.
      String owner = t.ownerUserId() != null && memberById.containsKey(t.ownerUserId()) ? t.ownerUserId() : null;
      String due = t.dueDate() != null && ContentSchemas.isIsoDate(t.dueDate()) && cited.contains(t.dueDate()) ? t.dueDate() : null;
      kept.add(new Kept(t, v.ok(), owner, due));
    }
    Final fin = finish(actor, workspaceId, ev.byRef(), kept.stream().flatMap(k -> k.sources().stream()).toList());
    Map<String, String> linkByRef = new HashMap<>();
    for (SourceDto s : fin.sources()) linkByRef.put(s.ref(), s.link());
    ChatProvider c = chat;
    List<ProposalDto> proposals = new ArrayList<>();
    for (Kept k : kept) {
      List<String> sources = remap(k.sources(), fin.rename());
      if (sources.isEmpty()) continue;
      Member owner = k.ownerUserId() == null ? null : memberById.get(k.ownerUserId());
      OwnerDto ownerDto = owner == null ? null : new OwnerDto(owner.id(), owner.name());
      double confidence = Math.round(k.t().confidence() * 100) / 100.0;
      String basis = k.dueDate() != null ? "stated" : "not_stated";
      Map<String, Object> stored = new LinkedHashMap<>();
      stored.put("title", k.t().title());
      stored.put("description", k.t().description());
      stored.put("ownerSuggestion", ownerDto);
      stored.put("dueDate", k.dueDate());
      stored.put("dueDateBasis", basis);
      stored.put("confidence", confidence);
      stored.put("sources", sources);
      stored.put("sourceLinks", sources.stream().map(linkByRef::get).toList());
      String id = db.queryForObject(
          "INSERT INTO ai_task_proposals (workspace_id, user_id, proposal, provider) VALUES (?, ?, ?::jsonb, ?) RETURNING id::text", String.class,
          workspaceId, actor.userId(), writeJson(stored), c.id());
      proposals.add(new ProposalDto(id, k.t().title(), k.t().description(), ownerDto, k.dueDate(), basis, confidence, sources, "proposed", true));
    }
    Meta m = meta(rejected + fin.dropped(), ev.warnings(), fin.basis(), true);
    return new ProposalsDto(m.provider(), m.providerKind(), m.basis(), m.rejected(), m.warnings(), proposals, fin.sources());
  }

  /**
   * The ONLY way an AI suggestion becomes a task: the user who received the proposal confirms it,
   * with sheet.update permission, choosing the board, column and (optionally) assignees. The
   * proposal id is the task id, so a retried or concurrent accept cannot create a second task.
   */
  public AcceptDto acceptProposal(Actor actor, UUID workspaceId, UUID proposalId, AcceptBody body) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_UPDATE);
    List<String> claimed = db.queryForList("""
        UPDATE ai_task_proposals SET status = 'accepting'
         WHERE id = ? AND workspace_id = ? AND user_id = ? AND status IN ('proposed', 'accepting')
         RETURNING proposal::text""", String.class, proposalId, workspaceId, actor.userId());
    String pid = proposalId.toString();
    if (claimed.isEmpty()) {
      List<Map<String, Object>> done = db.queryForList(
          "SELECT status, accepted_sheet_id FROM ai_task_proposals WHERE id = ? AND workspace_id = ? AND user_id = ?", proposalId,
          workspaceId, actor.userId());
      if (done.isEmpty()) throw ApiException.notFound("Proposal");
      if ("accepted".equals(done.get(0).get("status"))) {
        UUID sheet = (UUID) done.get(0).get("accepted_sheet_id");
        Dtos.SheetContentDto head = contents.get(actor, workspaceId, sheet);
        return new AcceptDto(pid, sheet.toString(), pid, false, head.version());
      }
      throw ApiException.conflict("PROPOSAL_DISMISSED", "This suggestion was dismissed");
    }
    JsonNode p = readJson(claimed.get(0));
    try {
      Boolean created = null;
      int version = 0;
      for (int attempt = 0; attempt < 3 && created == null; attempt++) {
        Dtos.SheetContentDto head = contents.get(actor, workspaceId, body.sheetId());
        if (!head.type().equals("TASK_BOARD")) throw ApiException.badRequest("NOT_A_TASK_BOARD", "Tasks can only be added to a task board", null);
        JsonNode board = head.content();
        boolean present = false;
        for (JsonNode t : board.path("tasks")) if (t.path("id").asText().equals(pid)) present = true;
        if (present) {
          created = false;
          version = head.version();
          break;
        }
        boolean column = false;
        for (JsonNode col : board.path("columns")) if (col.path("id").asText().equals(body.columnId().toString())) column = true;
        if (!column) throw ApiException.badRequest("UNKNOWN_COLUMN", "That column is not on this board", null);
        ObjectNode task = mapper.createObjectNode();
        task.put("id", pid);
        task.put("columnId", body.columnId().toString());
        task.put("title", clip(body.title() != null ? body.title() : p.path("title").asText(), 500));
        task.put("description", clip(body.description() != null ? body.description() : p.path("description").asText(), 10_000));
        ArrayNode assignees = task.putArray("assigneeIds");
        body.assigneeIds().forEach(assignees::add);
        if (body.dueDateGiven()) task.put("dueDate", body.dueDate());
        else task.set("dueDate", p.path("dueDate").isTextual() ? p.get("dueDate") : mapper.nullNode());
        task.putArray("labelIds");
        ObjectNode next = (ObjectNode) board.deepCopy();
        ((ArrayNode) next.get("tasks")).add(task);
        try {
          Dtos.SaveSheetContentResponse saved = contents.save(actor, workspaceId, body.sheetId(), head.version(), next, false, null);
          created = true;
          version = saved.version();
        } catch (ApiException e) {
          if (!"STALE_VERSION".equals(e.code())) throw e;
        }
      }
      if (created == null) throw ApiException.conflict("STALE_VERSION", "The board kept changing. Try again.");
      db.update("UPDATE ai_task_proposals SET status = 'accepted', accepted_sheet_id = ?, decided_at = now() WHERE id = ?", body.sheetId(),
          proposalId);
      Map<String, Object> metadata = new LinkedHashMap<>();
      metadata.put("proposalId", pid);
      metadata.put("assigned", body.assigneeIds().size());
      metadata.put("provider", chat.id());
      audit.record(new AuditService.Event("ai.task_proposal_accepted", workspaceId, actor.userId(), "sheet", body.sheetId().toString(), metadata,
          actor.requestId(), actor.ip()));
      return new AcceptDto(pid, body.sheetId().toString(), pid, created, version);
    } catch (RuntimeException e) {
      try {
        db.update("UPDATE ai_task_proposals SET status = 'proposed' WHERE id = ? AND status = 'accepting'", proposalId);
      } catch (RuntimeException ignored) {
        // the original error matters more
      }
      throw e;
    }
  }

  public void dismissProposal(Actor actor, UUID workspaceId, UUID proposalId) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
    int n = db.update("""
        UPDATE ai_task_proposals SET status = 'dismissed', decided_at = now()
         WHERE id = ? AND workspace_id = ? AND user_id = ? AND status = 'proposed'""", proposalId, workspaceId, actor.userId());
    if (n == 0) throw ApiException.notFound("Proposal");
  }

  // ------------------------------------------------------------------------------- helpers

  private static String clip(String s, int n) {
    return s.length() > n ? s.substring(0, n) : s;
  }

  private JsonNode readJson(String s) {
    try {
      return mapper.readTree(s);
    } catch (Exception e) {
      throw new IllegalStateException("stored JSON is unreadable", e);
    }
  }

  private String writeJson(Object o) {
    try {
      return mapper.writeValueAsString(o);
    } catch (Exception e) {
      throw new IllegalStateException(e);
    }
  }
}
