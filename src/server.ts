import { McpServer } from '@modelcontextprotocol/server';
import { albumTools } from './albums.js';
import { crossPlaylistTools } from './cross-playlist.js';
import { discoverTools } from './discover.js';
import { playTools } from './play.js';
import { playlistTools } from './playlist.js';
import { queueTools } from './queue.js';
import { readTools } from './read.js';
import { seekTools } from './seek.js';

export function createServer() {
  const server = new McpServer({
    name: 'spotify-controller',
    version: '1.0.0',
  });

  [
    ...readTools,
    ...playTools,
    ...queueTools,
    ...albumTools,
    ...playlistTools,
    ...crossPlaylistTools,
    ...discoverTools,
    ...seekTools,
  ].forEach((tool) => {
    tool.register(server);
  });

  return server;
}
