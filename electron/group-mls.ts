// Group calls, Step 3: the group keys. A thin wrapper around an MLS library (RFC 9420), so the library can be swapped without touching
// group-core.ts. It runs in Electron's main process and in nodejs-mobile (pure TypeScript, no native parts).
//
// What it gives the rest of the code, in the words of the plan: createGroup, keyPackage, add, remove, processCommit, processWelcome,
// exporter, epoch, leafIndexOf. Nothing here knows about links, rosters or audio; and nothing here reads the clock: a key package is
// given a lifetime that never ends (freshness in a call is counters and local timeouts only, see the serverless guarantee, rule 1).
//
// Cipher suite: MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (ChaCha20 is fast on phones without AES hardware).
// Credentials: BasicCredential, whose identity is the member's call public key (32 bytes). The signature key of a member is a separate
// Ed25519 key derived from the identity (mlsSignSeed in p2p-core.ts), never the Noise key.
//
// This file may import nothing network-related (test/group.test.ts checks it); the MLS library and its crypto are on the short list there.
import { webcrypto } from 'node:crypto';
import {
  getCiphersuiteImpl, createGroup, joinGroup, createCommit, processMessage, processKeyPackage, generateKeyPackageWithKey, mlsExporter,
  mlsMessageEncoder, mlsMessageDecoder, encode, decode, zeroOutUint8Array, defaultCredentialTypes, defaultProposalTypes, wireformats,
  contentTypes, nodeTypes, protocolVersions, defaultKeyRetentionConfig, defaultKeyPackageEqualityConfig, defaultPaddingConfig, acceptAll,
  type ClientState, type CiphersuiteImpl, type KeyPackage, type PrivateKeyPackage, type MlsContext, type AuthenticationService, type Proposal,
  type ClientConfig, type CreateCommitResult, type CredentialBatchItem
} from 'ts-mls';
import { createPrivateKey, createPublicKey } from 'node:crypto';

// nodejs-mobile is Node 18, which has no global WebCrypto without a flag; the library's HPKE and Ed25519 use it
if (!(globalThis as { crypto?: { subtle?: unknown } }).crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true, writable: true });
}

export const SUITE = 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519';
export const MEDIA_EXPORTER_LABEL = 'libertad-call-media-v1';

// No time limit on a key package: a call never asks the clock (the largest value MLS can hold)
const FOREVER = 0xffffffffffffffffn;
const CONFIG: ClientConfig = {
  keyRetentionConfig: defaultKeyRetentionConfig,
  lifetimeConfig: { maximumTotalLifetime: FOREVER, validateLifetimeOnReceive: false },
  keyPackageEqualityConfig: defaultKeyPackageEqualityConfig,
  paddingConfig: defaultPaddingConfig
};

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
// The public half of an Ed25519 seed
function ed25519Public(seed: Uint8Array): Uint8Array {
  const spki = createPublicKey(createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: 'der', type: 'pkcs8' })).export({ type: 'spki', format: 'der' });
  return new Uint8Array(spki.subarray(spki.length - 32));
}

// What this member's MLS side needs of the identity
export interface MlsSelf {
  // The call public key (32 bytes): the credential identity
  callKey: Uint8Array;
  // The seed of the MLS signature key (32 bytes, derived from the identity, not the Noise key)
  signSeed: Uint8Array;
}

// Whether a credential identity (a call key, as hex) may be in the group now. Asked for every credential the library checks.
export type Allowed = (identityHex: string) => boolean;

export class MlsRefused extends Error {
  constructor(message: string) { super(message); this.name = 'MlsRefused'; }
}
// A key package whose credential is not the key of the link it came on
export class IdentityMismatch extends MlsRefused {
  constructor(message: string) { super(message); this.name = 'IdentityMismatch'; }
}

// What a commit does, as the caller's rules see it: who made it (a call key, hex), whom it adds and removes, and how many proposals of
// any other kind it carries (a call uses none)
export interface CommitSummary { sender: string | undefined; adds: string[]; removes: string[]; others: number }
export type CommitPolicy = (c: CommitSummary) => boolean;

// A commit made but not yet confirmed by whoever orders them: accept() makes it mine, discard() takes it back
export interface PendingCommit {
  commit: Uint8Array;
  welcome?: Uint8Array;
  // The epoch the group is at once it is accepted
  epoch: bigint;
  accept(): void;
  discard(): void;
}

let suite: Promise<CiphersuiteImpl> | null = null;
const loadSuite = (): Promise<CiphersuiteImpl> => suite ??= getCiphersuiteImpl(SUITE).catch(err => { suite = null; throw err; });

// Whether MLS works here at all (a runtime without WebCrypto's Ed25519 or X25519 would have to say so; a call is never made without it)
let works: Promise<boolean> | null = null;
export function mlsAvailable(): Promise<boolean> {
  return works ??= (async () => {
    try {
      const seed = new Uint8Array(32).fill(5);
      const g = new GroupMls({ callKey: ed25519Public(seed), signSeed: seed }, () => true);
      await g.createGroup(new Uint8Array(16));
      const other = new GroupMls({ callKey: ed25519Public(new Uint8Array(32).fill(6)), signSeed: new Uint8Array(32).fill(6) }, () => true);
      const p = await g.add(await other.keyPackage(), hex(ed25519Public(new Uint8Array(32).fill(6))));
      p.accept();
      await other.processWelcome(p.welcome!, { groupId: new Uint8Array(16), admin: hex(ed25519Public(seed)) });
      const a = await g.exporter('self-test', new Uint8Array(0), 32), b = await other.exporter('self-test', new Uint8Array(0), 32);
      return Buffer.from(a).equals(Buffer.from(b));
    } catch {
      return false;
    }
  })();
}

export class GroupMls {
  private self: MlsSelf;
  private selfHex: string;
  private allowed: Allowed;
  private signature: { signKey: Uint8Array; publicKey: Uint8Array };
  private state: ClientState | null = null;
  private kp: { publicPackage: KeyPackage; privatePackage: PrivateKeyPackage; bytes: Uint8Array } | null = null;
  private context: MlsContext | null = null;

  constructor(self: MlsSelf, allowed: Allowed) {
    if (self.callKey.length !== 32 || self.signSeed.length !== 32) throw new RangeError('keys are 32 bytes');
    this.self = self;
    this.selfHex = hex(self.callKey);
    this.allowed = allowed;
    this.signature = { signKey: self.signSeed, publicKey: ed25519Public(self.signSeed) };
  }

  private async ctx(): Promise<MlsContext> {
    if (this.context) return this.context;
    const authService: AuthenticationService = {
      batchSize: 32,
      validateCredentialBatch: async (batches: CredentialBatchItem[][]) => {
        for (const batch of batches) for (const item of batch) {
          const c = item.credential;
          if (c.credentialType !== defaultCredentialTypes.basic || !('identity' in c) || c.identity.length !== 32) return { kind: 'error' as const, error: 'a credential is a call key' };
          if (item.signaturePublicKey.length !== 32) return { kind: 'error' as const, error: 'a signature key is 32 bytes' };
          if (!this.allowed(hex(c.identity))) return { kind: 'error' as const, error: 'not a member of this call' };
        }
        return { kind: 'ok' as const };
      }
    };
    return this.context = { cipherSuite: await loadSuite(), authService, clientConfig: CONFIG };
  }

  get joined(): boolean { return !!this.state; }
  get epoch(): bigint { if (!this.state) throw new MlsRefused('not in a group'); return this.state.groupContext.epoch; }

  // ─── The creator's start ────────────────────────────────────────────────────

  // The group of a call that I create: epoch 0, and I am the only member
  async createGroup(groupId: Uint8Array): Promise<void> {
    const context = await this.ctx();
    const kp = await this.makeKeyPackage(context);
    this.state = await createGroup({ context, groupId, keyPackage: kp.publicPackage, privateKeyPackage: kp.privatePackage });
  }

  private async makeKeyPackage(context: MlsContext) {
    const { publicPackage, privatePackage } = await generateKeyPackageWithKey({
      credential: { credentialType: defaultCredentialTypes.basic, identity: this.self.callKey },
      signatureKeyPair: this.signature,
      cipherSuite: context.cipherSuite,
      lifetime: { notBefore: 0n, notAfter: FOREVER }
    });
    const bytes = encode(mlsMessageEncoder, { keyPackage: publicPackage, wireformat: wireformats.mls_key_package, version: protocolVersions.mls10 });
    return { publicPackage, privatePackage, bytes };
  }

  // ─── A joiner ───────────────────────────────────────────────────────────────

  // My key package, as an MLS message to send to whoever adds me. The same one is returned until I have joined.
  async keyPackage(): Promise<Uint8Array> {
    if (!this.kp) this.kp = await this.makeKeyPackage(await this.ctx());
    return this.kp.bytes;
  }

  // The welcome that adds me. It has to be for this call (groupId) and the group has to hold the admin of the call: a welcome into
  // some other group is refused. The library checks every credential in the tree with `allowed` while it joins.
  async processWelcome(bytes: Uint8Array, expect: { groupId: Uint8Array; admin: string }): Promise<void> {
    if (this.state || !this.kp) throw new MlsRefused('no welcome is expected');
    const context = await this.ctx();
    const msg = decodeMessage(bytes);
    if (msg?.wireformat !== wireformats.mls_welcome) throw new MlsRefused('not a welcome');
    let state: ClientState;
    try {
      state = await joinGroup({ context, welcome: msg.welcome, keyPackage: this.kp.publicPackage, privateKeys: this.kp.privatePackage });
    } catch (err) {
      throw new MlsRefused(`the welcome was not accepted: ${(err as Error).message}`);
    }
    const gid = state.groupContext.groupId;
    if (gid.length !== expect.groupId.length || !Buffer.from(gid).equals(Buffer.from(expect.groupId))) throw new MlsRefused('a welcome for another call');
    const keys = membersOf(state).map(m => m.key);
    if (!keys.includes(this.selfHex) || !keys.includes(expect.admin)) throw new MlsRefused('a welcome into a group that is not this call');
    this.state = state;
    this.kp = null;
  }

  // ─── Making commits ─────────────────────────────────────────────────────────

  // Adds a member from the key package they sent. expect is the call key of the link it came on: the credential in the package has to
  // be exactly that (if it ever differs the caller shows a warning). If that key is in the group already (a member who lost their
  // state), the old place is removed in the same commit.
  async add(keyPackage: Uint8Array, expect: string): Promise<PendingCommit> {
    const context = await this.ctx();
    const msg = decodeMessage(keyPackage);
    if (msg?.wireformat !== wireformats.mls_key_package) throw new MlsRefused('not a key package');
    const c = msg.keyPackage.leafNode.credential;
    if (c.credentialType !== defaultCredentialTypes.basic || !('identity' in c) || hex(c.identity) !== expect) {
      throw new IdentityMismatch('the credential of the key package is not the key of the link it arrived on');
    }
    const state = this.need();
    const proposals: Proposal[] = [];
    const old = this.leafIndexOf(expect);
    if (old !== undefined) proposals.push(removal(old));
    try {
      proposals.push(await processKeyPackage({ context, state, keyPackage: msg.keyPackage }));
    } catch (err) {
      throw new MlsRefused(`the key package was not accepted: ${(err as Error).message}`);
    }
    return this.commitWith(context, state, proposals, true);
  }

  // Removes the member with this call key (a commit that takes them out of every later epoch)
  async remove(key: string): Promise<PendingCommit> {
    const at = this.leafIndexOf(key);
    if (at === undefined) throw new MlsRefused('not in the group');
    if (key === this.selfHex) throw new MlsRefused('a member can not remove themselves');
    return this.commitWith(await this.ctx(), this.need(), [removal(at)], false);
  }

  private async commitWith(context: MlsContext, state: ClientState, extraProposals: Proposal[], withTree: boolean): Promise<PendingCommit> {
    let r: CreateCommitResult;
    try {
      r = await createCommit({ context, state, extraProposals, ratchetTreeExtension: withTree });
    } catch (err) {
      throw new MlsRefused(`the commit could not be made: ${(err as Error).message}`);
    }
    const commit = encode(mlsMessageEncoder, r.commit);
    const welcome = r.welcome ? encode(mlsMessageEncoder, r.welcome) : undefined;
    let done = false;
    return {
      commit, welcome, epoch: r.newState.groupContext.epoch,
      accept: () => { if (done) return; done = true; this.state = r.newState; r.consumed.forEach(zeroOutUint8Array); },
      // Someone else's commit may have been applied since; then the group has moved on and what is held stays
      discard: () => { if (done) return; done = true; if (this.state === state) this.state = r.newStateOnReject; r.consumedOnReject.forEach(zeroOutUint8Array); }
    };
  }

  // ─── Taking commits ─────────────────────────────────────────────────────────

  // A commit made by another member. Only a commit that is encrypted to the group, for this group, and that extends the epoch I am at,
  // is applied; anything else is refused or reported (an old one is ignored, a future one is held by the caller). The policy sees what
  // the commit does before it is applied and can turn it down ('refused': nothing changed).
  async processCommit(bytes: Uint8Array, policy?: CommitPolicy): Promise<{ kind: 'applied'; removed: boolean } | { kind: 'old' } | { kind: 'future' } | { kind: 'refused' }> {
    const state = this.need();
    const msg = decodeMessage(bytes);
    if (msg?.wireformat !== wireformats.mls_private_message) throw new MlsRefused('a commit travels encrypted to the group');
    const pm = msg.privateMessage;
    if (pm.contentType !== contentTypes.commit) throw new MlsRefused('not a commit');
    const gid = state.groupContext.groupId;
    if (pm.groupId.length !== gid.length || !Buffer.from(pm.groupId).equals(Buffer.from(gid))) throw new MlsRefused('a commit of another group');
    if (pm.epoch < state.groupContext.epoch) return { kind: 'old' };
    if (pm.epoch > state.groupContext.epoch) return { kind: 'future' };
    const members = membersOf(state);
    const keyOf = (leaf: number | undefined) => leaf === undefined ? undefined : members.find(m => m.leaf === leaf)?.key;
    let result;
    try {
      result = await processMessage({
        context: await this.ctx(), state, message: msg,
        callback: incoming => {
          if (incoming.kind !== 'commit') return 'reject';
          const sum: CommitSummary = { sender: keyOf(incoming.senderLeafIndex), adds: [], removes: [], others: 0 };
          for (const { proposal } of incoming.proposals) {
            if (proposal.proposalType === defaultProposalTypes.add && 'add' in proposal) {
              const c = proposal.add.keyPackage.leafNode.credential;
              if (c.credentialType === defaultCredentialTypes.basic && 'identity' in c) sum.adds.push(hex(c.identity)); else sum.others++;
            } else if (proposal.proposalType === defaultProposalTypes.remove && 'remove' in proposal) {
              const k = keyOf(proposal.remove.removed);
              if (k) sum.removes.push(k); else sum.others++;
            } else sum.others++;
          }
          return !policy || policy(sum) ? 'accept' : 'reject';
        }
      });
    } catch (err) {
      throw new MlsRefused(`the commit was refused: ${(err as Error).message}`);
    }
    if (result.kind !== 'newState') throw new MlsRefused('not a commit');
    if (result.actionTaken === 'reject') return { kind: 'refused' };
    if (this.state !== state) throw new MlsRefused('the group moved while the commit was read');
    this.state = result.newState;
    result.consumed.forEach(zeroOutUint8Array);
    return { kind: 'applied', removed: result.newState.groupActiveState.kind === 'removedFromGroup' };
  }

  // The epoch a private message is for, read from its clear header (what the relay uses to order commits it can not read); null when
  // it is not a private message of this group
  epochOf(bytes: Uint8Array): bigint | null {
    const msg = decodeMessage(bytes);
    if (msg?.wireformat !== wireformats.mls_private_message || !this.state) return null;
    const gid = this.state.groupContext.groupId;
    return Buffer.from(msg.privateMessage.groupId).equals(Buffer.from(gid)) ? msg.privateMessage.epoch : null;
  }

  // ─── Reading the group ──────────────────────────────────────────────────────

  // MLS-Exporter for the media keys: the same bytes for every member at the same epoch
  async exporter(label: string, context: Uint8Array, length: number): Promise<Uint8Array> {
    const state = this.need();
    return mlsExporter(state.keySchedule.exporterSecret, label, context, length, (await this.ctx()).cipherSuite);
  }

  // The leaf of a member, by call key (hex)
  leafIndexOf(key: string): number | undefined {
    return this.state ? membersOf(this.state).find(m => m.key === key)?.leaf : undefined;
  }

  // Who is in the group now, as call keys (hex)
  members(): string[] { return this.state ? membersOf(this.state).map(m => m.key) : []; }

  private need(): ClientState {
    if (!this.state) throw new MlsRefused('not in a group');
    if (this.state.groupActiveState.kind !== 'active') throw new MlsRefused('removed from the group');
    return this.state;
  }
}

const removal = (leaf: number): Proposal => ({ proposalType: defaultProposalTypes.remove, remove: { removed: leaf } });

function decodeMessage(bytes: Uint8Array) {
  try { return decode(mlsMessageDecoder, bytes) ?? null; } catch { return null; }
}

// Leaves sit at the even places of the tree array; a blank one is empty
function membersOf(state: ClientState): { leaf: number; key: string }[] {
  const out: { leaf: number; key: string }[] = [];
  state.ratchetTree.forEach((n, i) => {
    if (i % 2 !== 0 || !n || n.nodeType !== nodeTypes.leaf) return;
    const c = n.leaf.credential;
    if (c.credentialType === defaultCredentialTypes.basic && 'identity' in c) out.push({ leaf: i / 2, key: hex(c.identity) });
  });
  return out;
}
