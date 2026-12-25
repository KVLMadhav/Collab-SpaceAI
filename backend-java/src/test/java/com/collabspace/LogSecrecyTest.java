package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;

import com.collabspace.support.Api;
import com.collabspace.support.CollabClient;
import com.collabspace.support.IntegrationTest;

/** Passwords, tokens, cookies and what people write stay out of the server log, on success and on failure. */
@ExtendWith(OutputCaptureExtension.class)
class LogSecrecyTest extends IntegrationTest {
  @Test
  void aSessionLeavesNoCredentialsOrContentInTheLog(CapturedOutput out) throws Exception {
    String password = "pw-" + UUID.randomUUID();
    String wrong = "wrong-" + UUID.randomUUID();
    String title = "title-" + UUID.randomUUID();
    String comment = "comment-" + UUID.randomUUID();
    Set<String> secrets = new LinkedHashSet<>(Set.of(password, wrong, title, comment));

    Api user = anon();
    String email = uniqueEmail("quiet");
    secrets.add(email);
    assertThat(user.post("/api/v1/auth/signup", Api.json("email", email, "password", password, "displayName", "Quiet")).status()).isEqualTo(201);
    secrets.addAll(user.cookies.values());
    assertThat(user.post("/api/v1/auth/refresh").status()).isLessThan(300);
    secrets.addAll(user.cookies.values());
    assertThat(anon().post("/api/v1/auth/login", Api.json("email", email, "password", wrong)).status()).isEqualTo(401);
    // Broken JSON and a duplicate address take the error paths.
    assertThat(anon().sendRaw("POST", "/api/v1/auth/login", "application/json", "{\"password\":\"" + password + "\",").status()).isEqualTo(400);
    assertThat(anon().post("/api/v1/auth/signup", Api.json("email", email, "password", password, "displayName", "Again")).status()).isEqualTo(409);

    String ws = createWorkspace(user, "Quiet");
    String sheet = createSheet(user, ws, "RICH_TEXT", title).get("id").asText();
    assertThat(user.post("/api/v1/workspaces/" + ws + "/sheets/" + sheet + "/threads",
        Api.json("anchor", Map.of("kind", "sheet"), "body", comment, "clientRequestId", UUID.randomUUID().toString())).status()).isEqualTo(201);
    CollabClient tab = new CollabClient(port, ws).open(user, sheet, null);
    tab.awaitType("welcome");
    tab.send(new byte[] {99, 1, 2, 3}); // not a valid message
    tab.awaitClose();
    assertThat(user.post("/api/v1/auth/logout").status()).isEqualTo(204);

    String log = out.getAll();
    for (String s : secrets) assertThat(log).as("log").doesNotContain(s);
    assertThat(log.toLowerCase(java.util.Locale.ROOT)).doesNotContain("authorization:", "set-cookie", "cookie:");
  }

  /** The error text goes to the log when a statement fails; PostgreSQL would add the row's values to it. */
  @Test
  void aDatabaseErrorDoesNotQuoteStoredValues() {
    Api user = signup("dup");
    Throwable e = catchThrowable(() -> db.update("INSERT INTO users (id, email, display_name, password_hash) "
        + "SELECT gen_random_uuid(), email, display_name, password_hash FROM users WHERE id = ?::uuid", user.userId));
    assertThat(e).isInstanceOf(org.springframework.dao.DuplicateKeyException.class);
    for (Throwable t = e; t != null; t = t.getCause()) assertThat(t.toString()).doesNotContain(user.email);
  }
}
