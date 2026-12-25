package com.collabspace.lifecycle;

import java.io.IOException;
import java.util.Map;
import java.util.UUID;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.collabspace.common.ApiException;
import com.collabspace.common.AppProperties;
import com.collabspace.common.Check;
import com.collabspace.identity.Actor;
import com.collabspace.identity.Auth;
import com.collabspace.identity.Cookies;
import com.collabspace.ratelimit.RateLimiter;
import com.fasterxml.jackson.databind.JsonNode;

import jakarta.servlet.http.HttpServletResponse;

/** Leaving with your data: account deletion and workspace export. */
@RestController
@RequestMapping("/api/v1")
public class LifecycleController {
  private static final int EXPORTS_PER_WINDOW = 10;
  private static final int EXPORT_WINDOW_SECONDS = 600;

  private final AccountDeletionService accounts;
  private final WorkspaceExportService exports;
  private final Cookies cookies;
  private final RateLimiter limiter;
  private final AppProperties props;

  public LifecycleController(AccountDeletionService accounts, WorkspaceExportService exports, Cookies cookies, RateLimiter limiter,
                             AppProperties props) {
    this.accounts = accounts;
    this.exports = exports;
    this.cookies = cookies;
    this.limiter = limiter;
    this.props = props;
  }

  /** The password is asked again: an unlocked laptop must not be enough to delete an account. */
  @PostMapping("/auth/delete-account")
  public ResponseEntity<Void> deleteAccount(Auth auth, @RequestBody(required = false) JsonNode raw, HttpServletResponse res) {
    Check c = new Check();
    JsonNode body = c.object(raw);
    String password = c.string(body, "password", 1, 256, false, true);
    c.strict(body, "password");
    c.done();
    Actor actor = auth.actor();
    limit("delete-account", actor, props.loginRateLimitMax(), props.loginRateLimitWindowSeconds());
    accounts.delete(actor, password);
    cookies.clear(res);
    return ResponseEntity.noContent().build();
  }

  @GetMapping("/workspaces/{workspaceId}/export")
  public void export(Auth auth, @PathVariable String workspaceId, HttpServletResponse res) throws IOException {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    c.done();
    Actor actor = auth.actor();
    limit("export", actor, EXPORTS_PER_WINDOW, EXPORT_WINDOW_SECONDS);
    exports.authorizeAndRecord(actor, ws);
    res.setContentType("application/json");
    res.setCharacterEncoding("UTF-8");
    res.setHeader("Content-Disposition", "attachment; filename=\"workspace-" + ws + ".json\"");
    res.setHeader("Cache-Control", "no-store");
    exports.write(actor, ws, res.getOutputStream());
  }

  private void limit(String kind, Actor actor, int max, int windowSeconds) {
    RateLimiter.Result r = limiter.hit("rl:" + kind + ":user:" + actor.userId(), max, windowSeconds);
    if (!r.allowed()) {
      throw new ApiException(429, "RATE_LIMITED", "Too many attempts. Try again later.", Map.of("retryAfterSeconds", r.retryAfterSeconds()));
    }
  }
}
