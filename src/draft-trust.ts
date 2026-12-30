import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Failure } from './errors.js';

type Approval = { origin: string; publicKey: string; audience: string };

// The owner installs one account's public key locally. Only public metadata
// survives restart. Outstanding challenges and browser sessions never do.
export class DraftTrust {
  private approval?: Approval;
  private challenges = new Map<string, number>();
  private file: string;

  constructor(state: string, readonly audience: string, private now = Date.now) {
    this.file = join(state, 'trusted-drafts.json');
    if (existsSync(this.file)) this.approval = JSON.parse(readFileSync(this.file, 'utf8'));
  }

  current() { return this.approval ?? null; }

  approve(origin: string, publicKey: string) {
    if (!origin.startsWith('https://') || typeof publicKey !== 'string' ||
        !/^[\w-]{43}$/.test(publicKey) || Buffer.from(publicKey, 'base64url').toString('base64url') !== publicKey)
      throw new Failure('invalid_trust');
    if (this.approval) throw new Failure('untrust_previous_account_first');
    const approval = { origin, publicKey, audience: this.audience };
    writeFileSync(this.file, JSON.stringify(approval), { mode: 0o600, flag: 'wx' });
    this.approval = approval;
    return approval;
  }

  clear() {
    if (this.approval) unlinkSync(this.file);
    this.approval = undefined;
    this.challenges.clear();
  }

  known(origin: string) {
    return this.approval?.origin === origin && this.approval.audience === this.audience;
  }

  challenge(origin: string) {
    if (!this.known(origin)) throw new Failure('origin_not_paired', 403);
    for (const [nonce, expiry] of this.challenges) if (expiry <= this.now()) this.challenges.delete(nonce);
    if (this.challenges.size >= 64) throw new Failure('pairing_capacity', 429);
    const nonce = randomBytes(24).toString('base64url');
    this.challenges.set(nonce, this.now() + 60000);
    return { nonce };
  }

  redeem(origin: string, code: string) {
    const match = /^draft1\.([\w-]{32})\.([\w-]{86})$/.exec(code);
    if (!match || !this.known(origin) || (this.challenges.get(match[1]) ?? 0) <= this.now())
      throw new Failure('invalid_pairing', 401);
    const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: this.approval!.publicKey } });
    const message = ['companion-draft-v1', origin, this.audience, match[1]].join('\n');
    if (!verify(null, Buffer.from(message), key, Buffer.from(match[2], 'base64url')))
      throw new Failure('invalid_pairing', 401);
    this.challenges.delete(match[1]);
  }
}
