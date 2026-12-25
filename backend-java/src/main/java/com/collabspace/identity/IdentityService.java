package com.collabspace.identity;

import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

import com.collabspace.audit.AuditService;
import com.collabspace.common.ApiException;
import com.collabspace.common.AppProperties;

/** signup, login, refresh rotation with reuse detection, logout. */
@Service
public class IdentityService {
  private final JdbcTemplate db;
  private final TransactionTemplate tx;
  private final TokenService tokens;
  private final PasswordHasher hasher;
  private final AuditService audit;
  private final int refreshTtlDays;
  private final com.collabspace.common.AuthChanges authChanges;

  public IdentityService(JdbcTemplate db, TransactionTemplate tx, TokenService tokens, PasswordHasher hasher, AuditService audit,
                         AppProperties props, com.collabspace.common.AuthChanges authChanges) {
    this.authChanges = authChanges;
    this.db = db;
    this.tx = tx;
    this.tokens = tokens;
    this.hasher = hasher;
    this.audit = audit;
    this.refreshTtlDays = props.refreshTokenTtlDays();
  }

  public record UserDto(UUID id, String email, String displayName) {}

  public record IssuedSession(UserDto user, String accessToken, String refreshToken) {}

  private record UserRow(UUID id, String email, String displayName, String passwordHash) {
    UserDto dto() {
      return new UserDto(id, email, displayName);
    }
  }

  private IssuedSession openSession(UserDto user, RequestMeta meta) {
    String refresh = TokenService.newRefreshToken();
    String ua = meta.userAgent() == null ? null : meta.userAgent().substring(0, Math.min(300, meta.userAgent().length()));
    UUID sessionId = db.queryForObject(
        """
        INSERT INTO sessions (user_id, refresh_token_hash, expires_at, user_agent, ip)
        VALUES (?, ?, now() + make_interval(days => ?), ?, ?::inet) RETURNING id""",
        UUID.class, user.id(), TokenService.hashToken(refresh), refreshTtlDays, ua, meta.ip());
    return new IssuedSession(user, tokens.signAccess(user.id(), sessionId), refresh);
  }

  public IssuedSession signup(String email, String password, String displayName, RequestMeta meta) {
    String hash = hasher.hash(password);
    return tx.execute(s -> {
      List<UserDto> inserted = db.query(
          """
          INSERT INTO users (email, display_name, password_hash) VALUES (?::citext, ?, ?)
          ON CONFLICT (email) DO NOTHING RETURNING id, email::text, display_name""",
          (rs, i) -> new UserDto(rs.getObject(1, UUID.class), rs.getString(2), rs.getString(3)), email, displayName, hash);
      if (inserted.isEmpty()) throw ApiException.conflict("EMAIL_TAKEN", "An account with this email already exists");
      UserDto user = inserted.get(0);
      audit.record(new AuditService.Event("auth.signup", null, user.id(), "user", user.id().toString(), null, meta.requestId(), meta.ip()));
      return openSession(user, meta);
    });
  }

  public IssuedSession login(String email, String password, RequestMeta meta) {
    List<UserRow> rows = db.query(
        "SELECT id, email::text, display_name, password_hash FROM users WHERE email = ?::citext",
        (rs, i) -> new UserRow(rs.getObject(1, UUID.class), rs.getString(2), rs.getString(3), rs.getString(4)), email);
    UserRow row = rows.isEmpty() ? null : rows.get(0);
    boolean ok = hasher.verify(row != null ? row.passwordHash() : hasher.dummyHash(), password);
    if (row == null || !ok) {
      audit.record(new AuditService.Event("auth.login_failed", null, null, "user", row == null ? null : row.id().toString(),
          Map.of("reason", row != null ? "wrong_credential" : "unknown_account"), meta.requestId(), meta.ip()));
      throw ApiException.invalidCredentials();
    }
    return tx.execute(s -> {
      IssuedSession session = openSession(row.dto(), meta);
      audit.record(new AuditService.Event("auth.login", null, row.id(), "user", row.id().toString(), null, meta.requestId(), meta.ip()));
      return session;
    });
  }

  /**
   * Rotate the refresh token. The UPDATE is atomic, so two concurrent refreshes with the same
   * token cannot both succeed. Presenting an already-rotated token revokes the whole session.
   */
  public IssuedSession refresh(String refreshToken, RequestMeta meta) {
    byte[] oldHash = TokenService.hashToken(refreshToken);
    String next = TokenService.newRefreshToken();
    List<Object[]> rows = db.query(
        """
        UPDATE sessions s
           SET previous_refresh_token_hash = s.refresh_token_hash,
               refresh_token_hash = ?, last_used_at = now()
          FROM users u
         WHERE s.refresh_token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > now() AND u.id = s.user_id AND u.deleted_at IS NULL
        RETURNING s.id, u.id, u.email::text, u.display_name""",
        (rs, i) -> new Object[] {rs.getObject(1, UUID.class), rs.getObject(2, UUID.class), rs.getString(3), rs.getString(4)},
        TokenService.hashToken(next), oldHash);
    if (rows.isEmpty()) {
      List<Object[]> reused = db.query(
          "UPDATE sessions SET revoked_at = now() WHERE previous_refresh_token_hash = ? AND revoked_at IS NULL RETURNING id, user_id",
          (rs, i) -> new Object[] {rs.getObject(1, UUID.class), rs.getObject(2, UUID.class)}, oldHash);
      if (!reused.isEmpty()) {
        UUID sessionId = (UUID) reused.get(0)[0];
        UUID userId = (UUID) reused.get(0)[1];
        audit.record(new AuditService.Event("auth.refresh_reuse_detected", null, userId, "session", sessionId.toString(), null,
            meta.requestId(), meta.ip()));
      }
      throw ApiException.unauthenticated();
    }
    Object[] r = rows.get(0);
    UserDto user = new UserDto((UUID) r[1], (String) r[2], (String) r[3]);
    return new IssuedSession(user, tokens.signAccess(user.id(), (UUID) r[0]), next);
  }

  public void logout(Actor actor) {
    tx.executeWithoutResult(s -> {
      db.update("UPDATE sessions SET revoked_at = now() WHERE id = ? AND user_id = ? AND revoked_at IS NULL", actor.sessionId(),
          actor.userId());
      audit.record(new AuditService.Event("auth.logout", null, actor.userId(), "session", actor.sessionId().toString(), null,
          actor.requestId(), actor.ip()));
    });
    // Open live-editing sockets of this session are closed by the recheck.
    authChanges.notify(com.collabspace.common.AuthChanges.Event.session(actor.sessionId()));
  }

  /** Checked on every authenticated request so that logout and revocation take effect immediately. */
  public boolean isSessionActive(UUID sessionId, UUID userId) {
    Integer n = db.queryForObject(
        "SELECT count(*)::int FROM sessions s JOIN users u ON u.id = s.user_id AND u.deleted_at IS NULL "
            + "WHERE s.id = ? AND s.user_id = ? AND s.revoked_at IS NULL AND s.expires_at > now()", Integer.class,
        sessionId, userId);
    return n != null && n == 1;
  }

  public UserDto getUser(UUID userId) {
    List<UserDto> rows = db.query("SELECT id, email::text, display_name FROM users WHERE id = ?",
        (rs, i) -> new UserDto(rs.getObject(1, UUID.class), rs.getString(2), rs.getString(3)), userId);
    return rows.isEmpty() ? null : rows.get(0);
  }
}
