package com.collabspace.collab;

import com.collabspace.collab.yjs.Lib0Encoder;
import java.nio.charset.StandardCharsets;

/** Wire protocol shared with the web client (packages/shared/src/collab/protocol.js). */
public final class Protocol {
  private Protocol() {}

  public static final int VERSION = 1;
  public static final int MAX_MESSAGE_BYTES = 1024 * 1024;
  public static final double RATE_PER_SECOND = 60;
  public static final double RATE_BURST = 240;
  public static final long PRESENCE_TTL_MS = 30_000;

  public static final int MSG_SYNC = 0;
  public static final int MSG_AWARENESS = 1;
  public static final int MSG_CONTROL = 2;

  public static final int SYNC_STEP1 = 0;
  public static final int SYNC_STEP2 = 1;
  public static final int SYNC_UPDATE = 2;

  /** Close codes (CLOSE in packages/shared/src/collab/protocol.js). */
  public static final int UNAUTHENTICATED = 4401;
  public static final int ACCESS_REVOKED = 4403;
  public static final int NOT_FOUND = 4404;
  public static final int PROTOCOL_MISMATCH = 4400;
  public static final int EPOCH_CHANGED = 4409;
  public static final int RATE_LIMITED = 4429;
  public static final int TOO_MANY_CONNECTIONS = 4430;
  public static final int BAD_MESSAGE = 4422;
  public static final int TIMEOUT = 4408;
  public static final int GOING_AWAY = 1001;

  private static final String[] PALETTE = {"#d1495b", "#2e86ab", "#3c9d5d", "#8e5ec4", "#e07a1f", "#00838f", "#b5446e", "#5c6bc0"};

  /** Stable colour for a user (same hash as colorForUser in the shared package). */
  public static String colorForUser(String userId) {
    long h = 0;
    for (int i = 0; i < userId.length(); i++) {
      h = (h * 31 + userId.charAt(i)) & 0xffffffffL;
    }
    return PALETTE[(int) (h % PALETTE.length)];
  }

  public static byte[] controlFrame(String json) {
    byte[] body = json.getBytes(StandardCharsets.UTF_8);
    byte[] out = new byte[body.length + 1];
    out[0] = MSG_CONTROL;
    System.arraycopy(body, 0, out, 1, body.length);
    return out;
  }

  public static byte[] syncFrame(int type, byte[] payload) {
    Lib0Encoder e = new Lib0Encoder();
    e.writeVarUint(MSG_SYNC);
    e.writeVarUint(type);
    e.writeVarUint8Array(payload);
    return e.toByteArray();
  }

  public static byte[] awarenessFrame(byte[] update) {
    Lib0Encoder e = new Lib0Encoder();
    e.writeVarUint(MSG_AWARENESS);
    e.writeVarUint8Array(update);
    return e.toByteArray();
  }
}
