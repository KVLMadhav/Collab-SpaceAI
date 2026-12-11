package com.collabspace.common;

import java.util.List;

public record Page<T>(List<T> items, String nextCursor) {}
