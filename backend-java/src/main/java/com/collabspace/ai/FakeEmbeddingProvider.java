package com.collabspace.ai;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.List;

/**
 * Deterministic "hashing trick" embedding for tests and local development: each content word (and
 * each pair of neighbouring words) adds ±1 to a bucket chosen by its SHA-256. Captures word
 * overlap, NOT meaning. Unit length, so dot product = cosine. Same buckets as the TypeScript one.
 */
public final class FakeEmbeddingProvider implements EmbeddingProvider {
  private final int dim;

  public FakeEmbeddingProvider(int dim) {
    this.dim = dim;
  }

  @Override public String model() { return "fake-hash-" + dim; }
  @Override public int dim() { return dim; }
  @Override public String kind() { return "fake"; }

  @Override
  public List<float[]> embed(List<String> texts) {
    List<float[]> out = new ArrayList<>(texts.size());
    for (String t : texts) out.add(one(t));
    return out;
  }

  public float[] one(String text) {
    double[] v = new double[dim];
    List<String> toks = TextTools.contentTokens(text);
    List<String> feats = new ArrayList<>(toks);
    for (int i = 1; i < toks.size(); i++) feats.add(toks.get(i - 1) + "_" + toks.get(i));
    MessageDigest sha;
    try {
      sha = MessageDigest.getInstance("SHA-256");
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
    for (String f : feats) {
      byte[] h = sha.digest(f.getBytes(StandardCharsets.UTF_8));
      long u32 = ((h[0] & 0xFFL) << 24) | ((h[1] & 0xFFL) << 16) | ((h[2] & 0xFFL) << 8) | (h[3] & 0xFFL);
      int bucket = (int) (u32 % dim);
      v[bucket] += (h[4] & 1) != 0 ? 1 : -1;
    }
    return EmbeddingProvider.normalize(v);
  }
}
