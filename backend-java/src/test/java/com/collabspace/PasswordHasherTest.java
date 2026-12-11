package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

import com.collabspace.identity.PasswordHasher;

class PasswordHasherTest {
  private final PasswordHasher hasher = new PasswordHasher();

  /** Produced by the TypeScript API's library: @node-rs/argon2 hash(pw, {memoryCost: 19456, timeCost: 2, parallelism: 1}). */
  private static final String NODE_HASH =
      "$argon2id$v=19$m=19456,t=2,p=1$S7TkhyAxH952TX42gYW0cQ$RiP4+j/xAlJCGW2f5auXKUZPzvf1O6pL/zw9WWohOSo";

  @Test
  void verifiesAHashWrittenByTheTypeScriptBackend() {
    assertThat(hasher.verify(NODE_HASH, "correct horse battery staple")).isTrue();
    assertThat(hasher.verify(NODE_HASH, "correct horse battery stapler")).isFalse();
  }

  @Test
  void writesArgon2idPhcStringsWithOwaspParameters() {
    String h = hasher.hash("correct horse battery staple");
    assertThat(h).startsWith("$argon2id$v=19$m=19456,t=2,p=1$");
    assertThat(hasher.verify(h, "correct horse battery staple")).isTrue();
    assertThat(hasher.verify("not a hash", "x")).isFalse();
  }
}
