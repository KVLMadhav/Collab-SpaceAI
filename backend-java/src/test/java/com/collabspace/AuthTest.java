package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

import com.collabspace.support.Api;
import com.collabspace.support.IntegrationTest;

class AuthTest extends IntegrationTest {

  @Test
  void everyAnswerCarriesTheSecurityHeaders() {
    for (String path : new String[] {"/api/v1/auth/me", "/no/such/route", "/health/live"}) {
      var h = anon().get(path).headers();
      assertThat(h.firstValue("x-content-type-options")).as(path).contains("nosniff");
      assertThat(h.firstValue("x-frame-options")).as(path).isPresent();
      assertThat(h.firstValue("strict-transport-security")).as(path).isPresent();
    }
  }

  @Test
  void signupSetsHttpOnlyStrictCookiesAndStoresAnArgon2idHash() {
    Api api = anon();
    String email = uniqueEmail("Ann");
    Api.Res r = api.post("/api/v1/auth/signup",
        Api.json("email", "  " + email.toUpperCase() + " ", "password", "correct horse battery", "displayName", " Ann "));
    assertThat(r.status()).isEqualTo(201);
    assertThat(r.body().at("/user/email").asText()).isEqualTo(email.toLowerCase());
    assertThat(r.body().at("/user/displayName").asText()).isEqualTo("Ann");
    assertThat(r.raw()).doesNotContain("password").doesNotContain("Token");
    assertThat(r.setCookies()).anySatisfy(c -> assertThat(c).startsWith("csa_access=").contains("Path=/api;").contains("HttpOnly")
        .contains("SameSite=Strict").contains("Max-Age=900"));
    assertThat(r.setCookies()).anySatisfy(c -> assertThat(c).startsWith("csa_refresh=").contains("Path=/api/v1/auth").contains("HttpOnly"));

    String hash = db.queryForObject("SELECT password_hash FROM users WHERE email = ?::citext", String.class, email);
    assertThat(hash).startsWith("$argon2id$v=19$m=19456,t=2,p=1$");
    byte[] stored = db.queryForObject("SELECT refresh_token_hash FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = ?::citext",
        byte[].class, email);
    assertThat(stored).hasSize(32); // SHA-256 only, never the token itself
    assertThat(api.get("/api/v1/auth/me").body().at("/user/email").asText()).isEqualTo(email.toLowerCase());
  }

  @Test
  void duplicateEmailAndInvalidBodiesAreRejected() {
    Api first = signup("dup");
    Api.Res again = anon().post("/api/v1/auth/signup", Api.json("email", first.email, "password", "another long password", "displayName", "X"));
    assertThat(again.status()).isEqualTo(409);
    assertThat(again.code()).isEqualTo("EMAIL_TAKEN");

    Api.Res bad = anon().post("/api/v1/auth/signup", Api.json("email", "not-an-email", "password", "short", "displayName", ""));
    assertThat(bad.status()).isEqualTo(400);
    assertThat(bad.code()).isEqualTo("VALIDATION_ERROR");
    assertThat(bad.body().at("/error/details").findValuesAsText("path")).contains("body/email", "body/password", "body/displayName");
  }

  @Test
  void wrongPasswordAndUnknownEmailGetTheSameAnswer() {
    Api user = signup("login");
    Api.Res wrong = anon().post("/api/v1/auth/login", Api.json("email", user.email, "password", "wrong password!!"));
    Api.Res unknown = anon().post("/api/v1/auth/login", Api.json("email", uniqueEmail("ghost"), "password", "wrong password!!"));
    assertThat(wrong.status()).isEqualTo(401);
    assertThat(unknown.status()).isEqualTo(401);
    Object wrongError = ((com.fasterxml.jackson.databind.node.ObjectNode) wrong.body().get("error").deepCopy()).without("requestId");
    Object unknownError = ((com.fasterxml.jackson.databind.node.ObjectNode) unknown.body().get("error").deepCopy()).without("requestId");
    assertThat(wrongError).isEqualTo(unknownError);
    assertThat(wrong.code()).isEqualTo("INVALID_CREDENTIALS");
    assertThat(db.queryForObject("SELECT count(*)::int FROM audit_events WHERE action = 'auth.login_failed' AND target_id = ?",
        Integer.class, user.userId)).isEqualTo(1);

    Api ok = anon();
    assertThat(ok.post("/api/v1/auth/login", Api.json("email", user.email, "password", "correct horse battery")).status()).isEqualTo(200);
    assertThat(ok.get("/api/v1/auth/me").status()).isEqualTo(200);
  }

  @Test
  void missingTamperedOrForeignTokensGetOneStable401() {
    assertThat(anon().get("/api/v1/auth/me").code()).isEqualTo("UNAUTHENTICATED");
    Api user = signup("tamper");
    String token = user.cookies.get("csa_access");
    user.cookies.put("csa_access", token.substring(0, token.length() - 2) + (token.endsWith("A") ? "BB" : "AA"));
    Api.Res r = user.get("/api/v1/auth/me");
    assertThat(r.status()).isEqualTo(401);
    assertThat(r.body().at("/error/message").asText()).isEqualTo("Authentication required");
  }

  @Test
  void refreshRotatesAndReusingAnOldTokenRevokesTheWholeSession() {
    Api user = signup("rotate");
    String original = user.cookies.get("csa_refresh");
    Api.Res first = user.post("/api/v1/auth/refresh");
    assertThat(first.status()).isEqualTo(200);
    String rotated = user.cookies.get("csa_refresh");
    assertThat(rotated).isNotEqualTo(original);
    assertThat(user.get("/api/v1/auth/me").status()).isEqualTo(200);

    // An attacker replays the stolen, already-rotated token.
    Api attacker = anon();
    attacker.cookies.put("csa_refresh", original);
    Api.Res replay = attacker.post("/api/v1/auth/refresh");
    assertThat(replay.status()).isEqualTo(401);
    assertThat(replay.setCookies()).anySatisfy(c -> assertThat(c).startsWith("csa_refresh=;").contains("Max-Age=0"));

    // The legitimate holder is logged out too: access token and the newest refresh token both stop working.
    assertThat(user.get("/api/v1/auth/me").status()).isEqualTo(401);
    Api holder = anon();
    holder.cookies.put("csa_refresh", rotated);
    assertThat(holder.post("/api/v1/auth/refresh").status()).isEqualTo(401);
    assertThat(db.queryForObject("SELECT count(*)::int FROM audit_events WHERE action = 'auth.refresh_reuse_detected' AND actor_user_id = ?::uuid",
        Integer.class, user.userId)).isEqualTo(1);
  }

  @Test
  void refreshWithoutCookieIs401() {
    assertThat(anon().post("/api/v1/auth/refresh").code()).isEqualTo("UNAUTHENTICATED");
  }

  @Test
  void logoutRevokesTheSessionImmediately() {
    Api user = signup("logout");
    String access = user.cookies.get("csa_access");
    Api.Res out = user.post("/api/v1/auth/logout");
    assertThat(out.status()).isEqualTo(204);
    Api stolen = anon();
    stolen.cookies.put("csa_access", access); // the JWT itself has not expired yet
    assertThat(stolen.get("/api/v1/auth/me").status()).isEqualTo(401);
  }

  @Test
  void loginIsRateLimitedPerEmailWithRetryAfter() {
    Api user = signup("limited");
    Api api = anon();
    int last = 0;
    Api.Res r = null;
    for (int i = 0; i < 6; i++) {
      r = api.post("/api/v1/auth/login", Api.json("email", user.email, "password", "wrong password!!"));
      last = r.status();
    }
    assertThat(last).isEqualTo(429);
    assertThat(r.code()).isEqualTo("RATE_LIMITED");
    assertThat(r.headers().firstValue("retry-after")).isPresent();
    assertThat(r.body().at("/error/details/retryAfterSeconds").asInt()).isPositive();
  }

  @Test
  void unsafeRequestsFromAForeignOriginAreRejected() {
    Api api = anon();
    api.extraHeaders.put("origin", "https://evil.example");
    Api.Res r = api.post("/api/v1/auth/login", Api.json("email", "a@example.com", "password", "x"));
    assertThat(r.status()).isEqualTo(403);
    assertThat(r.body().at("/error/message").asText()).isEqualTo("Cross-origin request rejected");
    api.extraHeaders.put("origin", "http://localhost:5173");
    assertThat(api.post("/api/v1/auth/login", Api.json("email", "a@example.com", "password", "x")).status()).isEqualTo(401);
  }

  @Test
  void malformedJsonIsA400InTheStandardShape() {
    Api.Res r = anon().sendRaw("POST", "/api/v1/auth/login", "application/json", "{not json");
    assertThat(r.status()).isEqualTo(400);
    assertThat(r.body().at("/error/requestId").asText()).isNotEmpty();
  }
}
