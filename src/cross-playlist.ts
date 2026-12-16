import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { defineTool } from './tool.js';
import type { SpotifyHandlerExtra } from './types.js';
import { formatDuration, spotifyFetch, writeFileAtomic } from './utils.js';

const PAGE_SIZE = 50;

type Track = {
  id: string;
  uri: string;
  name: string;
  duration_ms: number;
  artists?: Array<{ name: string }>;
};
type PlaylistItem = {
  is_local?: boolean;
  added_by?: { id: string } | null;
  item: Track | null;
};
type Playlist = { id: string; name: string };
type UserState = {
  playlist?: string;
  exclude?: string[];
  seen: Record<string, string[]>;
};

const stateFile = () =>
  process.env.SPOTIFY_CROSS_PLAYLISTS_FILE ??
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '../cross-playlists.json',
  );

function loadState(): Record<string, UserState> {
  const file = stateFile();
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}

async function fetchAll<T>(endpoint: string): Promise<T[]> {
  const all: T[] = [];
  for (;;) {
    const page = await spotifyFetch<{ items: T[]; total: number }>(endpoint, {
      query: { limit: PAGE_SIZE, offset: all.length },
    });
    all.push(...page.items);
    if (page.items.length === 0 || all.length >= page.total) return all;
  }
}

function findPlaylist(library: Playlist[], wanted: string): Playlist {
  const name = wanted.trim().toLowerCase();
  const hits = library.filter(
    (p) => p && (p.id === wanted || p.name.trim().toLowerCase() === name),
  );
  if (hits.length === 1) return hits[0];
  throw new Error(
    hits.length === 0
      ? `No playlist "${wanted}" in your library. Add it to your library in Spotify first.`
      : `${hits.length} playlists are called "${wanted}". Pass an ID instead: ${hits.map((p) => p.id).join(', ')}`,
  );
}

// The same song often has several IDs (single, album, deluxe edition).
const songKey = (track: Track) =>
  `${track.artists?.[0]?.name ?? ''} | ${track.name}`.toLowerCase();

const plural = (n: number) => `${n} track${n === 1 ? '' : 's'}`;

const failure = (action: string, error: unknown) => ({
  content: [
    {
      type: 'text' as const,
      text: `Error ${action}: ${error instanceof Error ? error.message : String(error)}`,
    },
  ],
  isError: true,
});

const checkPlaylist = defineTool({
  name: 'checkPlaylist',
  description:
    'Show what other people added to a shared playlist since the last check, then offer to queue it. ' +
    'Takes the playlist by name. Tracks in the "exclude" playlists (rejected or already known ones) are left out. ' +
    'The names are remembered, so later calls need no arguments. Every track is shown once.',
  schema: {
    playlist: z
      .string()
      .optional()
      .describe('Name or ID of the shared playlist (default: last used)'),
    exclude: z
      .array(z.string())
      .optional()
      .describe(
        'Names or IDs of playlists whose tracks must not be offered (default: last used)',
      ),
  },
  handler: async (args, _extra: SpotifyHandlerExtra) => {
    try {
      const { id: me } = await spotifyFetch<{ id: string }>('me');
      const state = loadState();
      const mine = state[me] ?? { seen: {} };
      const wanted = args.playlist ?? mine.playlist;
      if (!wanted) throw new Error('Pass the playlist name the first time.');

      const library = await fetchAll<Playlist>('me/playlists');
      const playlist = findPlaylist(library, wanted);
      const exclude = (args.exclude ?? mine.exclude ?? []).map(
        (name) => findPlaylist(library, name).id,
      );

      const items = await fetchAll<PlaylistItem>(
        `playlists/${playlist.id}/items`,
      );

      const seen = mine.seen[playlist.id] ?? [];
      const skip = new Set(seen);
      for (const id of exclude) {
        for (const { item } of await fetchAll<PlaylistItem>(
          `playlists/${id}/items`,
        )) {
          if (item) skip.add(item.uri).add(songKey(item));
        }
      }
      const fresh: Track[] = [];
      for (const { item, added_by, is_local } of items) {
        if (!item || is_local || added_by?.id === me) continue;
        if (skip.has(item.uri) || skip.has(songKey(item))) continue;
        skip.add(item.uri);
        fresh.push(item);
      }

      state[me] = {
        playlist: playlist.id,
        exclude,
        seen: {
          ...mine.seen,
          [playlist.id]: [...seen, ...fresh.map((track) => track.uri)],
        },
      };
      writeFileAtomic(stateFile(), JSON.stringify(state, null, 2));

      const list = fresh
        .map(
          (track, i) =>
            `${i + 1}. "${track.name}" by ${track.artists?.map((a) => a.name).join(', ') ?? 'Unknown'} (${formatDuration(track.duration_ms)}) - ID: ${track.id}`,
        )
        .join('\n');
      const text =
        fresh.length === 0
          ? `Nothing new in "${playlist.name}".`
          : `${plural(fresh.length)} new in "${playlist.name}":\n\n${list}`;
      return { content: [{ type: 'text', text }] };
    } catch (error) {
      return failure('checking the playlist', error);
    }
  },
});

const saveTracks = defineTool({
  name: 'saveTracks',
  description:
    'Save one or more tracks to the user\'s "Liked Songs" library (max 40 per request)',
  schema: {
    trackIds: z
      .array(z.string())
      .min(1)
      .max(40)
      .describe('Array of Spotify track IDs to save (max 40)'),
  },
  handler: async (args, _extra: SpotifyHandlerExtra) => {
    try {
      const uris = args.trackIds.map((id) => `spotify:track:${id}`).join(',');
      await spotifyFetch('me/library', { method: 'PUT', query: { uris } });
      return {
        content: [
          {
            type: 'text',
            text: `Saved ${plural(args.trackIds.length)} to your Liked Songs`,
          },
        ],
      };
    } catch (error) {
      return failure('saving tracks to Liked Songs', error);
    }
  },
});

export const crossPlaylistTools = [checkPlaylist, saveTracks];
