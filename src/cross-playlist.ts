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
type UserState = { playlists: string[]; exclude: string[]; seen: string[] };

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

const checkPlaylists = defineTool({
  name: 'checkPlaylists',
  description:
    'Show what other people added to shared playlists since the last check, then offer to queue it. ' +
    'Takes any number of playlists by name, for example one per friend. ' +
    'Tracks in the "exclude" playlists (rejected or already known ones) are left out. ' +
    'Both lists are remembered, so later calls need no arguments; passing a list replaces the remembered one. ' +
    'Every track is shown once.',
  schema: {
    playlists: z
      .array(z.string())
      .min(1)
      .optional()
      .describe('Names or IDs of the shared playlists (default: last used)'),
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
      const mine = loadState()[me] ?? { playlists: [], exclude: [], seen: [] };
      const wanted = args.playlists ?? mine.playlists;
      if (wanted.length === 0) {
        throw new Error('Pass the playlist names the first time.');
      }

      const library = await fetchAll<Playlist>('me/playlists');
      const playlists = wanted.map((name) => findPlaylist(library, name));
      const exclude = (args.exclude ?? mine.exclude).map(
        (name) => findPlaylist(library, name).id,
      );

      const skip = new Set(mine.seen);
      for (const id of exclude) {
        for (const { item } of await fetchAll<PlaylistItem>(
          `playlists/${id}/items`,
        )) {
          if (item) skip.add(item.uri).add(songKey(item));
        }
      }

      const fresh: Track[] = [];
      const sections: string[] = [];
      for (const playlist of playlists) {
        const lines: string[] = [];
        for (const { item, added_by, is_local } of await fetchAll<PlaylistItem>(
          `playlists/${playlist.id}/items`,
        )) {
          if (!item || is_local || added_by?.id === me) continue;
          if (skip.has(item.uri) || skip.has(songKey(item))) continue;
          skip.add(item.uri).add(songKey(item));
          fresh.push(item);
          lines.push(
            `${fresh.length}. "${item.name}" by ${item.artists?.map((a) => a.name).join(', ') ?? 'Unknown'} (${formatDuration(item.duration_ms)}) - ID: ${item.id}`,
          );
        }
        if (lines.length > 0) {
          sections.push(`${playlist.name}:\n${lines.join('\n')}`);
        }
      }

      // Re-read: another request may have saved while this one was fetching.
      const state = loadState();
      const seen = new Set(state[me]?.seen);
      for (const track of fresh) seen.add(track.uri).add(songKey(track));
      state[me] = {
        playlists: playlists.map((p) => p.id),
        exclude,
        seen: [...seen],
      };
      writeFileAtomic(stateFile(), JSON.stringify(state, null, 2));

      const text =
        fresh.length === 0
          ? `Nothing new in ${playlists.map((p) => p.name).join(', ')}.`
          : `${plural(fresh.length)} new\n\n${sections.join('\n\n')}`;
      return { content: [{ type: 'text', text }] };
    } catch (error) {
      return failure('checking the playlists', error);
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

export const crossPlaylistTools = [checkPlaylists, saveTracks];
