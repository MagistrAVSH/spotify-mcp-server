import { z } from 'zod';
import { loadState, saveState } from './cross-playlist.js';
import { defineTool } from './tool.js';
import type { SpotifyHandlerExtra } from './types.js';
import { spotifyFetch } from './utils.js';

export const USER_AGENT = 'spotify-mcp-server';

type Found = {
  id: string;
  uri: string;
  name: string;
  artists: Array<{ name: string }>;
};
type Similar = {
  artist_credit_name: string;
  recording_name: string;
  score: number;
};

const plain = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]/gu, '');
const VARIANT =
  /\b(live|remix|instrumental|acoustic|karaoke|orchestral|sped up|slowed)\b/i;

/** The result that really is this song: same artist, exact title first, no live or remix versions. */
export function pickMatch<T extends Pick<Found, 'name' | 'artists'>>(
  results: T[],
  artist: string,
  title: string,
): T | undefined {
  const same = results.filter(
    (t) =>
      t.artists.some((a) => plain(a.name) === plain(artist)) &&
      (VARIANT.test(title) || !VARIANT.test(t.name)),
  );
  return (
    same.find((t) => plain(t.name) === plain(title)) ??
    same.find((t) => plain(t.name).startsWith(plain(title)))
  );
}

export async function findTrack(artist: string, title: string) {
  const { tracks } = await spotifyFetch<{ tracks: { items: Found[] } }>(
    'search',
    { query: { q: `${artist} ${title}`, type: 'track', limit: 10 } },
  );
  return pickMatch(tracks.items, artist, title);
}

const ALGORITHM =
  'session_based_days_7500_session_300_contribution_5_threshold_15_limit_50_skip_30_top_n_listeners_1000';
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

async function openData<T>(url: string): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const { host } = new URL(url);
    let problem: string;
    let attempts: number;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) return (await res.json()) as T;
      problem = `${host} answered ${res.status}`;
      // MusicBrainz answers 503 when asked more than once a second.
      attempts = res.status === 503 ? 4 : 1;
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      problem = `${host} ${timedOut ? 'did not answer' : 'could not be reached'}`;
      attempts = timedOut ? 1 : 2;
    }
    if (attempt >= attempts) throw new Error(problem);
    await sleep(2500);
  }
}

/** Best matches first, at most 2 songs per artist, or one band fills the whole list. */
export function mixArtists(list: Similar[], seedArtist: string): string[] {
  const perArtist = new Map([[plain(seedArtist), 1]]);
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const r of [...list].sort((a, b) => b.score - a.score)) {
    const artist = plain(r.artist_credit_name);
    const song = artist + plain(r.recording_name);
    const count = perArtist.get(artist) ?? 0;
    if (count >= 2 || seen.has(song)) continue;
    perArtist.set(artist, count + 1);
    seen.add(song);
    lines.push(`${r.artist_credit_name} — ${r.recording_name}`);
  }
  return lines;
}

/** Songs people play in the same sitting, from ListenBrainz open data. No key or account needed. */
export async function similarTo(
  artist: string,
  title: string,
): Promise<string[]> {
  const quote = (text: string) => `"${text.replaceAll('"', '')}"`;
  const clean = title.replace(/\s*[([].*$| - .*$/g, '');
  const search = new URLSearchParams({
    query: `recording:${quote(clean)} AND artist:${quote(artist)}`,
    fmt: 'json',
    limit: '10',
  });
  const { recordings } = await openData<{ recordings: Array<{ id: string }> }>(
    `https://musicbrainz.org/ws/2/recording?${search}`,
  );
  if (recordings.length === 0) return [];
  const query = new URLSearchParams([
    ['algorithm', ALGORITHM],
    ...recordings.map((r) => ['recording_mbids', r.id]),
  ]);
  return mixArtists(
    await openData<Similar[]>(
      `https://labs.api.listenbrainz.org/similar-recordings/json?${query}`,
    ),
    artist,
  );
}

const song = z.object({
  artist: z.string().min(1).describe('Artist name'),
  title: z.string().min(1).describe('Song title'),
});

const findTracks = defineTool({
  name: 'findTracks',
  description:
    'Find the Spotify IDs of up to 50 songs given by artist and title, in one call. ' +
    'Matches the artist exactly and leaves out live, remix and karaoke versions unless the title asks for one. ' +
    'Use it to turn song suggestions into IDs for addToQueue, addTracksToPlaylist or createPlaylist.',
  schema: { songs: z.array(song).min(1).max(50) },
  handler: async (args, _extra: SpotifyHandlerExtra) => {
    const lines: string[] = [];
    const missing: string[] = [];
    try {
      for (const { artist, title } of args.songs) {
        const track = await findTrack(artist, title);
        if (track) {
          lines.push(
            `${lines.length + 1}. "${track.name}" by ${track.artists.map((a) => a.name).join(', ')} - ID: ${track.id}`,
          );
        } else {
          missing.push(`"${title}" by ${artist}`);
        }
      }
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: `Error finding tracks: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        isError: true,
      };
    }
    if (missing.length > 0) lines.push(`Not found: ${missing.join(', ')}`);
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  },
});

const getSimilarTracks = defineTool({
  name: 'getSimilarTracks',
  description:
    'Songs that listeners play together with the given ones, from ListenBrainz (Spotify closed its own recommendations). ' +
    'Knows popular songs well and rare or non-English ones hardly at all: where it has no data, suggest songs from your own knowledge. ' +
    'Takes about 2 seconds per song. Pass the results to findTracks to get Spotify IDs.',
  schema: {
    songs: z.array(song).min(1).max(15),
    limit: z
      .number()
      .int()
      .min(1)
      .max(25)
      .optional()
      .describe('Similar songs per given song (default: 8)'),
  },
  handler: async (args, _extra: SpotifyHandlerExtra) => {
    const sections: string[] = [];
    for (const [i, { artist, title }] of args.songs.entries()) {
      if (i > 0) await sleep(1100); // MusicBrainz allows one request a second
      try {
        const found = (await similarTo(artist, title))
          .slice(0, args.limit ?? 8)
          .map((line) => `- ${line}`);
        sections.push(
          `"${title}" by ${artist}:\n${found.join('\n') || 'no data'}`,
        );
      } catch (error) {
        // Do not wait for the rest of the list on a service that is down.
        sections.push(
          `ListenBrainz is unavailable (${error instanceof Error ? error.message : String(error)}). ` +
            'Suggest songs from your own knowledge instead.',
        );
        break;
      }
    }
    return { content: [{ type: 'text', text: sections.join('\n\n') }] };
  },
});

type Playlist = {
  playlist: {
    identifier: string;
    title: string;
    track?: Array<{ title: string; creator: string }>;
  };
};

const getPersonalPicks = defineTool({
  name: 'getPersonalPicks',
  description:
    "Songs ListenBrainz picked for the user from their listening history. Optional: needs the user's ListenBrainz profile " +
    'with Spotify connected to it, and a few weeks of history. Only the public username is used, never a token. ' +
    'Pass the results to findTracks to get Spotify IDs.',
  schema: {
    listenBrainzUser: z
      .string()
      .regex(/^[^/?#]+$/)
      .optional()
      .describe('ListenBrainz username (default: last used)'),
  },
  handler: async (args, _extra: SpotifyHandlerExtra) => {
    const answer = (text: string) => ({
      content: [{ type: 'text' as const, text }],
    });
    try {
      const { id: me } = await spotifyFetch<{ id: string }>('me');
      const user = args.listenBrainzUser ?? loadState()[me]?.listenBrainzUser;
      if (!user) {
        return answer(
          'No ListenBrainz profile is set up. Use getSimilarTracks, which needs none.',
        );
      }
      const api = 'https://api.listenbrainz.org/1';
      const { playlists } = await openData<{ playlists: Playlist[] }>(
        `${api}/user/${encodeURIComponent(user)}/playlists/createdfor`,
      );
      if (args.listenBrainzUser) saveState(me, { listenBrainzUser: user });
      // "Exploration" holds songs the user has not heard yet, "Jams" the familiar ones.
      const newest =
        playlists.find((p) => /exploration/i.test(p.playlist.title)) ??
        playlists[0];
      const id = /\/playlist\/([\w-]+)/.exec(
        newest?.playlist.identifier ?? '',
      )?.[1];
      if (!id) {
        return answer(
          `ListenBrainz has no picks for ${user} yet; it needs a few weeks of listening history.`,
        );
      }
      const { playlist } = await openData<Playlist>(`${api}/playlist/${id}`);
      const lines = (playlist.track ?? []).map(
        (t) => `- ${t.creator} — ${t.title}`,
      );
      return answer(`${playlist.title}:\n${lines.join('\n')}`);
    } catch (error) {
      return answer(
        `ListenBrainz is unavailable (${error instanceof Error ? error.message : String(error)}). ` +
          'Suggest songs from your own knowledge instead.',
      );
    }
  },
});

export const discoverTools = [findTracks, getSimilarTracks, getPersonalPicks];
