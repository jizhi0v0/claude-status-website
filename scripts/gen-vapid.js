// 生成一对 VAPID 密钥(Web Push 用)。公钥可入仓 / 下发前端;私钥是机密。
//   node scripts/gen-vapid.js
// 输出两行 VAPID_PUBLIC_KEY= / VAPID_PRIVATE_KEY=,自行填进 wrangler.toml / .env / secret。
import { webcrypto as crypto } from 'node:crypto';

const { subtle } = crypto;
const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);

const pubRaw = new Uint8Array(await subtle.exportKey('raw', kp.publicKey)); // 65 字节 0x04||x||y
const jwk = await subtle.exportKey('jwk', kp.privateKey);

const b64url = (bytes) => Buffer.from(bytes).toString('base64url');

console.log('VAPID_PUBLIC_KEY=' + b64url(pubRaw));
console.log('VAPID_PRIVATE_KEY=' + jwk.d); // JWK 的 d 已是 base64url 的 32 字节私钥标量
