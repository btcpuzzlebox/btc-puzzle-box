// Preloaded with --require: ANY attempt to use the network throws. Proves "makes no network requests" instead of asserting it.
const boom = (what) => () => { throw new Error('NETWORK ACCESS ATTEMPTED (' + what + ')'); };
require('node:net').Socket.prototype.connect = boom('socket');
require('node:dns').lookup = boom('dns');
globalThis.fetch = boom('fetch');
globalThis.WebSocket = class { constructor() { boom('WebSocket')(); } };
