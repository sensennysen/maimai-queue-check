import { vi, describe, it, expect } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';

vi.mock('../services/supabase/client', () => ({ supabase: {} }));

import { createUserDataExport, parseStorageUrl, EXPORT_SOURCES } from '../services/supabase/export';
import { TABLES, BUCKETS } from '../constants/database';

const USER_ID = 'user-1';
const STORAGE = 'https://proj.supabase.co/storage/v1/object/public';

/**
 * Minimal fake of the Supabase client. `tables` maps table name -> rows; a value that is
 * an Error makes every query on that table fail. Filters (.eq/.in), ordering and
 * .range() are applied like PostgREST would.
 */
function createFakeClient({ tables = {}, files = {}, noCreatedAt = [], user = { id: USER_ID, email: 'a@b.c', app_metadata: { provider: 'google' } } } = {}) {
  const calls = [];
  const from = (table) => {
    const state = { filters: [], ordered: false, range: null };
    const q = {
      select: () => q,
      eq: (col, val) => { state.filters.push((r) => r[col] === val); return q; },
      in: (col, vals) => { state.filters.push((r) => vals.includes(r[col])); return q; },
      order: () => { state.ordered = true; return q; },
      range: (a, b) => { state.range = [a, b]; return q; },
      then: (resolve, reject) => {
        calls.push({ table, ...state });
        const source = tables[table] ?? [];
        if (source instanceof Error) return Promise.resolve({ data: null, error: source }).then(resolve, reject);
        if (state.ordered && noCreatedAt.includes(table)) {
          return Promise.resolve({ data: null, error: { code: '42703', message: 'column created_at does not exist' } }).then(resolve, reject);
        }
        let rows = source.filter((r) => state.filters.every((f) => f(r)));
        if (state.range) rows = rows.slice(state.range[0], state.range[1] + 1);
        return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
      },
    };
    return q;
  };
  return {
    calls,
    from,
    auth: { getUser: async () => ({ data: { user }, error: null }) },
    storage: {
      from: (bucket) => ({
        download: async (path) => {
          const bytes = files[`${bucket}/${path}`];
          if (!bytes) return { data: null, error: { message: 'Object not found' } };
          return { data: { arrayBuffer: async () => bytes.buffer }, error: null };
        },
      }),
    },
  };
}

const readZip = (zip) => unzipSync(zip);
const readJson = (entries, name) => JSON.parse(strFromU8(entries[name]));

describe('parseStorageUrl', () => {
  it('extracts bucket and path for user-upload buckets', () => {
    expect(parseStorageUrl(`${STORAGE}/${BUCKETS.PROFILE_PICTURES}/user-1/avatar.png?t=1`))
      .toEqual({ bucket: BUCKETS.PROFILE_PICTURES, path: 'user-1/avatar.png' });
    expect(parseStorageUrl(`${STORAGE}/${BUCKETS.COMMUNITY_MEDIA}/user-1/a%20b.jpg`))
      .toEqual({ bucket: BUCKETS.COMMUNITY_MEDIA, path: 'user-1/a b.jpg' });
  });

  it('ignores other hosts, other buckets and path traversal', () => {
    expect(parseStorageUrl('https://maimaidx.jp/img/icon.png')).toBeNull();
    expect(parseStorageUrl(`${STORAGE}/${BUCKETS.SONG_JACKETS}/x.png`)).toBeNull();
    expect(parseStorageUrl(`${STORAGE}/${BUCKETS.COMMUNITY_MEDIA}/../secret`)).toBeNull();
    expect(parseStorageUrl(null)).toBeNull();
  });
});

describe('createUserDataExport', () => {
  const now = new Date('2026-12-11T10:00:00Z');

  it('exports only the signed-in user\'s rows from every source into a ZIP', async () => {
    const avatarUrl = `${STORAGE}/${BUCKETS.PROFILE_PICTURES}/user-1/avatar.png`;
    const postImg = `${STORAGE}/${BUCKETS.COMMUNITY_MEDIA}/user-1/1.jpg`;
    const client = createFakeClient({
      tables: {
        [TABLES.USER_PROFILES]: [
          { id: USER_ID, display_name: 'Me', display_photo_url: avatarUrl },
          { id: 'other', display_name: 'Someone' },
        ],
        [TABLES.USER_PLAYLISTS]: [{ id: 'pl-1', user_id: USER_ID, title: 'Mine' }, { id: 'pl-2', user_id: 'other' }],
        [TABLES.PLAYLIST_SONGS]: [{ playlist_id: 'pl-1', song_id: 's1' }, { playlist_id: 'pl-2', song_id: 's2' }],
        [TABLES.FEED_POSTS]: [{ id: 'p1', user_id: USER_ID, content: 'hi', image_url: postImg }],
        [TABLES.USER_FOLLOWS]: [
          { follower_id: USER_ID, following_id: 'other' },
          { follower_id: 'other', following_id: USER_ID },
          { follower_id: 'x', following_id: 'y' },
        ],
        [TABLES.QUEUE_ENTRIES]: [{ id: 'q1', created_by: USER_ID }, { id: 'q2', created_by: 'other' }],
      },
      files: {
        [`${BUCKETS.PROFILE_PICTURES}/user-1/avatar.png`]: new Uint8Array([1, 2, 3]),
        [`${BUCKETS.COMMUNITY_MEDIA}/user-1/1.jpg`]: new Uint8Array([4, 5]),
      },
    });

    const { zip, filename, manifest } = await createUserDataExport({ userId: USER_ID, client, now });
    const entries = readZip(zip);

    expect(filename).toBe('maimai-queue-check-data-2026-12-11.zip');
    expect(readJson(entries, 'account.json')).toMatchObject({ id: USER_ID, email: 'a@b.c', providers: ['google'] });
    expect(readJson(entries, 'profile/profile.json')).toEqual([{ id: USER_ID, display_name: 'Me', display_photo_url: avatarUrl }]);
    expect(readJson(entries, 'playlists/playlists.json')).toHaveLength(1);
    expect(readJson(entries, 'playlists/playlist_songs.json')).toEqual([{ playlist_id: 'pl-1', song_id: 's1' }]);
    expect(readJson(entries, 'social/following.json')).toEqual([{ follower_id: USER_ID, following_id: 'other' }]);
    expect(readJson(entries, 'social/followers.json')).toEqual([{ follower_id: 'other', following_id: USER_ID }]);
    expect(readJson(entries, 'queue/entries_created.json')).toEqual([{ id: 'q1', created_by: USER_ID }]);
    expect(Array.from(entries[`media/${BUCKETS.PROFILE_PICTURES}/user-1/avatar.png`])).toEqual([1, 2, 3]);
    expect(Array.from(entries[`media/${BUCKETS.COMMUNITY_MEDIA}/user-1/1.jpg`])).toEqual([4, 5]);
    expect(strFromU8(entries['README.txt'])).toContain('profile/profile.json  (1 rows)');

    // One file per source plus playlist songs, and the manifest matches the ZIP.
    expect(manifest.sections).toHaveLength(EXPORT_SOURCES.length + 1);
    expect(manifest.sections.every((s) => !s.error)).toBe(true);
    for (const s of manifest.sections) expect(entries[s.file]).toBeDefined();
    expect(readJson(entries, 'manifest.json')).toEqual(manifest);
  });

  it('keeps going when one table is not readable and records why', async () => {
    const client = createFakeClient({
      tables: {
        [TABLES.CONTACT_REPORTS]: new Error('permission denied'),
        [TABLES.USER_PROFILES]: [{ id: USER_ID }],
      },
    });

    const { zip, manifest } = await createUserDataExport({ userId: USER_ID, client, now });
    const entries = readZip(zip);
    const contact = manifest.sections.find((s) => s.file === 'support/contact_reports.json');

    expect(contact).toMatchObject({ rows: 0, error: 'permission denied' });
    expect(entries['support/contact_reports.json']).toBeUndefined();
    expect(readJson(entries, 'profile/profile.json')).toEqual([{ id: USER_ID }]);
  });

  it('pages past the 1000-row cap and falls back when a table has no created_at', async () => {
    const scores = Array.from({ length: 2500 }, (_, i) => ({ user_id: USER_ID, n: i }));
    const client = createFakeClient({
      tables: { [TABLES.SONG_RATINGS]: scores },
      noCreatedAt: [TABLES.SONG_RATINGS],
    });

    const { zip } = await createUserDataExport({ userId: USER_ID, client, now });
    const rows = readJson(readZip(zip), 'songs/ratings.json');

    expect(rows).toHaveLength(2500);
    expect(rows.map((r) => r.n)).toEqual(scores.map((r) => r.n));
  });

  it('records media that could not be downloaded without failing the export', async () => {
    const url = `${STORAGE}/${BUCKETS.PROFILE_PICTURES}/user-1/gone.png`;
    const client = createFakeClient({ tables: { [TABLES.USER_PROFILES]: [{ id: USER_ID, display_photo_url: url }] } });

    const { manifest } = await createUserDataExport({ userId: USER_ID, client, now });

    expect(manifest.media).toEqual([{ url, error: 'Object not found' }]);
  });

  it('refuses to export when the session does not belong to the user', async () => {
    const client = createFakeClient({ user: { id: 'someone-else' } });
    await expect(createUserDataExport({ userId: USER_ID, client, now })).rejects.toThrow(/sign in again/);
  });

  it('fails when no data at all could be read', async () => {
    const client = createFakeClient();
    client.from = () => {
      const q = { select: () => q, eq: () => q, in: () => q, order: () => q, range: () => Promise.resolve({ data: null, error: { message: 'offline' } }) };
      return q;
    };
    await expect(createUserDataExport({ userId: USER_ID, client, now })).rejects.toThrow(/Could not read any/);
  });
});
