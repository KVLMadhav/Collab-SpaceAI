import { describe, expect, it } from 'vitest';
import { can, SHEET_CONTENT_REGISTRY, SHEET_TYPES, parseSheetContent } from './index.js';

describe('role permission table', () => {
  it('matches the Day 1 role matrix', () => {
    expect(can('OWNER', 'members.manage')).toBe(true);
    expect(can('ADMIN', 'workspace.update')).toBe(true);
    expect(can('EDITOR', 'members.manage')).toBe(false);
    expect(can('EDITOR', 'sheet.update')).toBe(true);
    expect(can('COMMENTER', 'sheet.comment')).toBe(true);
    expect(can('COMMENTER', 'sheet.update')).toBe(false);
    expect(can('VIEWER', 'sheet.read')).toBe(true);
    expect(can('VIEWER', 'sheet.comment')).toBe(false);
    expect(can('ADMIN', 'sheet.delete')).toBe(true);
    expect(can('EDITOR', 'sheet.delete')).toBe(false);
    expect(can('ADMIN', 'workspace.export')).toBe(true);
    expect(can('EDITOR', 'workspace.export')).toBe(false);
  });
});

describe('sheet content registry', () => {
  it('has a valid empty document for every sheet type', () => {
    for (const t of SHEET_TYPES) {
      expect(() => parseSheetContent(t, SHEET_CONTENT_REGISTRY[t].empty())).not.toThrow();
    }
  });
  it('rejects unknown keys instead of storing an unvalidated blob', () => {
    expect(() => parseSheetContent('NOTE', { schemaVersion: 1, text: '', evil: true })).toThrow();
    expect(() => parseSheetContent('TABLE', { schemaVersion: 2, columns: [], rows: [] })).toThrow();
  });
});
