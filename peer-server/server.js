const { PeerServer } = require('peer');

const port = Number(process.env.PORT) || 9000;
const path = process.env.PEER_PATH || '/peerjs';
const key = process.env.PEER_KEY || 'peerjs';
const proxied = process.env.PEER_PROXIED === 'true';

const server = PeerServer({
  host: '0.0.0.0',
  port,
  path,
  key,
  proxied,
  allow_discovery: true,
});

server.on('connection', (client) => {
  console.log(`Peer connected: ${client.getId()}`);
});

server.on('disconnect', (client) => {
  console.log(`Peer disconnected: ${client.getId()}`);
});

console.log(`PeerServer listening on port ${port} at ${path}`);
