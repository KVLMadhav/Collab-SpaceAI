package com.collabspace.ai;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Component;

import com.collabspace.common.Times;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonPropertyOrder;

/**
 * Permission-filtered hybrid retrieval (port of apps/api/src/modules/ai/retrieval.ts).
 *
 * <p>Every candidate query has the authorization in its WHERE clause, evaluated at query time: the
 * chunk's workspace is the requested workspace, the requesting user (from the verified session,
 * never from input) is CURRENTLY a member, and the sheet still exists and is ACTIVE (archived and
 * deleted sheets never match). The caller also runs authorize() first (404 for outsiders). The
 * double check means a removal that commits between the two still filters everything out, and
 * nothing unauthorized is ever loaded into memory, let alone sent to a model.
 *
 * <p>Ranking: (1) keyword candidates from PostgreSQL full text (english), an OR of the query's
 * content words ranked by ts_rank_cd, top KEYWORD_K; (2) vector candidates by dot product of unit
 * vectors (= cosine) for chunks of the SAME embedding model, similarity >= MIN_VECTOR_SIM, top
 * VECTOR_K; (3) Reciprocal Rank Fusion, score = sum of 1 / (RRF_K + rank); (4) at most `limit`
 * results (<= 12), at most PER_SHEET_MAX from one sheet.
 */
@Component
public class Retrieval {
  public static final int KEYWORD_K = 30;
  public static final int VECTOR_K = 30;
  public static final int RRF_K = 60;
  public static final double MIN_VECTOR_SIM = 0.2;
  public static final int PER_SHEET_MAX = 4;
  public static final String RANKING_DESCRIPTION = "RRF(k=" + RRF_K + ") over full-text top " + KEYWORD_K + " and vector top " + VECTOR_K
      + " (cosine >= " + MIN_VECTOR_SIM + "); max " + PER_SHEET_MAX + " per sheet";

  private static final Pattern TOKEN_SAFE = Pattern.compile("^[\\p{L}\\p{N}]+$");

  private static final String AUTH_FILTER = """
      c.workspace_id = ?
        AND s.status = 'ACTIVE'
        AND EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = c.workspace_id AND m.user_id = ?)""";
  private static final String CHUNK_COLUMNS = """
      c.id::text AS id, c.sheet_id::text AS sheet_id, s.title AS sheet_title, c.source_type, c.item_id, c.label, c.body,
        c.content_version, c.revision_id::text AS revision_id, c.item_updated_at, sc.version AS current_version""";
  private static final String FROM = """
      ai_chunks c
        JOIN sheets s ON s.workspace_id = c.workspace_id AND s.id = c.sheet_id
        JOIN sheet_contents sc ON sc.workspace_id = c.workspace_id AND sc.sheet_id = c.sheet_id""";
  private static final String TYPE_FILTER = "AND (?::text[] IS NULL OR c.source_type = ANY(?::text[]))";

  /** A chunk as returned to the service: the public source fields plus the body (never serialised). */
  public record Candidate(String chunkId, String sheetId, String sheetTitle, String sourceType, String itemId, String label,
                          String excerpt, String body, String link, int contentVersion, String revisionId, String freshness,
                          String itemUpdatedAt, Double score) {
    public SourceDto toSource(String ref) {
      return new SourceDto(ref, chunkId, sheetId, sheetTitle, sourceType, itemId, label, excerpt, link, contentVersion, revisionId,
          freshness, itemUpdatedAt, score);
    }
  }

  /** aiSourceDto. score is only present on search results. */
  @JsonPropertyOrder({"ref", "chunkId", "sheetId", "sheetTitle", "sourceType", "itemId", "label", "excerpt", "link", "contentVersion",
      "revisionId", "freshness", "itemUpdatedAt", "score"})
  public record SourceDto(String ref, String chunkId, String sheetId, String sheetTitle, String sourceType, String itemId, String label,
                          String excerpt, String link, int contentVersion, String revisionId, String freshness, String itemUpdatedAt,
                          @JsonInclude(JsonInclude.Include.NON_NULL) Double score) {}

  record ChunkRow(String id, String sheetId, String sheetTitle, String sourceType, String itemId, String label, String body,
                  int contentVersion, String revisionId, String itemUpdatedAt, int currentVersion) {}

  private static final RowMapper<ChunkRow> ROW = (ResultSet rs, int i) -> new ChunkRow(rs.getString("id"), rs.getString("sheet_id"),
      rs.getString("sheet_title"), rs.getString("source_type"), rs.getString("item_id"), rs.getString("label"), rs.getString("body"),
      rs.getInt("content_version"), rs.getString("revision_id"), iso(rs), rs.getInt("current_version"));

  private static String iso(ResultSet rs) throws SQLException {
    return Times.iso(rs, "item_updated_at");
  }

  private final JdbcTemplate db;

  public Retrieval(JdbcTemplate db) {
    this.db = db;
  }

  public static String sourceLink(String workspaceId, String sheetId, String sourceType, String itemId) {
    String base = "/w/" + workspaceId + "/s/" + sheetId;
    if (itemId == null) return base;
    return sourceType.equals("comment_thread") ? base + "?thread=" + itemId : base + "?item=" + itemId;
  }

  private static Candidate toCandidate(String workspaceId, ChunkRow r, Double score) {
    String body = r.body();
    return new Candidate(r.id(), r.sheetId(), r.sheetTitle(), r.sourceType(), r.itemId(), r.label(),
        body.length() > 280 ? body.substring(0, 279) + "…" : body, body, sourceLink(workspaceId, r.sheetId(), r.sourceType(), r.itemId()),
        r.contentVersion(), r.revisionId(), r.contentVersion() == r.currentVersion() ? "live" : "older_version", r.itemUpdatedAt(),
        score == null ? null : Math.round(score * 10_000) / 10_000.0);
  }

  public List<Candidate> hybridSearch(EmbeddingProvider embedder, UUID workspaceId, UUID userId, String query, int limit,
                                      List<String> sourceTypes) {
    String[] types = sourceTypes == null || sourceTypes.isEmpty() ? null : sourceTypes.toArray(String[]::new);
    List<String> tokens = new ArrayList<>();
    for (String t : new LinkedHashSet<>(TextTools.contentTokens(query))) {
      if (tokens.size() >= 30) break;
      tokens.add(t);
    }
    tokens.removeIf(t -> !TOKEN_SAFE.matcher(t).matches());
    Map<String, Double> ranks = new HashMap<>();
    if (!tokens.isEmpty()) {
      // Tokens are letters/digits only, so the tsquery text cannot carry operators.
      List<String> ids = db.queryForList("""
          SELECT c.id::text FROM %s, to_tsquery('english', ?) q
           WHERE %s AND c.tsv @@ q %s
           ORDER BY ts_rank_cd(c.tsv, q) DESC, c.id LIMIT %d""".formatted(FROM, AUTH_FILTER, TYPE_FILTER, KEYWORD_K),
          String.class, String.join(" | ", tokens), workspaceId, userId, types, types);
      addRanks(ranks, ids);
    }
    List<float[]> vecs = embedder.embed(List.of(query));
    if (!vecs.isEmpty() && vecs.get(0) != null) {
      List<String> ids = db.queryForList("""
          SELECT id FROM (
            SELECT c.id::text AS id, (SELECT coalesce(sum(a * b), 0) FROM unnest(c.embedding, ?::real[]) AS t(a, b))::float8 AS sim
              FROM %s
             WHERE %s AND c.embedding_model = ? %s) x
           WHERE sim >= %s ORDER BY sim DESC, id LIMIT %d""".formatted(FROM, AUTH_FILTER, TYPE_FILTER, MIN_VECTOR_SIM, VECTOR_K),
          String.class, vecs.get(0), workspaceId, userId, embedder.model(), types, types);
      addRanks(ranks, ids);
    }
    if (ranks.isEmpty()) return List.of();
    List<Map.Entry<String, Double>> ordered = new ArrayList<>(ranks.entrySet());
    ordered.sort((a, b) -> {
      int c = Double.compare(b.getValue(), a.getValue());
      return c != 0 ? c : a.getKey().compareTo(b.getKey());
    });
    Map<String, ChunkRow> byId = new HashMap<>();
    for (ChunkRow r : loadChunks(workspaceId, userId, ordered.stream().map(Map.Entry::getKey).toList())) byId.put(r.id(), r);
    Map<String, Integer> perSheet = new HashMap<>();
    List<Candidate> out = new ArrayList<>();
    for (Map.Entry<String, Double> e : ordered) {
      ChunkRow r = byId.get(e.getKey());
      if (r == null) continue;
      int n = perSheet.getOrDefault(r.sheetId(), 0);
      if (n >= PER_SHEET_MAX) continue;
      perSheet.put(r.sheetId(), n + 1);
      out.add(toCandidate(workspaceId.toString(), r, e.getValue()));
      if (out.size() >= limit) break;
    }
    return out;
  }

  private static void addRanks(Map<String, Double> ranks, List<String> ids) {
    for (int i = 0; i < ids.size(); i++) ranks.merge(ids.get(i), 1.0 / (RRF_K + i + 1), Double::sum);
  }

  /** Load chunks by id with the same authorization filter (used again just before building a response). */
  List<ChunkRow> loadChunks(UUID workspaceId, UUID userId, List<String> ids) {
    if (ids.isEmpty()) return List.of();
    return db.query("SELECT %s FROM %s WHERE %s AND c.id = ANY(?::uuid[])".formatted(CHUNK_COLUMNS, FROM, AUTH_FILTER), ROW,
        workspaceId, userId, ids.toArray(String[]::new));
  }

  /** Ids of the given chunks that the user may still see. */
  public java.util.Set<String> stillVisible(UUID workspaceId, UUID userId, List<String> ids) {
    java.util.Set<String> out = new java.util.HashSet<>();
    for (ChunkRow r : loadChunks(workspaceId, userId, ids)) out.add(r.id());
    return out;
  }

  /** Authorized chunks by filter, newest first (summaries and decision scans that are not query-driven). */
  public List<Candidate> listChunks(UUID workspaceId, UUID userId, List<String> sourceTypes, String bodyPattern, int perSheet, int limit) {
    String[] types = sourceTypes == null ? null : sourceTypes.toArray(String[]::new);
    List<ChunkRow> rows = db.query("""
        SELECT * FROM (
          SELECT %s, c.ordinal, row_number() OVER (PARTITION BY c.sheet_id ORDER BY c.item_updated_at DESC, c.ordinal) AS rn
            FROM %s
           WHERE %s
             AND (?::text[] IS NULL OR c.source_type = ANY(?::text[]))
             AND (?::text IS NULL OR c.body ~* ?)) x
         WHERE rn <= ? ORDER BY item_updated_at DESC, id LIMIT ?""".formatted(CHUNK_COLUMNS, FROM, AUTH_FILTER), ROW,
        workspaceId, userId, types, types, bodyPattern, bodyPattern, perSheet, limit);
    List<Candidate> out = new ArrayList<>();
    for (ChunkRow r : rows) out.add(toCandidate(workspaceId.toString(), r, null));
    return out;
  }

}
