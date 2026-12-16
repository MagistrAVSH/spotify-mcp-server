import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { connect, mockConfig, mockHttp, resultText } from './helpers.js';

const row = (id, by, name = id) => ({
  added_by: { id: by },
  item: {
    id,
    uri: `spotify:track:${id}`,
    name,
    duration_ms: 61000,
    artists: [{ name: 'Artist' }],
  },
});
const page = (url, items) => ({
  url: `${url}?limit=50&offset=0`,
  response: { items, total: items.length },
});
const me = { url: 'me', response: { id: 'me' } };

function tempState(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-playlist-'));
  process.env.SPOTIFY_CROSS_PLAYLISTS_FILE = path.join(dir, 'state.json');
  t.after(() => {
    delete process.env.SPOTIFY_CROSS_PLAYLISTS_FILE;
    fs.rmSync(dir, { recursive: true });
  });
}

test('checkPlaylists lists new tracks from every friend, minus rejected ones, and remembers the lists', async (t) => {
  tempState(t);
  mockConfig(t);
  const round = [
    me,
    page('me/playlists', [
      { id: 'P', name: 'From Dark' },
      { id: 'K', name: 'From Kolya' },
      { id: 'X', name: 'Trash' },
    ]),
    page('playlists/X/items', [row('bad-single', 'me', 'Bad')]),
    page('playlists/P/items', [
      row('mine', 'me'),
      row('good', 'dark'),
      row('bad-album', 'dark', 'Bad'),
      { ...row('file', 'dark'), is_local: true },
      { added_by: { id: 'dark' }, item: null },
    ]),
    page('playlists/K/items', [row('good', 'kolya'), row('other', 'kolya')]),
  ];
  mockHttp(t, [...round, ...round]);
  const client = await connect(t);

  const first = await client.callTool({
    name: 'checkPlaylists',
    arguments: { playlists: ['from dark', 'From Kolya'], exclude: ['TRASH'] },
  });
  assert.equal(
    resultText(first),
    '2 tracks new\n\n' +
      'From Dark:\n1. "good" by Artist (1:01) - ID: good\n\n' +
      'From Kolya:\n2. "other" by Artist (1:01) - ID: other',
  );
  const second = await client.callTool({
    name: 'checkPlaylists',
    arguments: {},
  });
  assert.equal(resultText(second), 'Nothing new in From Dark, From Kolya.');
});

test('checkPlaylists asks for an ID when several playlists share the name', async (t) => {
  tempState(t);
  mockConfig(t);
  mockHttp(t, [
    me,
    page('me/playlists', [
      { id: 'A', name: 'Same' },
      { id: 'B', name: 'same' },
    ]),
  ]);
  const client = await connect(t);
  const result = await client.callTool({
    name: 'checkPlaylists',
    arguments: { playlists: ['Same'] },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Pass an ID instead: A, B/);
});

test('checkPlaylists keeps what other requests saved while it was fetching', async (t) => {
  tempState(t);
  mockConfig(t);
  const file = process.env.SPOTIFY_CROSS_PLAYLISTS_FILE;
  const saved = (seen) => ({ playlists: ['P'], exclude: [], seen });
  mockHttp(t, [
    me,
    page('me/playlists', [{ id: 'P', name: 'Shared' }]),
    {
      url: 'playlists/P/items?limit=50&offset=0',
      get response() {
        fs.writeFileSync(
          file,
          JSON.stringify({ other: saved(['a']), me: saved(['b']) }),
        );
        return { items: [row('new', 'friend')], total: 1 };
      },
    },
  ]);
  const client = await connect(t);
  await client.callTool({
    name: 'checkPlaylists',
    arguments: { playlists: ['Shared'] },
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    other: saved(['a']),
    me: saved(['b', 'spotify:track:new', 'artist | new']),
  });
});

test('checkPlaylists does not offer another copy of a song it already showed', async (t) => {
  tempState(t);
  mockConfig(t);
  const round = [
    me,
    page('me/playlists', [{ id: 'P', name: 'Shared' }]),
    page('playlists/P/items', [
      row('single', 'friend', 'Song'),
      row('album', 'friend', 'Song'),
    ]),
  ];
  mockHttp(t, [...round, ...round]);
  const client = await connect(t);

  const first = await client.callTool({
    name: 'checkPlaylists',
    arguments: { playlists: ['Shared'] },
  });
  assert.equal(
    resultText(first),
    '1 track new\n\nShared:\n1. "Song" by Artist (1:01) - ID: single',
  );
  const second = await client.callTool({
    name: 'checkPlaylists',
    arguments: {},
  });
  assert.equal(resultText(second), 'Nothing new in Shared.');
});

test('saveTracks puts tracks into the library', async (t) => {
  mockConfig(t);
  mockHttp(t, [
    {
      url: 'me/library?uris=spotify%3Atrack%3A1%2Cspotify%3Atrack%3A2',
      method: 'PUT',
    },
  ]);
  const client = await connect(t);
  const result = await client.callTool({
    name: 'saveTracks',
    arguments: { trackIds: ['1', '2'] },
  });
  assert.equal(resultText(result), 'Saved 2 tracks to your Liked Songs');
});

const liked = (rows) => page('me/tracks', rows);
const played = (...tracks) => ({
  url: 'me/player/recently-played?limit=50',
  response: { items: tracks.map((track) => ({ track })) },
});
const track = (id, name = id) => ({
  url: `tracks/${id}`,
  response: row(id, 'me', name).item,
});

test('addTracksToPlaylist inserts after the current track and skips known songs', async (t) => {
  tempState(t);
  fs.writeFileSync(
    process.env.SPOTIFY_CROSS_PLAYLISTS_FILE,
    JSON.stringify({ me: { playlists: [], exclude: ['X'], seen: [] } }),
  );
  mockConfig(t);
  mockHttp(t, [
    me,
    page('playlists/X/items', [row('rejected', 'me')]),
    liked([{ track: row('liked-album', 'me', 'Liked').item }]),
    played(),
    track('rejected'),
    track('likedSingle', 'Liked'),
    track('new'),
    {
      url: 'me/player',
      response: {
        context: { uri: 'spotify:playlist:Q' },
        item: { uri: 'spotify:track:b' },
      },
    },
    page('playlists/Q/items', [row('a'), row('b'), row('c')]),
    {
      url: 'playlists/Q/items',
      method: 'POST',
      body: { uris: ['spotify:track:new'], position: 2 },
    },
    me,
  ]);
  const client = await connect(t);
  const result = await client.callTool({
    name: 'addTracksToPlaylist',
    arguments: {
      playlistId: 'Q',
      trackIds: ['rejected', 'likedSingle', 'new'],
      next: true,
      skipKnown: true,
    },
  });
  assert.equal(
    resultText(result),
    'Successfully added 1 item to playlist (ID: Q), next up. ' +
      'Skipped as already known: "rejected" by Artist, "Liked" by Artist.',
  );
  const state = JSON.parse(
    fs.readFileSync(process.env.SPOTIFY_CROSS_PLAYLISTS_FILE, 'utf8'),
  );
  assert.deepEqual(state.me.suggested, ['artist | new']);
  assert.deepEqual(state.me.exclude, ['X']);
});

test('addTracksToPlaylist with next changes nothing when another playlist is playing', async (t) => {
  mockConfig(t);
  mockHttp(t, [
    {
      url: 'me/player',
      response: { context: null, item: { uri: 'spotify:track:b' } },
    },
  ]);
  const client = await connect(t);
  const result = await client.callTool({
    name: 'addTracksToPlaylist',
    arguments: { playlistId: 'Q', trackIds: ['new'], next: true },
  });
  assert.match(
    result.content[0].text,
    /next only works while this playlist is playing/,
  );
});

test('addToQueue with skipKnown queues nothing when every track is known', async (t) => {
  tempState(t);
  mockConfig(t);
  mockHttp(t, [me, liked([]), played(row('a', 'me').item), track('a')]);
  const client = await connect(t);
  const result = await client.callTool({
    name: 'addToQueue',
    arguments: { trackIds: ['a'], skipKnown: true },
  });
  assert.equal(
    resultText(result),
    'Nothing queued. Skipped as already known: "a" by Artist.',
  );
});

test('skipKnown refuses IDs that would change the API path', async (t) => {
  tempState(t);
  mockConfig(t);
  mockHttp(t, [me, liked([]), played()]);
  const client = await connect(t);
  const result = await client.callTool({
    name: 'addTracksToPlaylist',
    arguments: {
      playlistId: 'Q',
      trackIds: ['spotify:track:../me'],
      skipKnown: true,
    },
  });
  assert.match(
    result.content[0].text,
    /not a Spotify track or episode: spotify:track:\.\.\/me/,
  );
});
