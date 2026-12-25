package com.collabspace.ai;

import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import com.collabspace.discussion.Anchors;
import com.collabspace.sheets.content.ContentSchemas;
import com.collabspace.sheets.content.SheetType;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

/**
 * Background indexer. Idempotent by design: a sheet is
 * (re)indexed when the FINGERPRINT of what retrieval should see (head checksum, title, discussion
 * state, embedding model) differs from the stored one. Running it twice, on two instances, or after
 * a crash converges to the same index:
 *
 * <ul>
 *   <li>candidates are found by comparing fingerprints, so a committed change is picked up on the
 *       next poll (no hook can be missed, including live-editing snapshots and restores);</li>
 *   <li>a sheet is read in one short transaction, embedded with NO transaction open (a slow model must not
 *       hold a database connection), and replaced in a second one (delete its chunks, insert the new ones,
 *       store the fingerprint that was read), guarded by a per-sheet advisory lock so two workers never interleave;</li>
 *   <li>a result that is older than the stored one, or equal to it, is dropped. If the sheet changed while the model
 *       ran, the stored fingerprint no longer matches and the next poll indexes it again. Two instances may
 *       therefore embed the same sheet twice; that costs time, never correctness;</li>
 *   <li>deleted sheets disappear through ON DELETE CASCADE; archived sheets stay indexed but are
 *       filtered out at query time (so un-archiving needs no re-index).</li>
 * </ul>
 *
 * Only counts, ids and durations are logged, never content.
 */
public class AiIndexer {
  private static final Logger log = LoggerFactory.getLogger(AiIndexer.class);

  /** The first placeholder is the embedding model. */
  public static final String FINGERPRINT_SQL = """
      md5(concat_ws('|', sc.checksum, s.title, ?::text,
        (SELECT count(*)::text || ':' || count(t.resolved_at)::text || ':' ||
                coalesce(max(greatest(t.updated_at, t.resolved_at, c.created_at, c.edited_at, c.deleted_at))::text, '-')
           FROM comment_threads t LEFT JOIN comments c ON c.thread_id = t.id
          WHERE t.workspace_id = s.workspace_id AND t.sheet_id = s.id),
        (SELECT count(*)::text FROM comments c2 JOIN comment_threads t2 ON t2.id = c2.thread_id
          WHERE t2.workspace_id = s.workspace_id AND t2.sheet_id = s.id AND c2.deleted_at IS NULL)))""";

  public record Stale(UUID id, UUID workspaceId, String fp) {}

  public record RunResult(int indexed, int skipped, int failed, int chunks) {}

  private record Backoff(long until, int failures) {}

  private final JdbcTemplate db;
  private final TransactionTemplate readTx;
  private final TransactionTemplate writeTx;
  private final EmbeddingProvider embedder;
  private final ObjectMapper mapper;
  private final int batchSize;
  private final Map<UUID, Backoff> backoff = new ConcurrentHashMap<>();
  private final ExecutorService runner;
  private final ScheduledExecutorService timer;
  private ScheduledFuture<?> poll;
  private boolean running;
  private boolean again;
  private volatile boolean stopped;

  public AiIndexer(JdbcTemplate db, PlatformTransactionManager txm, EmbeddingProvider embedder, ObjectMapper mapper, int batchSize) {
    this.db = db;
    this.readTx = new TransactionTemplate(txm);
    this.readTx.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
    this.readTx.setReadOnly(true);
    this.writeTx = new TransactionTemplate(txm);
    this.embedder = embedder;
    this.mapper = mapper;
    this.batchSize = batchSize;
    this.runner = Executors.newSingleThreadExecutor(r -> daemon(r, "ai-indexer"));
    this.timer = Executors.newSingleThreadScheduledExecutor(r -> daemon(r, "ai-indexer-poll"));
  }

  private static Thread daemon(Runnable r, String name) {
    Thread t = new Thread(r, name);
    t.setDaemon(true);
    return t;
  }

  public EmbeddingProvider embedder() {
    return embedder;
  }

  /** Poll every pollMs; also runs after kick(). */
  public synchronized void start(long pollMs) {
    stopped = false;
    if (poll == null) poll = timer.scheduleWithFixedDelay(this::kick, 0, pollMs, TimeUnit.MILLISECONDS);
  }

  /** Ask for an earlier run (after a write). Coalesces concurrent calls. */
  public void kick() {
    synchronized (this) {
      if (stopped) return;
      if (running) {
        again = true;
        return;
      }
      running = true;
    }
    runner.execute(() -> {
      try {
        runOnce(null);
      } catch (RuntimeException e) {
        log.warn("ai indexer run failed ({})", e.getClass().getSimpleName());
      } finally {
        boolean rerun;
        synchronized (this) {
          running = false;
          rerun = again;
          again = false;
        }
        if (rerun) kick();
      }
    });
  }

  public void stop() {
    synchronized (this) {
      stopped = true;
      if (poll != null) poll.cancel(false);
      poll = null;
    }
    timer.shutdownNow();
    runner.shutdown();
    try {
      runner.awaitTermination(5, TimeUnit.SECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }

  /** Sheets whose stored fingerprint differs from their current one. Optional workspace filter for tests and status. */
  public List<Stale> staleSheets(int limit, UUID workspaceId) {
    return db.query("""
        SELECT * FROM (
          SELECT s.id, s.workspace_id, %s AS fp, st.fingerprint AS old
            FROM sheets s JOIN sheet_contents sc ON sc.workspace_id = s.workspace_id AND sc.sheet_id = s.id
            LEFT JOIN ai_index_state st ON st.sheet_id = s.id
           WHERE (?::uuid IS NULL OR s.workspace_id = ?::uuid)) x
         WHERE old IS DISTINCT FROM fp
         ORDER BY id LIMIT ?""".formatted(FINGERPRINT_SQL),
        (rs, i) -> new Stale(rs.getObject("id", UUID.class), rs.getObject("workspace_id", UUID.class), rs.getString("fp")),
        embedder.model(), workspaceId, workspaceId, limit);
  }

  private volatile Consumer<String> onResult = r -> {};

  /** Receives "indexed", "skipped" or "failed" for each sheet a run looks at (the metrics hook). */
  public void onResult(Consumer<String> listener) {
    this.onResult = listener == null ? r -> {} : listener;
  }

  public RunResult runOnce(UUID workspaceId) {
    int indexed = 0;
    int skipped = 0;
    int failed = 0;
    int chunks = 0;
    long started = System.currentTimeMillis();
    for (Stale s : staleSheets(batchSize, workspaceId)) {
      if (stopped) break;
      Backoff b = backoff.get(s.id());
      if (b != null && b.until() > System.currentTimeMillis()) {
        skipped++;
        onResult.accept("skipped");
        continue;
      }
      try {
        Integer n = indexSheet(s.workspaceId(), s.id());
        if (n == null) {
          skipped++;
          onResult.accept("skipped");
        } else {
          indexed++;
          onResult.accept("indexed");
          chunks += n;
          backoff.remove(s.id());
        }
      } catch (RuntimeException e) {
        failed++;
        onResult.accept("failed");
        int failures = (b == null ? 0 : b.failures()) + 1;
        backoff.put(s.id(), new Backoff(System.currentTimeMillis() + Math.min(300_000L, 1000L * (1L << Math.min(failures, 20))), failures));
        // Error class only: messages from providers or SQL could quote content.
        log.warn("ai index sheet failed sheetId={} err={} failures={}", s.id(), e.getClass().getSimpleName(), failures);
      }
    }
    if (indexed > 0 || failed > 0) {
      log.info("ai index run indexed={} skipped={} failed={} chunks={} ms={} model={}", indexed, skipped, failed, chunks,
          System.currentTimeMillis() - started, embedder.model());
    }
    return new RunResult(indexed, skipped, failed, chunks);
  }

  private record SheetRow(SheetType type, String title, Instant updatedAt, JsonNode content, int version, String fp) {}

  /** What one sheet looked like at one moment. */
  private record Snapshot(SheetRow sheet, List<Chunker.ChunkInput> chunks, UUID revision) {}

  /**
   * Rebuild one sheet's chunks. Returns the chunk count, or null when nothing was stored because another worker
   * holds the sheet or already stored this state or a newer one.
   */
  public Integer indexSheet(UUID workspaceId, UUID sheetId) {
    Snapshot snap = readTx.execute(status -> read(workspaceId, sheetId));
    if (snap == null) return 0; // deleted meanwhile: cascade already removed its chunks
    List<String> texts = new ArrayList<>();
    for (Chunker.ChunkInput c : snap.chunks()) texts.add(snap.sheet().title() + "\n" + c.label() + "\n" + c.body());
    List<float[]> vectors = texts.isEmpty() ? List.of() : embedder.embed(texts);
    return writeTx.execute(status -> store(workspaceId, sheetId, snap, vectors));
  }

  private Snapshot read(UUID workspaceId, UUID sheetId) {
    List<SheetRow> rows = db.query("""
        SELECT s.type, s.title, s.updated_at, sc.content::text AS content, sc.version, %s AS fp
          FROM sheets s JOIN sheet_contents sc ON sc.workspace_id = s.workspace_id AND sc.sheet_id = s.id
         WHERE s.workspace_id = ? AND s.id = ?""".formatted(FINGERPRINT_SQL),
        (rs, i) -> new SheetRow(SheetType.valueOf(rs.getString("type")), rs.getString("title"),
            rs.getObject("updated_at", OffsetDateTime.class).toInstant(), readJson(rs.getString("content")), rs.getInt("version"),
            rs.getString("fp")),
        embedder.model(), workspaceId, sheetId);
    if (rows.isEmpty()) return null;
    SheetRow sheet = rows.get(0);
    JsonNode content = ContentSchemas.upgrade(sheet.type(), sheet.content());
    Map<String, String> names = new HashMap<>();
    db.query("""
        SELECT u.id::text AS id, u.display_name FROM users u WHERE u.id IN (
          SELECT user_id FROM workspace_members WHERE workspace_id = ?
          UNION SELECT author_id FROM comments WHERE workspace_id = ? AND author_id IS NOT NULL)""",
        rs -> {
          names.put(rs.getString("id").toLowerCase(java.util.Locale.ROOT), rs.getString("display_name"));
        }, workspaceId, workspaceId);
    List<Chunker.ThreadInput> threads = loadThreads(workspaceId, sheetId, sheet.type(), content, names);
    List<Chunker.ChunkInput> chunks = Chunker.chunkSheet(sheet.type(), sheet.updatedAt(), content, names, threads);
    List<UUID> rev = db.queryForList(
        "SELECT id FROM sheet_versions WHERE sheet_id = ? AND content_version = ? ORDER BY version DESC LIMIT 1", UUID.class, sheetId,
        sheet.version());
    return new Snapshot(sheet, chunks, rev.isEmpty() ? null : rev.get(0));
  }

  private Integer store(UUID workspaceId, UUID sheetId, Snapshot snap, List<float[]> vectors) {
    SheetRow sheet = snap.sheet();
    List<Chunker.ChunkInput> chunks = snap.chunks();
    Boolean locked = db.queryForObject("SELECT pg_try_advisory_xact_lock(hashtextextended('ai-index:' || ?::text, 0))", Boolean.class,
        sheetId);
    if (!Boolean.TRUE.equals(locked)) return null;
    Integer exists = db.queryForObject("SELECT count(*)::int FROM sheets WHERE workspace_id = ? AND id = ?", Integer.class, workspaceId,
        sheetId);
    if (exists == null || exists == 0) return 0;
    Integer covered = db.queryForObject("""
        SELECT count(*)::int FROM ai_index_state
         WHERE workspace_id = ? AND sheet_id = ? AND (fingerprint = ? OR content_version > ?)""", Integer.class, workspaceId, sheetId,
        sheet.fp(), sheet.version());
    if (covered != null && covered > 0) return null;
    db.update("DELETE FROM ai_chunks WHERE workspace_id = ? AND sheet_id = ?", workspaceId, sheetId);
    if (!chunks.isEmpty()) {
      List<Map<String, Object>> recs = new ArrayList<>();
      for (int i = 0; i < chunks.size(); i++) {
        Chunker.ChunkInput c = chunks.get(i);
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("source_type", c.sourceType());
        m.put("item_id", c.itemId());
        m.put("ordinal", c.ordinal());
        m.put("label", c.label());
        m.put("body", c.body());
        m.put("item_updated_at", c.itemUpdatedAt().toString());
        m.put("embedding", vectors.get(i));
        recs.add(m);
      }
      db.update("""
          INSERT INTO ai_chunks (workspace_id, sheet_id, source_type, item_id, ordinal, sheet_title, label, body, content_version, revision_id,
                                 item_updated_at, embedding_model, embedding)
          SELECT ?, ?, x.source_type, x.item_id, x.ordinal, ?, x.label, x.body, ?, ?, x.item_updated_at, ?, x.embedding
            FROM jsonb_to_recordset(?::jsonb) AS x(source_type text, item_id text, ordinal int, label text, body text,
                                                    item_updated_at timestamptz, embedding real[])""",
          workspaceId, sheetId, sheet.title(), sheet.version(), snap.revision(), embedder.model(), writeJson(recs));
    }
    db.update("""
        INSERT INTO ai_index_state (sheet_id, workspace_id, fingerprint, content_version, chunk_count, embedding_model, indexed_at)
        VALUES (?, ?, ?, ?, ?, ?, now())
        ON CONFLICT (sheet_id) DO UPDATE SET fingerprint = EXCLUDED.fingerprint, content_version = EXCLUDED.content_version,
          chunk_count = EXCLUDED.chunk_count, embedding_model = EXCLUDED.embedding_model, indexed_at = now()""",
        sheetId, workspaceId, sheet.fp(), sheet.version(), chunks.size(), embedder.model());
    return chunks.size();
  }

  private List<Chunker.ThreadInput> loadThreads(UUID workspaceId, UUID sheetId, SheetType type, JsonNode content, Map<String, String> names) {
    return db.query("""
        SELECT t.id::text AS id, t.anchor_kind, t.anchor_id::text AS anchor_id, t.anchor_quote, t.resolved_at, t.updated_at,
               (SELECT json_agg(json_build_object('author_id', c.author_id, 'body', c.body, 'created_at', c.created_at) ORDER BY c.created_at, c.id)
                  FROM comments c WHERE c.thread_id = t.id AND c.workspace_id = t.workspace_id AND c.deleted_at IS NULL)::text AS comments
          FROM comment_threads t WHERE t.workspace_id = ? AND t.sheet_id = ? ORDER BY t.created_at, t.id LIMIT 200""",
        (rs, i) -> {
          Anchors.Anchor anchor = Anchors.fromStored(rs.getString("anchor_kind"), rs.getString("anchor_id"));
          Anchors.Description now = Anchors.describe(type, content, anchor);
          String storedQuote = rs.getString("anchor_quote");
          List<Chunker.CommentInput> comments = new ArrayList<>();
          String raw = rs.getString("comments");
          if (raw != null) {
            for (JsonNode c : readJson(raw)) {
              String author = c.path("author_id").isTextual() ? names.get(c.path("author_id").asText().toLowerCase(java.util.Locale.ROOT)) : null;
              comments.add(new Chunker.CommentInput(author != null && !author.isEmpty() ? author : "Former member",
                  Chunker.renderMentions(c.path("body").asText(), names), OffsetDateTime.parse(c.path("created_at").asText()).toInstant()));
            }
          }
          return new Chunker.ThreadInput(rs.getString("id"), now != null ? now.label() : "a deleted item",
              now != null && !now.quote().isEmpty() ? now.quote() : storedQuote, rs.getObject("resolved_at") != null,
              rs.getObject("updated_at", OffsetDateTime.class).toInstant(), comments);
        },
        workspaceId, sheetId);
  }

  private JsonNode readJson(String s) {
    try {
      return mapper.readTree(s);
    } catch (JsonProcessingException e) {
      throw new IllegalStateException("stored JSON did not parse");
    }
  }

  private String writeJson(Object o) {
    try {
      return mapper.writeValueAsString(o);
    } catch (JsonProcessingException e) {
      throw new IllegalStateException("could not encode chunks");
    }
  }
}
