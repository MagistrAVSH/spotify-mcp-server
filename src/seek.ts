import { z } from 'zod';
import { USER_AGENT } from './discover.js';
import { defineTool } from './tool.js';
import type { SpotifyHandlerExtra } from './types.js';
import { formatDuration, spotifyFetch } from './utils.js';

const INTRO_MS = 15_000;
const HOOK_GAP_MS = 20_000;
// Lyrics are written by strangers and the search is quadratic; real songs stay far below this.
const MAX_LYRICS_LENGTH = 50_000;
const MAX_LINES = 500;

type Playing = {
  name: string;
  duration_ms: number;
  artists?: Array<{ name: string }>;
};

/**
 * The chorus is the pair of neighbouring lines that repeats most, on a tie the one opening the longest
 * repeated block. Returns its first start after the intro, in ms. Closer repeats are a looped hook.
 */
export function chorusStart(lrc: string): number | undefined {
  if (lrc.length > MAX_LYRICS_LENGTH) return undefined;
  const lines = [...lrc.matchAll(/^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/gm)]
    .map(([, m, s, text]) => ({
      ms: Math.round((Number(m) * 60 + Number(s)) * 1000),
      text: text
        .toLowerCase()
        .replace(/[^\p{L}\p{N} ]/gu, '')
        .trim(),
    }))
    .filter((line) => line.text);
  if (lines.length > MAX_LINES) return undefined;
  const samePair = (i: number, j: number) =>
    j + 1 < lines.length &&
    lines[i].text === lines[j].text &&
    lines[i + 1].text === lines[j + 1].text;
  const run = (i: number, j: number) => {
    let n = 0;
    while (j + n < lines.length && lines[i + n].text === lines[j + n].text) n++;
    return n;
  };
  let best = { at: [0], length: 0 };
  for (let i = 0; i < lines.length; i++) {
    const at = [i];
    for (let j = i + 1; j < lines.length; j++) {
      const gap = lines[j].ms - lines[at[at.length - 1]].ms;
      if (gap >= HOOK_GAP_MS && samePair(i, j)) at.push(j);
    }
    const length = at.length > 1 ? run(i, at[1]) : 0;
    if (
      at.length > best.at.length ||
      (at.length === best.at.length && length > best.length)
    ) {
      best = { at, length };
    }
  }
  if (best.length === 0) return undefined;
  const starts = best.at.map((i) => lines[i].ms);
  return starts.find((ms) => ms >= INTRO_MS) ?? starts[0];
}

async function chorusOf(track: Playing) {
  if (!track.artists?.length) throw new Error('only songs have a chorus');
  const query = new URLSearchParams({
    artist_name: track.artists[0].name,
    track_name: track.name,
    duration: String(Math.round(track.duration_ms / 1000)),
  });
  const res = await fetch(`https://lrclib.net/api/get?${query}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  const lyrics = res?.ok
    ? ((await res.json()) as { syncedLyrics?: string | null }).syncedLyrics
    : undefined;
  const start = lyrics ? chorusStart(lyrics) : undefined;
  return {
    ms: (start ?? track.duration_ms * 0.25) - 1000,
    guessed: start === undefined,
  };
}

export async function seek(to: {
  position?: number;
  offset?: number;
  chorus?: boolean;
}) {
  const playback = await spotifyFetch<
    { progress_ms: number | null; item: Playing | null } | undefined
  >('me/player');
  const track = playback?.item;
  if (!track) throw new Error('nothing is playing');
  const { ms, guessed } = to.chorus
    ? await chorusOf(track)
    : {
        ms:
          (to.position ?? 0) * 1000 +
          (to.offset === undefined
            ? 0
            : (playback.progress_ms ?? 0) + to.offset * 1000),
        guessed: false,
      };
  const position = Math.round(
    Math.min(Math.max(ms, 0), Math.max(track.duration_ms - 1000, 0)),
  );
  await spotifyFetch('me/player/seek', {
    method: 'PUT',
    query: { position_ms: position },
  });
  return { track, position, guessed };
}

const seekPlayback = defineTool({
  name: 'seekPlayback',
  description:
    'Jump within the current track: to a position, by an offset, or to the chorus. ' +
    'The chorus is found from timed lyrics (LRCLIB); without them it is a guess. Pass exactly one parameter.',
  schema: {
    position: z
      .number()
      .min(0)
      .optional()
      .describe('Seconds from the start of the track; 0 restarts it'),
    offset: z
      .number()
      .optional()
      .describe('Seconds to jump from here: 30 forward, -10 back'),
    chorus: z.literal(true).optional().describe('Jump to the first chorus'),
  },
  handler: async (args, _extra: SpotifyHandlerExtra) => {
    try {
      const given = [args.position, args.offset, args.chorus];
      if (given.filter((value) => value !== undefined).length !== 1) {
        throw new Error('pass exactly one of position, offset or chorus');
      }
      const { track, position, guessed } = await seek(args);
      const note = guessed ? ' No timed lyrics, so this is a guess.' : '';
      return {
        content: [
          {
            type: 'text',
            text: `Playing "${track.name}" from ${formatDuration(position)}.${note}`,
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: `Error seeking: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        isError: true,
      };
    }
  },
});

export const seekTools = [seekPlayback];
