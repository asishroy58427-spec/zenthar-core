const fs = require('fs');
const path = require('path');
const C = require('./crypto');

const DATA_DIR = process.env.ZTH_DATA_DIR || path.join(__dirname, '..', 'data');
const CHAIN_FILE = path.join(DATA_DIR, 'chain.json');

const BLOCK_TIME_TARGET = 60; // seconds
const RETARGET_EVERY = 10;
const INITIAL_DIFFICULTY = 4;
const INITIAL_REWARD = 50;
const HALVING_INTERVAL = 210000;

function now() { return Math.floor(Date.now() / 1000); }

function computeTxId(tx) {
  const copy = { ...tx };
  delete copy.signature;
  delete copy.id;
  return C.sha256(JSON.stringify(copy));
}

function verifyTxSignature(tx) {
  if (tx.isCoinbase) return true;
  if (!tx.signature || !tx.publicKey) return false;
  const id = tx.id || computeTxId(tx);
  return C.verify(tx.publicKey, id, tx.signature);
}

class Blockchain {
  constructor() {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    this.chain = [];
    this.utxos = new Map(); // key -> {txId,index,address,amount}
    this.mempool = [];
    this.difficulty = INITIAL_DIFFICULTY;
    this.load();
    if (this.chain.length === 0) {
      this.createGenesis();
    }
  }

  createGenesis() {
    const genesisTx = {
      id: null,
      isCoinbase: true,
      inputs: [],
      outputs: [{ address: 'ZTH_GENESIS', amount: 0 }],
      timestamp: now(),
      signature: '',
      publicKey: ''
    };
    genesisTx.id = computeTxId(genesisTx);
    const block = {
      index: 0,
      timestamp: now(),
      transactions: [genesisTx],
      previousHash: '0'.repeat(64),
      nonce: 0,
      difficulty: this.difficulty,
      merkleRoot: this.merkleRoot([genesisTx])
    };
    block.hash = this.computeBlockHash(block);
    this.chain.push(block);
    this.applyBlock(block);
    this.save();
  }

  computeBlockHash(block) {
    return C.sha256(`${block.index}|${block.previousHash}|${block.timestamp}|${block.merkleRoot}|${block.difficulty}|${block.nonce}`);
  }

  merkleRoot(txs) {
    if (!txs || txs.length === 0) return C.sha256('');
    let layer = txs.map(t => C.sha256(JSON.stringify(t)));
    while (layer.length > 1) {
      const next = [];
      for (let i = 0; i < layer.length; i += 2) {
        const a = layer[i];
        const b = i + 1 < layer.length ? layer[i + 1] : layer[i];
        next.push(C.sha256(a + b));
      }
      layer = next;
    }
    return layer[0];
  }

  targetForDifficulty(d) {
    return '0'.repeat(d) + 'f'.repeat(64 - d);
  }

  hashMeetsDifficulty(hash, d) {
    return hash.slice(0, d) === '0'.repeat(d);
  }

  get latest() { return this.chain[this.chain.length - 1]; }

  get height() { return this.chain.length - 1; }

  utxoKey(txId, index) { return `${txId}:${index}`; }

  applyBlock(block) {
    // remove spent utxos, add new
    for (const tx of block.transactions) {
      if (!tx.isCoinbase) {
        for (const inp of tx.inputs) {
          this.utxos.delete(this.utxoKey(inp.txId, inp.index));
        }
      }
      tx.outputs.forEach((o, idx) => {
        this.utxos.set(this.utxoKey(tx.id, idx), { txId: tx.id, index: idx, address: o.address, amount: o.amount });
      });
    }
    // remove mempool txs included
    const included = new Set(block.transactions.map(t => t.id));
    this.mempool = this.mempool.filter(t => !included.has(t.id));
  }

  // unapply not needed

  validateTransaction(tx) {
    if (tx.isCoinbase) return { ok: true };
    // compute id
    if (!tx.id) tx.id = computeTxId(tx);
    if (!verifyTxSignature(tx)) return { ok: false, reason: 'invalid signature' };
    // inputs exist
    let inputSum = 0;
    const seen = new Set();
    for (const inp of tx.inputs) {
      const key = this.utxoKey(inp.txId, inp.index);
      if (seen.has(key)) return { ok: false, reason: 'double spend input' };
      seen.add(key);
      const u = this.utxos.get(key);
      if (!u) return { ok: false, reason: 'input not found' };
      if (u.address !== this.addressFromTx(tx)) return { ok: false, reason: 'input not owned' };
      inputSum += u.amount;
    }
    const outputSum = tx.outputs.reduce((a, o) => a + o.amount, 0);
    if (inputSum < outputSum) return { ok: false, reason: 'insufficient funds' };
    if (tx.outputs.some(o => o.amount < 0)) return { ok: false, reason: 'negative amount' };
    return { ok: true, fee: inputSum - outputSum };
  }

  addressFromTx(tx) {
    // derive sender address from publicKey
    try {
      const pubPem = tx.publicKey;
      // We need crypto module; require lazily
      const C = require('./crypto');
      return C.addressFromPublicKey(pubPem);
    } catch (e) { return null; }
  }

  addTransaction(tx) {
    if (!tx.id) tx.id = computeTxId(tx);
    // validate
    const v = this.validateTransaction(tx);
    if (!v.ok) return { ok: false, reason: v.reason };
    // check duplicate in mempool
    if (this.mempool.find(t => t.id === tx.id)) return { ok: false, reason: 'already in mempool' };
    this.mempool.push(tx);
    this.save();
    return { ok: true, txId: tx.id, fee: v.fee };
  }

  getBalance(address) {
    let bal = 0;
    for (const u of this.utxos.values()) {
      if (u.address === address) bal += u.amount;
    }
    return bal;
  }

  getUtxos(address) {
    const res = [];
    for (const u of this.utxos.values()) {
      if (u.address === address) res.push(u);
    }
    return res;
  }

  getBlockTemplate(minerAddress) {
    const reward = this.blockReward();
    const mempoolTxs = [...this.mempool];
    const feeSum = 0; // fees implicitly in inputs-outputs; coinbase should include fees. Compute:
    let fees = 0;
    for (const tx of mempoolTxs) {
      // recompute fee
      let inSum = 0;
      for (const inp of tx.inputs) {
        const u = this.utxos.get(this.utxoKey(inp.txId, inp.index));
        if (u) inSum += u.amount;
      }
      const outSum = tx.outputs.reduce((a, o) => a + o.amount, 0);
      fees += (inSum - outSum);
    }
    const coinbaseTx = {
      id: null,
      isCoinbase: true,
      inputs: [],
      outputs: [{ address: minerAddress, amount: reward + fees }],
      timestamp: now(),
      signature: '',
      publicKey: ''
    };
    coinbaseTx.id = computeTxId(coinbaseTx);
    const txs = [coinbaseTx, ...mempoolTxs];
    const timestamp = now();
    const block = {
      index: this.chain.length,
      timestamp,
      transactions: txs,
      previousHash: this.latest.hash,
      nonce: 0,
      difficulty: this.difficulty,
      merkleRoot: this.merkleRoot(txs)
    };
    return {
      index: block.index,
      previousHash: block.previousHash,
      timestamp: block.timestamp,
      difficulty: block.difficulty,
      merkleRoot: block.merkleRoot,
      transactions: txs,
      targetLeadingZeros: block.difficulty,
      height: this.height
    };
  }

  blockReward() {
    const halvings = Math.floor(this.height / HALVING_INTERVAL);
    return INITIAL_REWARD / Math.pow(2, halvings);
  }

  submitBlock(template) {
    // template: { index, previousHash, timestamp, transactions, nonce, difficulty?, merkleRoot? }
    const block = {
      index: template.index,
      timestamp: template.timestamp,
      transactions: template.transactions,
      previousHash: template.previousHash,
      nonce: template.nonce,
      difficulty: template.difficulty || this.difficulty,
      merkleRoot: template.merkleRoot || this.merkleRoot(template.transactions)
    };
    // validate index
    if (block.index !== this.chain.length) {
      return { ok: false, reason: 'bad index' };
    }
    if (block.previousHash !== this.latest.hash) {
      return { ok: false, reason: 'bad previous hash' };
    }
    // recompute merkle
    if (block.merkleRoot !== this.merkleRoot(block.transactions)) {
      return { ok: false, reason: 'bad merkle root' };
    }
    block.hash = this.computeBlockHash(block);
    if (!this.hashMeetsDifficulty(block.hash, block.difficulty)) {
      return { ok: false, reason: 'insufficient proof of work' };
    }
    // validate transactions (coinbase ok, others)
    for (const tx of block.transactions) {
      if (!tx.isCoinbase) {
        if (!tx.id) tx.id = computeTxId(tx);
        const v = this.validateTransaction(tx);
        if (!v.ok) return { ok: false, reason: 'bad tx: ' + v.reason };
      } else {
        if (!tx.id) tx.id = computeTxId(tx);
      }
    }
    // apply
    this.chain.push(block);
    this.applyBlock(block);
    this.retarget();
    this.save();
    return { ok: true, hash: block.hash, height: this.height };
  }

  retarget() {
    if (this.chain.length < RETARGET_EVERY + 1) return;
    if ((this.chain.length - 1) % RETARGET_EVERY !== 0) return;
    const recent = this.chain.slice(-RETARGET_EVERY);
    const first = recent[0];
    const last = recent[recent.length - 1];
    const actual = last.timestamp - first.timestamp;
    const expected = RETARGET_EVERY * BLOCK_TIME_TARGET;
    if (actual < expected / 2 && this.difficulty < 12) this.difficulty++;
    else if (actual > expected * 2 && this.difficulty > 1) this.difficulty--;
  }

  getBlocks(limit = 20) {
    return this.chain.slice(-limit).reverse();
  }

  getBlockByHeight(h) {
    return this.chain[h] || null;
  }

  getBlockByHash(hash) {
    return this.chain.find(b => b.hash === hash) || null;
  }

  getTransaction(txId) {
    for (const b of this.chain) {
      const tx = b.transactions.find(t => t.id === txId);
      if (tx) return { tx, block: b.index, hash: b.hash };
    }
    const m = this.mempool.find(t => t.id === txId);
    if (m) return { tx: m, block: null, hash: null };
    return null;
  }

  getHistory(address) {
    const res = [];
    for (const b of this.chain) {
      for (const tx of b.transactions) {
        const touches = tx.outputs.some(o => o.address === address) ||
          (!tx.isCoinbase && tx.inputs.some(inp => {
            const u = this.utxos.get(this.utxoKey(inp.txId, inp.index));
            return u && u.address === address;
          }));
        // simpler: check outputs and inputs via tx id lookup in previous? We'll just include if output address matches or coinbase to address
        const senderAddr = tx.isCoinbase ? null : (function(){ try { return require('./crypto').addressFromPublicKey(tx.publicKey); } catch(e){return null;} })();
        if (tx.outputs.some(o => o.address === address) || senderAddr === address) {
          res.push({ tx, blockHeight: b.index, blockHash: b.hash, timestamp: b.timestamp });
        }
      }
    }
    // also mempool
    for (const tx of this.mempool) {
      if (tx.outputs.some(o => o.address === address)) res.push({ tx, blockHeight: null, blockHash: null, timestamp: tx.timestamp });
    }
    return res;
  }

  replaceChain(newChain) {
    if (!Array.isArray(newChain) || newChain.length === 0) return false;
    if (newChain.length <= this.chain.length) return false;
    // validate linkage
    for (let i = 1; i < newChain.length; i++) {
      if (newChain[i].previousHash !== newChain[i-1].hash) return false;
      if (newChain[i].index !== i) return false;
    }
    this.chain = newChain;
    // rebuild utxos
    this.utxos = new Map();
    this.mempool = [];
    for (const b of this.chain) this.applyBlock(b);
    this.difficulty = newChain[newChain.length-1].difficulty || this.difficulty;
    this.save();
    return true;
  }

  save() {
    try {
      const data = {
        chain: this.chain,
        utxos: Array.from(this.utxos.entries()),
        mempool: this.mempool,
        difficulty: this.difficulty
      };
      fs.writeFileSync(CHAIN_FILE, JSON.stringify(data));
    } catch (e) { console.error('save error', e.message); }
  }

  load() {
    if (!fs.existsSync(CHAIN_FILE)) return;
    try {
      const data = JSON.parse(fs.readFileSync(CHAIN_FILE, 'utf8'));
      this.chain = data.chain || [];
      this.utxos = new Map(data.utxos || []);
      this.mempool = data.mempool || [];
      this.difficulty = data.difficulty || INITIAL_DIFFICULTY;
    } catch (e) { console.error('load error', e.message); }
  }
}

module.exports = { Blockchain, computeTxId, verifyTxSignature, now };
