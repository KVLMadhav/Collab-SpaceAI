package com.collabspace.identity;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Instant;
import java.util.Base64;
import java.util.Date;
import java.util.UUID;

import javax.crypto.SecretKey;

import org.springframework.stereotype.Component;

import com.collabspace.common.AppProperties;

import io.jsonwebtoken.Claims;
import io.jsonwebtoken.Jws;
import io.jsonwebtoken.Jwts;
import io.jsonwebtoken.security.Keys;

/**
 * Port of identity/tokens.ts: short-lived HS256 access JWT (sub = user, sid = session) with the
 * same issuer and audience, and an opaque 256-bit refresh token of which only a SHA-256 is stored.
 */
@Component
public class TokenService {
  static final String ISSUER = "collab-space-ai";
  static final String AUDIENCE = "collab-space-ai-api";
  private static final SecureRandom RANDOM = new SecureRandom();

  private final SecretKey key;
  private final int ttlSeconds;

  public TokenService(AppProperties props) {
    this.key = Keys.hmacShaKeyFor(props.jwtSecret().getBytes(StandardCharsets.UTF_8));
    this.ttlSeconds = props.accessTokenTtlSeconds();
  }

  public record AccessClaims(UUID userId, UUID sessionId) {}

  public String signAccess(UUID userId, UUID sessionId) {
    Instant now = Instant.now();
    return Jwts.builder()
        .subject(userId.toString())
        .claim("sid", sessionId.toString())
        .issuer(ISSUER)
        .audience().single(AUDIENCE)
        .issuedAt(Date.from(now))
        .expiration(Date.from(now.plusSeconds(ttlSeconds)))
        .signWith(key, Jwts.SIG.HS256)
        .compact();
  }

  /** Returns null for any invalid, expired, tampered or non-HS256 token. */
  public AccessClaims verifyAccess(String token) {
    try {
      Jws<Claims> jws = Jwts.parser().verifyWith(key).requireIssuer(ISSUER).requireAudience(AUDIENCE).build().parseSignedClaims(token);
      if (!"HS256".equals(jws.getHeader().getAlgorithm())) return null;
      Claims c = jws.getPayload();
      Object sid = c.get("sid");
      if (c.getSubject() == null || !(sid instanceof String s)) return null;
      return new AccessClaims(UUID.fromString(c.getSubject()), UUID.fromString(s));
    } catch (RuntimeException e) {
      return null;
    }
  }

  public static String newRefreshToken() {
    byte[] b = new byte[32];
    RANDOM.nextBytes(b);
    return Base64.getUrlEncoder().withoutPadding().encodeToString(b);
  }

  public static byte[] hashToken(String token) {
    try {
      return MessageDigest.getInstance("SHA-256").digest(token.getBytes(StandardCharsets.UTF_8));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }
}
