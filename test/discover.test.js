import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mixArtists, pickMatch } from '../build/discover.js';
import { chorusStart } from '../build/seek.js';
import { connect, mockConfig, mockHttp, resultText } from './helpers.js';

const hit = (name, artist) => ({
  id: name,
  uri: `spotify:track:${name}`,
  name,
  artists: [{ name: artist }],
});
const lrc = (lines) =>
  lines
    .map(([s, text]) => `[${Math.floor(s / 60)}:${s % 60}] ${text}`)
    .join('\n');

test('pickMatch prefers the exact studio version by the same artist', () => {
  const found = [
    hit('Run! - Live', 'Exit Eden'),
    hit('Run', 'Other'),
    hit('Run! (feat. Marko)', 'Exit Eden'),
    hit('Run!', 'Exit Eden'),
  ];
  assert.equal(pickMatch(found, 'exit eden', 'Run'), found[3]);
  assert.equal(pickMatch(found.slice(0, 3), 'Exit Eden', 'Run!'), found[2]);
  assert.equal(pickMatch(found.slice(0, 2), 'Exit Eden', 'Run!'), undefined);
});

test('mixArtists ranks by score with at most 2 songs per artist, 1 for the given one', () => {
  const rec = (artist_credit_name, recording_name, score) => ({
    artist_credit_name,
    recording_name,
    score,
  });
  const list = [
    rec('B', '1', 1),
    rec('B', '2', 9),
    rec('b', '2', 8),
    rec('B', '3', 7),
    rec('S', '4', 5),
    rec('S', '5', 4),
  ];
  assert.deepEqual(mixArtists(list, 'S'), ['B — 2', 'B — 3', 'S — 4']);
});

test('chorusStart skips a looped intro hook and repeated verse lines', () => {
  const song = [
    [3, 'h'],
    [6, 'i'],
    [12, 'h'],
    [15, 'i'],
    [57, 'v'],
    [62, 'w'],
    [68, 'c'],
    [74, 'd'],
    [80, 'e'],
    [116, 'v'],
    [121, 'w'],
    [128, 'x'],
    [178, 'c'],
    [183, 'd'],
    [189, 'e'],
  ];
  assert.equal(chorusStart(lrc(song)), 68000);
  assert.equal(
    chorusStart(
      lrc([
        [1, 'a'],
        [2, 'b'],
      ]),
    ),
    undefined,
  );
});

test('findTracks returns IDs and names what it could not find', async (t) => {
  mockConfig(t);
  mockHttp(t, [
    {
      url: 'search?q=Exit+Eden+Run&type=track&limit=10',
      response: { tracks: { items: [hit('Run', 'Exit Eden')] } },
    },
    {
      url: 'search?q=Nobody+Nothing&type=track&limit=10',
      response: { tracks: { items: [hit('Run', 'Exit Eden')] } },
    },
  ]);
  const client = await connect(t);
  const result = await client.callTool({
    name: 'findTracks',
    arguments: {
      songs: [
        { artist: 'Exit Eden', title: 'Run' },
        { artist: 'Nobody', title: 'Nothing' },
      ],
    },
  });
  assert.equal(
    resultText(result),
    '1. "Run" by Exit Eden - ID: Run\nNot found: "Nothing" by Nobody',
  );
});

test('seekPlayback jumps to the chorus, by an offset, and rejects two targets', async (t) => {
  mockConfig(t);
  const playing = {
    url: 'me/player',
    response: {
      progress_ms: 50000,
      item: { name: 'S', duration_ms: 60000, artists: [{ name: 'A' }] },
    },
  };
  mockHttp(t, [
    playing,
    {
      url: 'https://lrclib.net/api/get?artist_name=A&track_name=S&duration=60',
      authorization: null,
      response: {
        syncedLyrics: lrc([
          [20, 'c'],
          [22, 'd'],
          [45, 'c'],
          [47, 'd'],
        ]),
      },
    },
    { url: 'me/player/seek?position_ms=19000', method: 'PUT' },
    playing,
    { url: 'me/player/seek?position_ms=59000', method: 'PUT' },
  ]);
  const client = await connect(t);
  const call = (args) =>
    client.callTool({ name: 'seekPlayback', arguments: args });
  assert.equal(
    resultText(await call({ chorus: true })),
    'Playing "S" from 0:19.',
  );
  assert.equal(
    resultText(await call({ offset: 30 })),
    'Playing "S" from 0:59.',
  );
  assert.equal((await call({ position: 1, offset: 1 })).isError, true);
});

test('getSimilarTracks stops at the first failure instead of waiting for every song', async (t) => {
  mockHttp(t, [
    {
      url: 'https://musicbrainz.org/ws/2/recording?query=recording%3A%22S%22+AND+artist%3A%22A%22&fmt=json&limit=10',
      authorization: null,
      status: 500,
      response: {},
    },
  ]);
  const client = await connect(t);
  const result = await client.callTool({
    name: 'getSimilarTracks',
    arguments: {
      songs: [
        { artist: 'A', title: 'S (feat. B)' },
        { artist: 'C', title: 'D' },
      ],
    },
  });
  assert.match(
    resultText(result),
    /^ListenBrainz is unavailable \(musicbrainz.org answered 500\)/,
  );
});

test('getPersonalPicks is optional and remembers the username', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'picks-'));
  process.env.SPOTIFY_CROSS_PLAYLISTS_FILE = path.join(dir, 'state.json');
  t.after(() => {
    delete process.env.SPOTIFY_CROSS_PLAYLISTS_FILE;
    fs.rmSync(dir, { recursive: true });
  });
  mockConfig(t);
  const me = { url: 'me', response: { id: 'me' } };
  const api = 'https://api.listenbrainz.org/1';
  const list = (id, title, track) => ({
    playlist: {
      identifier: `https://listenbrainz.org/playlist/${id}`,
      title,
      track,
    },
  });
  const picks = [
    {
      url: `${api}/user/max/playlists/createdfor`,
      authorization: null,
      response: {
        playlists: [list('j', 'Weekly Jams'), list('e', 'Weekly Exploration')],
      },
    },
    {
      url: `${api}/playlist/e`,
      authorization: null,
      response: list('e', 'Weekly Exploration', [{ creator: 'A', title: 'S' }]),
    },
  ];
  mockHttp(t, [me, me, ...picks, me, ...picks]);
  const client = await connect(t);
  const call = async (args) =>
    resultText(
      await client.callTool({ name: 'getPersonalPicks', arguments: args }),
    );
  assert.match(await call({}), /No ListenBrainz profile is set up/);
  const expected = 'Weekly Exploration:\n- A — S';
  assert.equal(await call({ listenBrainzUser: 'max' }), expected);
  assert.equal(await call({}), expected);
});

test('chorusStart gives up on absurdly long lyrics', () => {
  const lines = Array.from({ length: 501 }, (_, i) => [i * 30, 'a']);
  assert.equal(chorusStart(lrc(lines)), undefined);
  assert.equal(chorusStart(lrc(lines.slice(0, 500))), 30000);
  assert.equal(chorusStart('x'.repeat(50_001)), undefined);
});
