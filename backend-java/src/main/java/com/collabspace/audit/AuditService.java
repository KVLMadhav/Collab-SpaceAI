package com.collabspace.audit;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;

/**
 * Port of modules/audit/service.ts. Called inside the caller's transaction (JdbcTemplate joins the
 * Spring-managed transaction), so the change and its audit event commit together or not at all.
 */
@Service
public class AuditService {
  private static final Pattern SECRET_KEY = Pattern.compile("pass(word)?|token|secret|authorization|cookie|hash", Pattern.CASE_INSENSITIVE);

  private final JdbcTemplate db;
  private final ObjectMapper mapper;

  public AuditService(JdbcTemplate db, ObjectMapper mapper) {
    this.db = db;
    this.mapper = mapper;
  }

  public record Event(String action, UUID workspaceId, UUID actorUserId, String targetType, String targetId,
                      Map<String, ?> metadata, String requestId, String ip) {}

  /** Remove any key that looks like it could hold a secret, at any depth. */
  @SuppressWarnings("unchecked")
  public static Object sanitize(Object value) {
    if (value instanceof List<?> list) return list.stream().map(AuditService::sanitize).toList();
    if (value instanceof Map<?, ?> map) {
      Map<String, Object> out = new LinkedHashMap<>();
      ((Map<String, Object>) map).forEach((k, v) -> {
        if (!SECRET_KEY.matcher(k).find()) out.put(k, sanitize(v));
      });
      return out;
    }
    return value;
  }

  public void record(Event e) {
    String json;
    try {
      json = mapper.writeValueAsString(sanitize(e.metadata() == null ? Map.of() : e.metadata()));
    } catch (JsonProcessingException ex) {
      throw new IllegalStateException(ex);
    }
    db.update(
        """
        INSERT INTO audit_events (workspace_id, actor_user_id, action, target_type, target_id, metadata, request_id, ip)
        VALUES (?, ?, ?, ?, ?, ?::jsonb, ?, ?::inet)""",
        e.workspaceId(), e.actorUserId(), e.action(), e.targetType(), e.targetId(), json, e.requestId(), e.ip());
  }
}
