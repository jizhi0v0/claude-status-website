// 零依赖 Web Push 发送实现。只用 Web Crypto(globalThis.crypto.subtle),
// Node 20+ 和 Cloudflare Worker 都能跑(标准 web-push 库依赖 Node 的 crypto.createECDH,
// 在 Worker 边缘运行时会报错,故自写)。
//
// 涉及规范:
//   RFC 8030  Web Push          —— POST 到 push service 的 endpoint
//   RFC 8291  消息加密          —— ECDH(P-256) + HKDF + AES-128-GCM(aes128gcm 内容编码)
//   RFC 8292  VAPID             —— 用应用服务器密钥签 JWT 作鉴权
//   RFC 8188  aes128gcm 编码    —— 加密体的 header 布局(salt/rs/keyid/ciphertext)

const enc = new TextEncoder();
const subtle = globalThis.crypto.subtle;

// ---------- base64url ----------
export function b64urlToBytes(s) {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? 4 - (s.length % 4) : 0;
  s += '='.repeat(pad);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64url(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < b.length; i++) bin += String.fromCharCode(b[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concat(...arrs) {
  let len = 0;
  for (const a of arrs) len += a.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const a of arrs) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

// ---------- HKDF(单块,length<=32 足够) ----------
async function hmac(keyBytes, dataBytes) {
  const key = await subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', key, dataBytes));
}
async function hkdf(salt, ikm, info, length) {
  const prk = await hmac(salt, ikm); // Extract
  const okm = await hmac(prk, concat(info, new Uint8Array([1]))); // Expand T(1)
  return okm.slice(0, length);
}

// ---------- VAPID(RFC 8292)----------
async function importVapidKey(privB64url, pubB64url) {
  const pub = b64urlToBytes(pubB64url); // 65 字节 0x04||x||y
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    d: privB64url, // 32 字节私钥标量(base64url)
    x: bytesToB64url(pub.slice(1, 33)),
    y: bytesToB64url(pub.slice(33, 65)),
    ext: true,
  };
  return subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
}

async function vapidAuthHeader(endpoint, vapid) {
  const aud = new URL(endpoint).origin;
  const header = bytesToB64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600; // 最长 24h,取 12h
  const payload = bytesToB64url(enc.encode(JSON.stringify({ aud, exp, sub: vapid.subject })));
  const signingInput = `${header}.${payload}`;
  const key = await importVapidKey(vapid.privateKey, vapid.publicKey);
  // P-256 的 subtle 签名输出已是 raw r||s(64 字节),正好是 JOSE 格式
  const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(signingInput)));
  const jwt = `${signingInput}.${bytesToB64url(sig)}`;
  return `vapid t=${jwt}, k=${vapid.publicKey}`;
}

// ---------- 负载加密(RFC 8291 + 8188 aes128gcm)----------
async function encryptPayload(plaintext, p256dhB64, authB64) {
  const uaPublic = b64urlToBytes(p256dhB64); // 接收端(浏览器)公钥 65 字节
  const authSecret = b64urlToBytes(authB64); // 接收端 auth 机密 16 字节

  // 应用服务器临时 ECDH 密钥对
  const as = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await subtle.exportKey('raw', as.publicKey)); // 65 字节

  const uaPubKey = await subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: uaPubKey }, as.privateKey, 256));

  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));

  // RFC 8291 §3.4:用 auth 机密把 ECDH 结果派生成 IKM
  const keyInfo = concat(enc.encode('WebPush: info\0'), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);

  // RFC 8188:由 salt + IKM 派生内容加密密钥(CEK)与 nonce
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);

  // 单条记录:明文 + 0x02 分隔符(最后一条记录的 padding delimiter)
  const record = concat(enc.encode(plaintext), new Uint8Array([2]));
  const aesKey = await subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const ciphertext = new Uint8Array(
    await subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, record)
  );

  // aes128gcm header: salt(16) | rs(4,BE) | idlen(1) | keyid(=asPublic 65) | ciphertext
  const rs = 4096;
  const head = new Uint8Array(16 + 4 + 1 + asPublic.length);
  head.set(salt, 0);
  new DataView(head.buffer).setUint32(16, rs, false);
  head[20] = asPublic.length;
  head.set(asPublic, 21);
  return concat(head, ciphertext);
}

// 发送一条推送。返回原始 Response(调用方据 404/410 清理失效订阅)。
// subscription = { endpoint, keys:{ p256dh, auth } }(浏览器 PushSubscription.toJSON())
export async function sendPush(subscription, payload, vapid, options = {}) {
  const endpoint = subscription.endpoint;
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const body = await encryptPayload(text, subscription.keys.p256dh, subscription.keys.auth);
  const authorization = await vapidAuthHeader(endpoint, vapid);
  // 超时:避免慢/挂死的 push 端点拖住整批群发(配合 broadcast 的并发分批)
  const controller = options.timeoutMs ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), options.timeoutMs) : null;
  try {
    return await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(options.ttl ?? 2419200), // 默认 28 天
        ...(options.urgency ? { Urgency: options.urgency } : {}),
      },
      body,
      signal: controller?.signal,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}
