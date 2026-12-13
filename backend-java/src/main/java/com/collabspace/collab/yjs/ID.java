package com.collabspace.collab.yjs;

/** A Yjs struct id: (client, clock). Clients are unsigned 32-bit numbers, clocks are counters. */
record ID(long client, long clock) {}
