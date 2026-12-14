package com.collabspace.ai;

import java.util.List;

/**
 * Embedding providers. The model id is stored on every chunk; retrieval compares only vectors of
 * the same model, and a model change re-indexes every sheet (it is part of the fingerprint).
 */
public interface EmbeddingProvider {
  /** Stored on chunks, e.g. "fake-hash-256" or "http:voyage-3.5-lite:1024". */
  String model();

  int dim();

  /** fake | real */
  String kind();

  List<float[]> embed(List<String> texts);

  static float[] normalize(double[] v) {
    double s = 0;
    for (double x : v) s += x * x;
    double n = Math.sqrt(s);
    float[] out = new float[v.length];
    for (int i = 0; i < v.length; i++) out[i] = (float) (n == 0 ? v[i] : v[i] / n);
    return out;
  }
}
