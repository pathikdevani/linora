// Load-test database: a fresh database per run (linora_lt_<stamp>) next to DATABASE_URL's, migrated with the
// production migrations, seeded with one project, one file + page per room, and users. Dropped afterwards.
// With --db-url (an external server's own database) the rows are seeded into it and deleted afterwards.

import postgres from 'postgres';
import { createPool, migrate, MIGRATIONS_DIR, type Sql } from '@linorahq/server-common';
import type { RoomPlan } from './profile.ts';

export interface SeededRoom {
  page: string;
  file: string;
}

export interface Seeded {
  url: string;
  projectId: string;
  rooms: SeededRoom[];
  users: string[];
  sql: Sql;
  /** Max acked seq per page vs the journal: page -> {head, rows}. */
  journal(pages: string[]): Promise<Map<string, { head: number; rows: number }>>;
  cleanup(keep: boolean): Promise<void>;
}

const CHUNK = 5000;

export async function createLoadDatabase(baseUrl: string, name: string): Promise<string> {
  const admin = postgres(baseUrl, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`create database ${name}`);
  } finally {
    await admin.end({ timeout: 5 });
  }
  const u = new URL(baseUrl);
  u.pathname = `/${name}`;
  const url = u.toString();
  const sql = createPool({ url, name: 'loadtest.migrate', max: 1 });
  try {
    await migrate(sql, MIGRATIONS_DIR);
  } finally {
    await sql.end({ timeout: 5 });
  }
  return url;
}

export async function dropLoadDatabase(baseUrl: string, name: string): Promise<void> {
  const admin = postgres(baseUrl, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`drop database if exists ${name} with (force)`);
  } finally {
    await admin.end({ timeout: 5 });
  }
}

/** Seeds rooms and `userCount` users. `owned`: the database was created for this run (drop it on cleanup). */
export async function seed(url: string, plan: RoomPlan[], userCount: number, stamp: string, owned: { baseUrl: string; name: string } | null): Promise<Seeded> {
  const sql = createPool({ url, name: 'loadtest', max: 4 });
  const [p] = await sql<{ id: string }[]>`insert into projects (name) values (${'loadtest ' + stamp}) returning id`;
  const users: string[] = [];
  for (let i = 0; i < userCount; i += CHUNK) {
    const k = Math.min(CHUNK, userCount - i);
    const rows = await sql<{ id: string }[]>`
      insert into users (email, name, password_hash)
      select 'lt-' || ${stamp}::text || '-' || g || '@loadtest.invalid', 'Load ' || g, 'x'
      from generate_series(${i + 1}::int, ${i + k}::int) g returning id`;
    users.push(...rows.map((r) => r.id));
    // members of the project, as real users are: the server re-checks open sockets' access (SR-04, ADR 0205)
    await sql`insert into project_members (project_id, user_id, role) select ${p.id}, u, 'editor' from unnest(${rows.map((r) => r.id)}::uuid[]) as t(u)`;
  }
  const rooms: SeededRoom[] = [];
  for (let i = 0; i < plan.length; i += CHUNK) {
    const k = Math.min(CHUNK, plan.length - i);
    const files = await sql<{ id: string }[]>`
      insert into files (project_id, name) select ${p.id}, 'lt ' || g from generate_series(${i + 1}::int, ${i + k}::int) g returning id`;
    const ids = files.map((f) => f.id);
    const pages = await sql<{ id: string; file_id: string }[]>`
      insert into pages (file_id, name, sort_key) select f, 'Page 1', 'a0' from unnest(${ids}::uuid[]) as t(f) returning id, file_id`;
    const byFile = new Map(pages.map((r) => [r.file_id, r.id]));
    for (const f of ids) rooms.push({ file: f, page: byFile.get(f)! });
  }
  return {
    url,
    projectId: p.id,
    rooms,
    users,
    sql,
    async journal(pageIds: string[]) {
      const out = new Map<string, { head: number; rows: number }>();
      for (let i = 0; i < pageIds.length; i += CHUNK) {
        const rows = await sql<{ page_id: string; head: string; n: string }[]>`
          select page_id, max(seq) as head, count(*) as n from page_ops where page_id = any(${pageIds.slice(i, i + CHUNK)}::uuid[]) group by page_id`;
        for (const r of rows) out.set(r.page_id, { head: Number(r.head), rows: Number(r.n) });
      }
      return out;
    },
    async cleanup(keep: boolean) {
      try {
        if (!keep && !owned) {
          const pageIds = rooms.map((r) => r.page);
          for (let i = 0; i < pageIds.length; i += CHUNK) await sql`delete from page_ops where page_id = any(${pageIds.slice(i, i + CHUNK)}::uuid[])`;
          await sql`delete from projects where id = ${p.id}`;
          for (let i = 0; i < users.length; i += CHUNK) await sql`delete from users where id = any(${users.slice(i, i + CHUNK)}::uuid[])`;
        }
      } finally {
        await sql.end({ timeout: 5 });
      }
      if (!keep && owned) await dropLoadDatabase(owned.baseUrl, owned.name);
    },
  };
}
