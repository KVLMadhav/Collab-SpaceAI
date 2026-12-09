import { describe, expect, it } from 'vitest';
import pg from 'pg';
import { migrate } from '../src/db/migrate.ts';
import { TEST_DATABASE_URL } from './env.ts';

describe('migrations', () => {
  it('are idempotent: a second run applies nothing', async () => {
    const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
    try {
      expect(await migrate(pool)).toEqual([]);
      const { rows } = await pool.query('SELECT name FROM schema_migrations ORDER BY name');
      expect(rows.map((r) => r.name)).toEqual([
        '0001_foundation.sql',
        '0002_sheet_content_history.sql',
        '0003_collaboration.sql',
        '0004_discussion_notifications.sql',
        '0005_ai_index.sql',
      ]);
    } finally {
      await pool.end();
    }
  });

  it('refuse to continue if an applied migration was edited', async () => {
    const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
    try {
      await pool.query(`UPDATE schema_migrations SET checksum = 'tampered' WHERE name = '0001_foundation.sql'`);
      await expect(migrate(pool)).rejects.toThrow(/was modified after it was applied/);
    } finally {
      const { readFile } = await import('node:fs/promises');
      const { createHash } = await import('node:crypto');
      const sql = await readFile(new URL('../src/db/migrations/0001_foundation.sql', import.meta.url), 'utf8');
      await pool.query(`UPDATE schema_migrations SET checksum = $1 WHERE name = '0001_foundation.sql'`, [
        createHash('sha256').update(sql).digest('hex'),
      ]);
      await pool.end();
    }
  });

  it('the database rejects a cross-workspace sheet link and duplicate positions', async () => {
    const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
    try {
      // Own data, so the test does not depend on which test files ran before it (vitest reorders
      // files, e.g. failed-first). Two workspaces with one sheet each.
      const u = (
        await pool.query(
          `INSERT INTO users (email, display_name, password_hash) VALUES ('mig-' || gen_random_uuid() || '@example.test', 'm', 'x') RETURNING id`,
        )
      ).rows[0].id;
      for (let i = 0; i < 2; i++) {
        const w = (await pool.query('INSERT INTO workspaces (name, created_by) VALUES ($1, $2) RETURNING id', [`mig ${i}`, u])).rows[0].id;
        await pool.query(
          `INSERT INTO sheets (workspace_id, type, title, position, created_by, last_edited_by) VALUES ($1, 'NOTE', 'n', 0, $2, $2)`,
          [w, u],
        );
      }
      const { rows } = await pool.query(
        `SELECT s1.id AS a, s1.workspace_id AS wa, s2.id AS b FROM sheets s1 JOIN sheets s2 ON s1.workspace_id <> s2.workspace_id LIMIT 1`,
      );
      const row = rows[0];
      expect(row).toBeDefined();
      const user = (await pool.query('SELECT id FROM users LIMIT 1')).rows[0].id;
      await expect(
        pool.query('INSERT INTO sheet_links (workspace_id, source_sheet_id, target_sheet_id, created_by) VALUES ($1,$2,$3,$4)', [
          row.wa,
          row.a,
          row.b,
          user,
        ]),
      ).rejects.toThrow(/foreign key/);
      const s = (await pool.query('SELECT workspace_id, position FROM sheets LIMIT 1')).rows[0];
      await expect(
        pool.query(`INSERT INTO sheets (workspace_id, type, title, position, created_by, last_edited_by) VALUES ($1,'NOTE','x',$2,$3,$3)`, [
          s.workspace_id,
          s.position,
          user,
        ]),
      ).rejects.toThrow(/sheets_workspace_position_key/);
    } finally {
      await pool.end();
    }
  });
});
