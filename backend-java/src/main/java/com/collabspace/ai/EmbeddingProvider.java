package com.collabspace.ai;

import java.util.List;

/**
 * Embedding providers. The model id is stored on every chunk; retrieval compares only vectors of
 * the same model, and a model change re-indexes every sheet (it is part of the fingerprint).
 */
public interface EmbeddingProvider {
  /** Stored on chunks, e.g. "fake-hash-256" or "ollama:nomic-embed-text:768". Ends with the dimension (checked by migration 0006). */
  String model();

  int dim();

  /** fake | real */
  String kind();

  /** Vectors for stored text (the index). */
  List<float[]> embed(List<String> texts);

  /** Vector for a search query. Some models are trained with a different prefix for queries and stored text. */
  default float[] embedQuery(String query) {
    List<float[]> v = embed(List.of(query));
    return v.isEmpty() ? null : v.get(0);
  }

  /**
   * Cosine below which a chunk is not a candidate. Models differ: hashing gives unrelated texts about 0,
   * while neural models give any two English sentences a clearly positive score.
   */
  default double minSimilarity() {
    return 0.2;
  }

  static float[] normalize(double[] v) {
    double s = 0;
    for (double x : v) s += x * x;
    double n = Math.sqrt(s);
    float[] out = new float[v.length];
    for (int i = 0; i < v.length; i++) out[i] = (float) (n == 0 ? v[i] : v[i] / n);
    return out;
  }
}
