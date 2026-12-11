import { zipSync, strToU8 } from 'fflate';
import { supabase } from './client';
import { TABLES, BUCKETS } from '../../constants/database';

/** Rows requested per page; PostgREST caps responses at 1000 rows by default. */
const PAGE_SIZE = 1000;
/** Max ids per `.in()` filter, to keep request URLs short. */
const IN_CHUNK_SIZE = 100;
/** Postgres "undefined column" error, raised when a table has no created_at column. */
const UNDEFINED_COLUMN = '42703';
const STORAGE_PUBLIC_MARKER = '/storage/v1/object/public/';
/** Buckets that hold media users upload themselves. */
const MEDIA_BUCKETS = [BUCKETS.PROFILE_PICTURES, BUCKETS.COMMUNITY_MEDIA];

/**
 * Every table holding data a user has added, and the column that links a row to them.
 * Each entry becomes one JSON file in the export.
 *
 * Left out on purpose: import_sessions (short-lived bookmarklet tokens) and
 * audit_logs (admin-only system records).
 */
export const EXPORT_SOURCES = [
  { file: 'profile/profile.json', table: TABLES.USER_PROFILES, column: 'id' },
  { file: 'profile/queue_account.json', table: TABLES.USER_ROLES, column: 'user_id' },
  { file: 'profile/attributions.json', table: TABLES.USER_ATTRIBUTIONS, column: 'user_id' },
  { file: 'scores/all_scores.json', table: TABLES.USER_ALL_SCORES, column: 'user_id' },
  { file: 'scores/most_played_songs.json', table: TABLES.USER_MOST_PLAYED_SONGS, column: 'user_id' },
  { file: 'songs/favorite_songs.json', table: TABLES.USER_FAVORITE_SONGS, column: 'user_id' },
  { file: 'songs/ratings.json', table: TABLES.SONG_RATINGS, column: 'user_id' },
  { file: 'songs/comments.json', table: TABLES.SONG_COMMENTS, column: 'user_id' },
  { file: 'songs/comment_votes.json', table: TABLES.SONG_COMMENT_VOTES, column: 'user_id' },
  { file: 'songs/tags.json', table: TABLES.SONG_TAGS, column: 'user_id' },
  { file: 'social/following.json', table: TABLES.USER_FOLLOWS, column: 'follower_id' },
  { file: 'social/followers.json', table: TABLES.USER_FOLLOWS, column: 'following_id' },
  { file: 'playlists/playlists.json', table: TABLES.USER_PLAYLISTS, column: 'user_id' },
  { file: 'playlists/shared_posts.json', table: TABLES.PLAYLIST_POSTS, column: 'user_id' },
  { file: 'playlists/post_votes.json', table: TABLES.PLAYLIST_POST_VOTES, column: 'user_id' },
  { file: 'playlists/comments.json', table: TABLES.PLAYLIST_COMMENTS, column: 'user_id' },
  { file: 'playlists/comment_votes.json', table: TABLES.PLAYLIST_COMMENT_VOTES, column: 'user_id' },
  { file: 'feed/posts.json', table: TABLES.FEED_POSTS, column: 'user_id' },
  { file: 'feed/post_votes.json', table: TABLES.FEED_POST_VOTES, column: 'user_id' },
  { file: 'feed/comments.json', table: TABLES.FEED_POST_COMMENTS, column: 'user_id' },
  { file: 'feed/comment_votes.json', table: TABLES.FEED_POST_COMMENT_VOTES, column: 'user_id' },
  { file: 'queue/entries_created.json', table: TABLES.QUEUE_ENTRIES, column: 'created_by' },
  { file: 'queue/access_requests.json', table: TABLES.ACCESS_REQUESTS, column: 'user_id' },
  { file: 'notifications/activity.json', table: TABLES.USER_ACTIVITY_NOTIFICATIONS, column: 'recipient_id' },
  { file: 'notifications/read_announcements.json', table: TABLES.USER_NOTIFICATION_READS, column: 'user_id' },
  { file: 'support/contact_reports.json', table: TABLES.CONTACT_REPORTS, column: 'user_id' },
];

const PLAYLIST_SONGS_FILE = 'playlists/playlist_songs.json';

/**
 * Fetches every row where `column = value` (or `column in values` when `values` is an array),
 * paging past the PostgREST row cap. Ordered by created_at for stable paging when the
 * table has that column.
 */
async function fetchAllRows(client, table, column, value) {
  let ordered = true;
  const rows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    let query = client.from(table).select('*');
    query = Array.isArray(value) ? query.in(column, value) : query.eq(column, value);
    if (ordered) query = query.order('created_at', { ascending: true });
    const { data, error } = await query.range(from, from + PAGE_SIZE - 1);

    if (error) {
      if (ordered && error.code === UNDEFINED_COLUMN) {
        ordered = false;
        rows.length = 0;
        from = -PAGE_SIZE;
        continue;
      }
      throw error;
    }
    rows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) return rows;
  }
}

/**
 * Turns a public Supabase Storage URL into { bucket, path } when it points at a bucket of
 * user uploads. Other URLs (e.g. maimai DX avatars hosted elsewhere) return null.
 */
export function parseStorageUrl(url) {
  if (typeof url !== 'string' || !url.includes(STORAGE_PUBLIC_MARKER)) return null;
  const rest = url.split(STORAGE_PUBLIC_MARKER).pop().split('?')[0];
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  const bucket = rest.slice(0, slash);
  const path = decodeURIComponent(rest.slice(slash + 1));
  if (!MEDIA_BUCKETS.includes(bucket) || !path || path.split('/').includes('..')) return null;
  return { bucket, path };
}

const toJson = (value) => strToU8(JSON.stringify(value, null, 2));

function buildReadme(manifest) {
  const lines = [
    'maimai Queue Check — your data export',
    '',
    `Exported: ${manifest.exported_at}`,
    `Account:  ${manifest.user_id}`,
    '',
    'Each .json file holds the records you added to the app, one file per kind of data.',
    'manifest.json lists every file with its row count, and any part that could not be exported.',
    'media/ holds the images you uploaded (profile pictures and post images).',
    '',
    'Files:',
    ...manifest.sections.map((s) =>
      s.error ? `  ${s.file}  (not exported: ${s.error})` : `  ${s.file}  (${s.rows} rows)`
    ),
  ];
  if (manifest.media.length) {
    lines.push('', 'Media:');
    for (const m of manifest.media) {
      lines.push(m.error ? `  ${m.url}  (not downloaded: ${m.error})` : `  ${m.file}`);
    }
  }
  return strToU8(lines.join('\n') + '\n');
}

/**
 * Collects everything the signed-in user has added to the app and packs it into a ZIP.
 *
 * Each table is fetched on its own: a table the user cannot read (row-level security)
 * is noted in manifest.json and the rest of the export still goes ahead.
 *
 * @param {Object} options
 * @param {string} options.userId - The signed-in user's id.
 * @param {Object} [options.client] - Supabase client (injectable for tests).
 * @param {Date} [options.now] - Export timestamp (injectable for tests).
 * @param {(done: number, total: number) => void} [options.onProgress]
 * @returns {Promise<{ zip: Uint8Array, filename: string, manifest: Object }>}
 */
export async function createUserDataExport({ userId, client = supabase, now = new Date(), onProgress } = {}) {
  if (!userId) throw new Error('You need to be signed in to export your data.');

  const files = {};
  const sections = [];
  const results = {};
  const total = EXPORT_SOURCES.length + 3; // account, playlist songs, media
  let done = 0;
  const step = () => onProgress?.(++done, total);

  // Account details from the auth provider (no tokens or secrets).
  const { data: authData, error: authError } = await client.auth.getUser();
  if (authError) throw authError;
  const authUser = authData?.user;
  if (!authUser || authUser.id !== userId) throw new Error('Your session has expired. Please sign in again.');
  files['account.json'] = toJson({
    id: authUser.id,
    email: authUser.email ?? null,
    created_at: authUser.created_at ?? null,
    last_sign_in_at: authUser.last_sign_in_at ?? null,
    providers: authUser.app_metadata?.providers ?? (authUser.app_metadata?.provider ? [authUser.app_metadata.provider] : []),
    user_metadata: authUser.user_metadata ?? {},
  });
  step();

  const record = async (file, table, run) => {
    try {
      const rows = await run();
      results[file] = rows;
      files[file] = toJson(rows);
      sections.push({ file, table, rows: rows.length });
    } catch (err) {
      sections.push({ file, table, rows: 0, error: err?.message || String(err) });
    }
    step();
  };

  await Promise.all(
    EXPORT_SOURCES.map(({ file, table, column }) =>
      record(file, table, () => fetchAllRows(client, table, column, userId))
    )
  );

  if (sections.every((s) => s.error)) {
    throw new Error('Could not read any of your data. Please try again later.');
  }

  // Songs inside the user's own playlists.
  const playlistIds = (results['playlists/playlists.json'] || []).map((p) => p.id).filter(Boolean);
  await record(PLAYLIST_SONGS_FILE, TABLES.PLAYLIST_SONGS, async () => {
    const rows = [];
    for (let i = 0; i < playlistIds.length; i += IN_CHUNK_SIZE) {
      rows.push(...(await fetchAllRows(client, TABLES.PLAYLIST_SONGS, 'playlist_id', playlistIds.slice(i, i + IN_CHUNK_SIZE))));
    }
    return rows;
  });

  // Uploaded images: profile picture(s) and images attached to feed posts.
  const profile = (results['profile/profile.json'] || [])[0] || {};
  const mediaUrls = [
    profile.display_photo_url,
    ...(results['feed/posts.json'] || []).map((p) => p.image_url),
  ];
  const media = [];
  const seen = new Set();
  for (const url of mediaUrls) {
    const target = parseStorageUrl(url);
    if (!target) continue;
    const file = `media/${target.bucket}/${target.path}`;
    if (seen.has(file)) continue;
    seen.add(file);
    try {
      const { data, error } = await client.storage.from(target.bucket).download(target.path);
      if (error) throw error;
      files[file] = new Uint8Array(await data.arrayBuffer());
      media.push({ url, file });
    } catch (err) {
      media.push({ url, error: err?.message || String(err) });
    }
  }
  step();

  sections.sort((a, b) => a.file.localeCompare(b.file));
  const manifest = {
    format: 'maimai-queue-check-user-export',
    format_version: 1,
    exported_at: now.toISOString(),
    user_id: userId,
    sections,
    media,
  };
  files['manifest.json'] = toJson(manifest);
  files['README.txt'] = buildReadme(manifest);

  // Images are already compressed; store them as-is and deflate the JSON.
  const zipInput = {};
  for (const [name, bytes] of Object.entries(files)) {
    zipInput[name] = name.startsWith('media/') ? [bytes, { level: 0 }] : bytes;
  }
  const zip = zipSync(zipInput, { level: 6, mtime: now });
  const filename = `maimai-queue-check-data-${now.toISOString().slice(0, 10)}.zip`;

  return { zip, filename, manifest };
}

export const dataExportService = { createUserDataExport };
