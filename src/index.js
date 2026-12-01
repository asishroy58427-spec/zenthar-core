const express = require('express');
const cors = require('cors');
const { Blockchain } = require('./blockchain');
const C = require('./crypto');

const PORT = process.env.ZTH_PORT || 8081;
const PUBLIC_URL = process.env.PUBLIC_URL || '';
const SEED_NODES = (process.env.SEED_NODES || process.env.PEERS || '').split(',').map(x=>x.trim()).filter(Boolean);
const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));

const bc = new Blockchain();

const fs = require('fs');
const path = require('path');
const PEERS_FILE = path.join(process.env.ZTH_DATA_DIR || path.join(__dirname,'..','data'), 'peers.json');
let peers = new Set(SEED_NODES);
try { if (fs.existsSync(PEERS_FILE)) { const arr = JSON.parse(fs.readFileSync(PEERS_FILE,'utf8')); arr.forEach(u=>peers.add(u)); } } catch(e){}
function savePeers() { try { fs.writeFileSync(PEERS_FILE, JSON.stringify(Array.from(peers))); } catch(e){} }
function addPeer(url) { if (!url) return; peers.add(url.replace(/\/$/,'')); savePeers(); }
SEED_NODES.forEach(addPeer);

// SSE clients
const sseClients = new Set();
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(msg); } catch (e) { sseClients.delete(res); }
  }
}

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

// Status
app.get('/api/status', (req, res) => {
  res.json({
    name: 'Zenthar',
    ticker: 'ZTH',
    height: bc.height,
    difficulty: bc.difficulty,
    lastBlockHash: bc.latest.hash,
    mempoolSize: bc.mempool.length,
    peers: peers.size,
    publicUrl: PUBLIC_URL
  });
});

app.get('/api/blocks', (req, res) => {
  const limit = parseInt(req.query.limit || '20', 10);
  res.json(bc.getBlocks(limit));
});

app.get('/api/block/:id', (req, res) => {
  const id = req.params.id;
  let b = null;
  if (/^\d+$/.test(id)) b = bc.getBlockByHeight(parseInt(id, 10));
  else b = bc.getBlockByHash(id);
  if (!b) return res.status(404).json({ error: 'not found' });
  res.json(b);
});

app.get('/api/balance/:address', (req, res) => {
  res.json({ address: req.params.address, balance: bc.getBalance(req.params.address) });
});

app.get('/api/utxos/:address', (req, res) => {
  res.json(bc.getUtxos(req.params.address));
});

app.get('/api/history/:address', (req, res) => {
  res.json(bc.getHistory(req.params.address));
});

app.get('/api/tx/:id', (req, res) => {
  const r = bc.getTransaction(req.params.id);
  if (!r) return res.status(404).json({ error: 'not found' });
  res.json(r);
});

app.post('/api/tx', (req, res) => {
  const tx = req.body;
  const r = bc.addTransaction(tx);
  if (!r.ok) return res.status(400).json(r);
  broadcast('tx', { txId: r.txId });
  res.json(r);
});

// block template for pool
app.get('/api/blocktemplate', (req, res) => {
  const miner = req.query.miner || req.query.address;
  if (!miner) return res.status(400).json({ error: 'miner address required' });
  const tpl = bc.getBlockTemplate(miner);
  res.json(tpl);
});

app.post('/api/submitblock', (req, res) => {
  const r = bc.submitBlock(req.body);
  if (!r.ok) return res.status(400).json(r);
  broadcast('block', { height: r.height, hash: r.hash });
  res.json(r);
});

// JSON-RPC 2.0 endpoint (Bitcoin-like)
app.post('/', (req, res) => {
  const { method, params, id } = req.body || {};
  let result = null, error = null;
  try {
    switch (method) {
      case 'getblockcount': result = bc.height; break;
      case 'getbestblockhash': result = bc.latest.hash; break;
      case 'getdifficulty': result = bc.difficulty; break;
      case 'getbalance': result = bc.getBalance(params[0]); break;
      case 'sendrawtransaction': {
        const r = bc.addTransaction(params[0]);
        if (!r.ok) throw new Error(r.reason);
        result = r.txId;
        broadcast('tx', { txId: r.txId });
        break;
      }
      case 'getblocktemplate': {
        result = bc.getBlockTemplate(params[0]);
        break;
      }
      case 'submitblock': {
        const r = bc.submitBlock(params[0]);
        if (!r.ok) throw new Error(r.reason);
        result = r;
        broadcast('block', { height: r.height, hash: r.hash });
        break;
      }
      default: error = { code: -32601, message: 'Method not found' };
    }
  } catch (e) { error = { code: -1, message: e.message }; }
  res.json({ jsonrpc: '2.0', id: id != null ? id : null, result, error });
});

// helper: generate keypair
app.post('/api/keygen', (req, res) => {
  const kp = C.generateKeyPair();
  const addr = C.addressFromPublicKey(kp.publicKey);
  res.json({ ...kp, address: addr });
});


// Peers
app.get('/api/peers', (req, res) => {
  res.json({ peers: Array.from(peers), publicUrl: PUBLIC_URL });
});
app.post('/api/peers/register', (req, res) => {
  const url = (req.body && (req.body.url || req.body.peer)) || '';
  if (!url) return res.status(400).json({ ok: false, reason: 'url required' });
  addPeer(url);
  res.json({ ok: true, peers: Array.from(peers) });
});

// Full chain for sync
app.get('/api/chain', (req, res) => {
  res.json({ height: bc.height, difficulty: bc.difficulty, chain: bc.chain });
});

// Status with peer count
const _origStatus = app._router.stack; // noop

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Zenthar Core node listening on port ${PORT}`);
  console.log(`Height: ${bc.height}, Difficulty: ${bc.difficulty}`);
});

// periodic save
setInterval(() => bc.save(), 30000);


// Peer sync every 20s
const http = require('http');
const https = require('https');
function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get(url, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch(e){ reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('timeout')); });
  });
}
async function syncFromPeers() {
  for (const p of Array.from(peers)) {
    try {
      const data = await fetchJson(p + '/api/chain');
      if (data && Array.isArray(data.chain) && data.chain.length > bc.chain.length) {
        if (bc.replaceChain(data.chain)) {
          console.log('Synced from peer', p, '-> height', bc.height);
          broadcast('block', { height: bc.height, hash: bc.latest.hash });
        }
      }
      // register self
      if (PUBLIC_URL) {
        try { await fetchJson(p + '/api/peers/register'); } catch(e){}
        // POST self
        const u = new URL(p + '/api/peers/register');
        const mod = u.protocol === 'https:' ? https : http;
        const req = mod.request({ hostname: u.hostname, port: u.port || (u.protocol==='https:'?443:80), path: u.pathname, method: 'POST', headers: { 'Content-Type': 'application/json' } });
        req.write(JSON.stringify({ url: PUBLIC_URL }));
        req.end();
      }
    } catch (e) { /* peer unreachable */ }
  }
  // register own public url as peer if set
  if (PUBLIC_URL) addPeer(PUBLIC_URL);
}
setInterval(syncFromPeers, 20000);
setTimeout(syncFromPeers, 5000);
