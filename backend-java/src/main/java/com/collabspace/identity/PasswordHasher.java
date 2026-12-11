package com.collabspace.identity;

import org.springframework.security.crypto.argon2.Argon2PasswordEncoder;
import org.springframework.stereotype.Component;

/**
 * Argon2id with OWASP's recommended minimum (19 MiB, t=2, p=1), the same parameters as the
 * TypeScript API. Hashes are PHC strings ($argon2id$v=19$m=19456,t=2,p=1$...), so a password hash
 * written by either backend verifies in the other (covered by PasswordHasherTest).
 */
@Component
public class PasswordHasher {
  private final Argon2PasswordEncoder encoder = new Argon2PasswordEncoder(16, 32, 1, 19456, 2);
  // Used to spend the same time on unknown emails as on wrong passwords.
  private final String dummyHash = encoder.encode("not-a-real-password-placeholder");

  public String hash(String password) {
    return encoder.encode(password);
  }

  public boolean verify(String hash, String password) {
    try {
      return encoder.matches(password, hash);
    } catch (RuntimeException e) {
      return false;
    }
  }

  public String dummyHash() {
    return dummyHash;
  }
}
