import forge from 'node-forge';
import { createHash, X509Certificate } from 'node:crypto';

export interface Identity {
  certPem: string;
  keyPem: string;
  fingerprint: string;
}

// Self-signed client certificate, the same kind the desktop Mumble client generates.
// Mumble servers identify registered users by the hash of this certificate.
export function generateIdentity(name: string, email = ''): Identity {
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048 });
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01' + forge.util.bytesToHex(forge.random.getBytesSync(8));
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date();
  cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + 20);
  const attrs: { name: string; value: string }[] = [{ name: 'commonName', value: name || 'Libertad user' }];
  if (email) attrs.push({ name: 'emailAddress', value: email });
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', clientAuth: true }
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const certPem = forge.pki.certificateToPem(cert);
  return { certPem, keyPem: forge.pki.privateKeyToPem(keys.privateKey), fingerprint: certFingerprint(certPem) };
}

// SHA-1 of the DER certificate, the hash Mumble shows and stores for users.
export function certFingerprint(certPem: string): string {
  const der = forge.asn1.toDer(forge.pki.certificateToAsn1(forge.pki.certificateFromPem(certPem))).getBytes();
  return createHash('sha1').update(Buffer.from(der, 'binary')).digest('hex');
}

// Read a PKCS#12 file (.p12/.pfx, as exported by the desktop Mumble client).
export function identityFromP12(bytes: Uint8Array, password: string): Identity {
  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    const der = forge.util.binary.raw.encode(bytes);
    p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(der), password);
  } catch {
    throw new Error('Could not open the file. Wrong password, or not a PKCS#12 certificate.');
  }
  const bags = (type: string) => p12.getBags({ bagType: type })[type] ?? [];
  const cert = bags(forge.pki.oids.certBag).find(b => b.cert)?.cert;
  const key = [...bags(forge.pki.oids.pkcs8ShroudedKeyBag), ...bags(forge.pki.oids.keyBag)].find(b => b.key)?.key;
  if (!cert || !key) throw new Error('The file does not contain both a certificate and its private key.');
  const certPem = forge.pki.certificateToPem(cert);
  return { certPem, keyPem: forge.pki.privateKeyToPem(key), fingerprint: certFingerprint(certPem) };
}

// PKCS#12 with 3DES, which the desktop Mumble client and other tools can import.
export function identityToP12(id: Identity, password: string, friendlyName: string): Uint8Array {
  const asn1 = forge.pkcs12.toPkcs12Asn1(
    forge.pki.privateKeyFromPem(id.keyPem),
    [forge.pki.certificateFromPem(id.certPem)],
    password,
    { algorithm: '3des', friendlyName }
  );
  return new Uint8Array(Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary'));
}

// Common name of a certificate, used as the default identity name
export function certCommonName(certPem: string): string {
  const cn = forge.pki.certificateFromPem(certPem).subject.getField('CN');
  return cn ? String(cn.value) : '';
}


// ─── Sharing an identity as a QR code ──────────────────────────────────────
// A PKCS#12 file is too big for a QR code (about 3 kB, and a code holds under 3 kB with room to scan). The certificate and the two
// primes of the RSA key hold all there is: the rest of the private key (d, dP, dQ, qInv) is computed from them, so that is what
// goes in, as: version, name, certificate (DER), p, q. The result is the same certificate and the same key, so a server sees the
// same user.
export const SHARE_PREFIX = 'LIBERTAD-ID1:';

const bytesOf = (n: forge.jsbn.BigInteger): Buffer => {
  const hex = n.toString(16);
  return Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex');
};

export function identityToShare(id: Identity, name: string): string {
  const key = forge.pki.privateKeyFromPem(id.keyPem) as forge.pki.rsa.PrivateKey;
  const cert = Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(forge.pki.certificateFromPem(id.certPem))).getBytes(), 'binary');
  const label = Buffer.from(name.trim().slice(0, 60), 'utf8');
  const p = bytesOf(key.p), q = bytesOf(key.q);
  const out = Buffer.concat([
    Buffer.from([1, label.length]), label,
    Buffer.from([cert.length >> 8, cert.length & 255]), cert,
    Buffer.from([p.length]), p, Buffer.from([q.length]), q
  ]);
  return SHARE_PREFIX + out.toString('base64url');
}

export function identityFromShare(text: string): { identity: Identity; name: string } {
  const bad = () => new Error('This is not a Libertad identity code.');
  if (typeof text !== 'string' || !text.startsWith(SHARE_PREFIX) || text.length > 8000) throw bad();
  const buf = Buffer.from(text.slice(SHARE_PREFIX.length), 'base64url');
  let at = 0;
  const take = (n: number): Buffer => {
    if (n < 0 || at + n > buf.length) throw bad();
    const part = buf.subarray(at, at + n);
    at += n;
    return part;
  };
  try {
    const version = take(1)[0];
    if (version > 1) throw new Error('This code was made by a newer Libertad. Update this app and scan it again.');
    if (version !== 1) throw bad();
    const name = take(take(1)[0]).toString('utf8');
    const certLen = take(2);
    const der = take((certLen[0] << 8) | certLen[1]);
    const p = new forge.jsbn.BigInteger(take(take(1)[0]).toString('hex'), 16);
    const q = new forge.jsbn.BigInteger(take(take(1)[0]).toString('hex'), 16);
    const cert = forge.pki.certificateFromAsn1(forge.asn1.fromDer(forge.util.createBuffer(der.toString('binary'))));
    const pub = cert.publicKey as forge.pki.rsa.PublicKey;
    if (!p.multiply(q).equals(pub.n)) throw new Error('The code is damaged: its key does not belong to its certificate.');
    const one = forge.jsbn.BigInteger.ONE;
    const d = pub.e.modInverse(p.subtract(one).multiply(q.subtract(one)));
    const key = forge.pki.rsa.setPrivateKey(pub.n, pub.e, d, p, q, d.mod(p.subtract(one)), d.mod(q.subtract(one)), q.modInverse(p));
    const certPem = forge.pki.certificateToPem(cert);
    // A certificate the rest of the app can not read must not get into the store
    new X509Certificate(certPem);
    return { identity: { certPem, keyPem: forge.pki.privateKeyToPem(key), fingerprint: certFingerprint(certPem) }, name };
  } catch (e) {
    throw e instanceof Error && /Libertad|damaged/.test(e.message) ? e : bad();
  }
}
